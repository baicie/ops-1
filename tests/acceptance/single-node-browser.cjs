'use strict';

// Read a single private JSON line {origin, auth:{email,password}, id, shots}.
// The only write request is the browser's login. Never print request data,
// node identifiers, URLs, browser errors, or filesystem paths.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { chromium, expect } = require('@playwright/test');
const zh = require('../../packages/platform-client/src/i18n/catalogs/zh-CN.json');

let stage = 'input';
let browser;
const deadline = Date.now() + 80000;
const remaining = () => Math.max(1, deadline - Date.now());
const timeout = setTimeout(() => {
  process.stdout.write('{"ok":false,"stage":"deadline"}\n', () => process.exit(1));
}, 84000);

async function input() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert(value.length <= 16384);
    const { origin, auth, id, shots } = JSON.parse(value);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
    assert(new URL(origin).origin === origin && Number(new URL(origin).port) >= 1024);
    assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
    assert(typeof auth.email === 'string' && auth.email && typeof auth.password === 'string' && auth.password);
    assert(path.isAbsolute(shots) && shots === path.normalize(shots));
    const parent = fs.realpathSync(path.dirname(shots));
    const owner = fs.statSync(parent);
    const repo = path.resolve(__dirname, '../..');
    assert(parent !== repo && !parent.startsWith(repo + path.sep));
    assert(owner.uid === process.getuid() && !(owner.mode & 0o077));
    const dir = path.join(parent, path.basename(shots));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    const stat = fs.lstatSync(dir);
    assert(stat.isDirectory() && stat.uid === process.getuid() && !fs.readdirSync(dir).length);
    return { origin, auth, id, dir };
  } finally {
    lines.close();
    process.stdin.pause();
  }
}

const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 0 });
function bytes(value) {
  assert(Number.isSafeInteger(value) && value >= 0);
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  const digits = i && value < 10 ? 1 : 0;
  return value.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }) + ' ' + units[i];
}

function expected(snapshot) {
  const { cpuUtilization: cpu, networkRxBytesPerSecond: rx, networkTxBytesPerSecond: tx } = snapshot;
  assert(Number.isFinite(cpu) && cpu >= 0 && cpu <= 1);
  const values = [percent.format(cpu)];
  for (const metric of ['memory', 'filesystem']) {
    const used = snapshot[metric + 'UsedBytes'];
    const total = snapshot[metric + 'TotalBytes'];
    assert(total > 0 && used <= total);
    values.push(percent.format(used / total), bytes(used) + ' / ' + bytes(total));
  }
  values.push(zh['observabilityEntity.network.receive'].replace('{rate}', bytes(rx)),
    zh['observabilityEntity.network.send'].replace('{rate}', bytes(tx)));
  return values;
}

async function run() {
  const { origin, auth, id, dir } = await input();
  stage = 'launch';
  browser = await chromium.launch({ headless: true, timeout: 12000,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' });
  const detail = '/observability/nodes/' + id;
  const api = origin + '/api/v1/apps/opsweave.ops' + detail;
  const login = origin + '/api/v1/auth/login';
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  let invalid = false, documents = 0, logins = 0, reads = 0, latest;
  page.on('pageerror', () => { invalid = true; });
  await context.routeWebSocket('**/*', socket => { invalid = true; return socket.close(); });
  await context.route('**/*', route => {
    const req = route.request();
    const write = req.method() === 'POST' && req.url() === login && ++logins === 1;
    if (new URL(req.url()).origin !== origin || (req.method() !== 'GET' && !write)) {
      invalid = true;
      return route.abort();
    }
    if (req.resourceType() === 'document') documents++;
    return route.continue();
  });
  page.on('response', response => {
    if (response.url() !== api) return;
    if (response.status() !== 200) invalid = true;
    reads++;
    latest = response.json().catch(() => { invalid = true; });
  });
  await page.addInitScript(() => {
    localStorage.setItem('opsweave-locale', 'zh-CN');
    localStorage.setItem('opsweave-theme', 'light');
  });

  stage = 'login';
  await page.goto(origin + '/app/login?next=' + encodeURIComponent(detail),
    { waitUntil: 'domcontentloaded', timeout: 10000 });
  await page.getByTestId('login-email').fill(auth.email);
  await page.getByTestId('login-password').fill(auth.password);
  const [session] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + '/api/v1/auth/me' && r.status() === 200, { timeout: 10000 }),
    page.getByTestId('login-submit').locator('button').click(),
  ]);
  stage = 'grant';
  const me = await session.json();
  assert(me.session.viaCookie && me.access.allowedSurfaces.includes('workspace'));
  assert(me.applications.applications.some(app => app.applicationId === 'opsweave.ops'));
  await page.waitForURL(origin + '/app' + detail);
  const root = page.getByTestId('observability-entity');
  await expect(root.getByTestId('node-state').locator('code')).toHaveText(id);

  // Read all visible values in one frame, and discard frames that straddle a
  // poll. Comparing complete strings distinguishes 2% from 12% and RX from TX.
  async function frame() {
    const pending = latest;
    const body = await pending;
    if (!body) return null;
    assert.equal(body.id, id);
    const snapshot = body.resourceSnapshot;
    const at = Date.parse(snapshot?.sampledAt);
    if (body.stale !== false || !['READY', 'DEGRADED'].includes(body.status) ||
        !(at <= Date.now() && at >= Date.now() - 120000) ||
        snapshot.networkRxBytesPerSecond == null || snapshot.networkTxBytesPerSecond == null) return null;
    const actual = await root.evaluate(el => {
      const test = key => el.querySelector('[data-testid="reading-' + key + '"]');
      const visible = n => n?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && n.offsetWidth > 0;
      const text = n => visible(n) ? n.innerText.trim() : null;
      if (!['cpu', 'memory', 'filesystem', 'network'].every(k => test(k)?.dataset.reading === 'reading')) return null;
      const result = [text(test('cpu').querySelector('.ow-metric-value'))];
      for (const k of ['memory', 'filesystem']) {
        result.push(text(test(k).querySelector('.ow-metric-value')), text(test(k).querySelector('.ow-metric-detail')));
      }
      return result.concat(text(test('network-rx')), text(test('network-tx')));
    });
    const values = expected(snapshot);
    if (pending !== latest || !actual || !values.every((v, i) => v === actual[i])) return null;
    return { at, values, pending };
  }
  async function sample(previous) {
    let result;
    await expect.poll(async () => {
      result = await frame();
      return !!result && (!previous || (result.at > previous.at &&
        result.values.some((v, i) => v !== previous.values[i])));
    }, { timeout: Math.min(remaining(), previous ? 42000 : 20000), intervals: [200, 500] }).toBe(true);
    return result;
  }
  stage = 'initial';
  const first = await sample();
  stage = 'automatic-refresh';
  const second = await sample(first);
  assert(reads >= 2 && documents === 1 && logins === 1 && !invalid);

  const images = [], sha256 = {};
  const network = root.getByTestId('reading-network');
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.getByTestId('theme-switch').locator('button').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      stage = 'node-' + width + '-' + theme;
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      const verified = await sample();
      assert(verified.at >= second.at);
      const top = await root.boundingBox();
      const bottom = await network.boundingBox();
      const header = await page.getByTestId('app-header').boundingBox();
      assert(top && bottom && header && top.y >= header.y + header.height && top.x >= 0 && top.x + top.width <= width + 1);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert(await root.locator('h1, .ow-entity-state, .metric-grid, .ow-metric, .ow-metric-value, .ow-metric-detail, [data-testid^=reading-network]')
        .evaluateAll(nodes => nodes.every(n => !n.clientWidth || n.scrollWidth <= n.clientWidth + 2)));
      // Only the detail header, state, metrics and network row. Exclude the
      // account, navigation, instance identifiers and audit trail entirely.
      const clip = { ...top, height: bottom.y + bottom.height - top.y };
      const mask = [root.locator('.page-description'), root.getByTestId('node-state').locator('code')];
      const png = await page.screenshot({ fullPage: true, clip, mask, maskColor: '#64748b', animations: 'disabled' });
      assert(!invalid && documents === 1 && logins === 1);
      const name = stage + '.png';
      fs.writeFileSync(path.join(dir, name), png, { mode: 0o600, flag: 'wx' });
      images.push(name);
      sha256[name] = createHash('sha256').update(png).digest('hex');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  assert.equal(new Set(Object.values(sha256)).size, 6);
  return { ok: true, chromium: browser.version(), documents, reads, samples: 2, changed: true,
    sampleTimes: [first.at, second.at].map(at => new Date(at).toISOString()), images, sha256 };
}

(async () => {
  let result;
  try {
    result = await run();
  } catch {
    result = { ok: false, stage };
  } finally {
    try { await browser?.close(); } catch { result = { ok: false, stage: 'close' }; }
    clearTimeout(timeout);
  }
  process.exitCode = result.ok ? 0 : 1;
  console.log(JSON.stringify(result));
})();
