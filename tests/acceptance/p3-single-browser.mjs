// One P3 window per process. Send one private JSON line on stdin with origin,
// workspace, cluster, target, auth:{email,password}, html (index.html SHA-256),
// shots, mode, bindingGeneration, observedAt, occurredAt and lastHttpAt.
// The controller must compare closedAt with the next independent claim.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { externalDirectory } from '../ui/support/zeus-targets.mjs';

const windows = new Map([
  ['normal',   ['HEALTHY', 'HTTP_OK', 200, 'ready', null]],
  ['failure',  ['UNHEALTHY', 'HTTP_STATUS', 503, 'error', 'active']],
  ['timeout',  ['UNKNOWN', 'TIMEOUT', null, 'unknown', 'unconfirmed']],
  ['recovery', ['HEALTHY', 'HTTP_OK', 200, 'ready', null]],
]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const now = () => new Date().toISOString();
const startedAt = now();
let stage = 'input';

async function input() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert(value && value.length <= 16384);
    const x = JSON.parse(value);
    assert.match(x.origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
    const url = new URL(x.origin);
    assert(url.origin === x.origin && Number(url.port) >= 1024);
    assert.match(x.html, /^[a-f0-9]{64}$/);
    for (const id of [x.workspace, x.cluster, x.target]) assert.match(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert(windows.has(x.mode) && Number.isSafeInteger(x.bindingGeneration) && x.bindingGeneration > 0);
    for (const at of [x.observedAt, x.occurredAt, x.lastHttpAt]) {
      assert.equal(new Date(at).toISOString(), at);
    }
    assert(x.mode === 'timeout' ? x.lastHttpAt < x.occurredAt : x.lastHttpAt === x.occurredAt);
    assert(typeof x.auth.email === 'string' && x.auth.email && typeof x.auth.password === 'string' && x.auth.password);
    assert.deepEqual(Object.keys(x.auth).sort(), ['email', 'password']);
    x.shots = externalDirectory(fileURLToPath(new URL('../../', import.meta.url)), x.shots);
    const stat = lstatSync(x.shots);
    assert(stat.uid === process.getuid() && !(stat.mode & 0o077));
    assert(!readdirSync(x.shots).some(name => name.startsWith(x.mode + '-')));
    return x;
  } finally {
    lines.close();
    process.stdin.pause();
  }
}

async function snapshot(response, x) {
  assert.equal(response.status(), 200);
  const cache = (response.headers()['cache-control'] || '').toLowerCase().split(',').map(s => s.trim());
  assert(cache.includes('private') && cache.includes('no-store'));
  const body = await response.json();
  const [state, reason, code] = windows.get(x.mode);
  assert.equal(body.workspaceId, x.workspace);
  assert.equal(body.cluster.clusterId, x.cluster);
  assert.equal(body.cluster.state, state);
  assert.equal(body.targets.length, 1);
  const [row] = body.targets;
  assert.equal(row.targetId, x.target);
  assert.equal(row.state, state);
  assert.equal(row.reason, reason);
  const { lastAttempt: attempt, lastHttp: http } = row;
  for (const item of [row, attempt, http]) assert.equal(item.bindingGeneration, x.bindingGeneration);
  assert.equal(attempt.reason, reason);
  assert.equal(attempt.httpStatus, code);
  assert.equal(attempt.observedAt, x.observedAt);
  assert.equal(attempt.occurredAt, x.occurredAt);
  assert.equal(http.occurredAt, x.lastHttpAt);
  if (x.mode === 'timeout') {
    assert.equal(http.reason, 'HTTP_STATUS');
    assert.equal(http.httpStatus, 503);
    assert(http.observedAt < attempt.observedAt);
  } else assert.deepEqual(http, attempt);
  assert.equal(new Date(body.asOf).toISOString(), body.asOf);
  const age = Date.parse(body.asOf) - Date.parse(attempt.observedAt);
  assert(age >= 0 && age < 90000);
  return {
    asOf: body.asOf, state: row.state, reason: attempt.reason, code: attempt.httpStatus,
    bindingGeneration: row.bindingGeneration, observedAt: attempt.observedAt,
    occurredAt: attempt.occurredAt, lastHttpAt: http.occurredAt,
  };
}

async function frame(page, x) {
  const [, , code, indicator, notice] = windows.get(x.mode);
  const row = page.locator('tr[data-target-id]');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-target-id', x.target);
  await expect(row.getByTestId(code === null ? 'target-gap' : 'target-health')
    .locator('[data-indicator="' + indicator + '"]')).toBeVisible();
  const status = row.getByTestId('target-http');
  await expect(status).toBeVisible();
  if (code === null) await expect(status).not.toHaveText(/\d/);
  else {
    await expect(status).toHaveText(String(code));
    await expect(row.locator('time')).toHaveAttribute('datetime', x.occurredAt);
  }
  const alert = page.getByTestId('cluster-http-alert');
  await expect(alert).toHaveCount(notice ? 1 : 0);
  if (notice) {
    await expect(alert).toBeVisible();
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toHaveAttribute('data-alert-target-id', x.target);
    await expect(alert).toHaveAttribute('data-state', notice);
    await expect(alert.locator('time')).toHaveAttribute('datetime', x.lastHttpAt);
    await expect(alert.locator('strong')).toContainText('503');
  }
}

async function measure(context, x) {
  const { origin, workspace, cluster, mode } = x;
  const detail = '/app/observability/clusters/' + cluster + '?workspaceId=' + workspace;
  const api = '/api/v1/apps/opsweave.ops/workspaces/' + workspace + '/clusters/' + cluster;
  const me = '/api/v1/auth/me';
  const allowed = new Set([detail, api, me, '/api/v1/applications', '/api/v1/business-workspaces',
    '/api/v1/extensions', '/api/v1/version', '/favicon.ico', '/favicon.svg']);
  const reads = [];
  let invalid = false, documents = 0;
  await context.routeWebSocket('**/*', socket => { invalid = true; return socket.close(); });
  await context.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname + url.search;
    const asset = /^\/app\/assets\/[a-zA-Z0-9_.-]+\.(?:js|css)$/.test(path);
    if (url.origin !== origin || url.username || url.password || req.redirectedFrom() ||
        req.method() !== 'GET' || !(allowed.has(path) || asset)) {
      invalid = true;
      return route.abort();
    }
    if (req.resourceType() === 'document') documents++;
    return route.continue();
  });
  // The browser context shares its cookie jar with the real Kernel. Do not
  // submit credentials until the approved app shell matches. Never redirect.
  stage = 'candidate';
  const options = { maxRedirects: 0, timeout: 5000 };
  const shell = await context.request.get(origin + '/app/index.html', options);
  assert.equal(shell.status(), 200);
  assert.equal(sha(await shell.body()), x.html);
  await shell.dispose();
  stage = 'login';
  const session = await context.request.post(origin + '/api/v1/auth/login', { ...options, data: x.auth });
  assert.equal(session.status(), 200);
  await session.dispose();
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  page.on('pageerror', () => { invalid = true; });
  page.on('requestfailed', () => { invalid = true; });
  page.on('response', response => {
    if (response.status() >= 300 && !response.url().startsWith(origin + '/favicon.')) invalid = true;
    if (response.url() === origin + api) {
      reads.push(snapshot(response, x).catch(() => { invalid = true; }));
    }
  });
  await page.addInitScript(() => {
    localStorage.setItem('opsweave-locale', 'zh-CN');
    localStorage.setItem('opsweave-theme', 'light');
  });
  stage = 'session';
  const [identity, entry] = await Promise.all([
    page.waitForResponse(origin + me),
    page.goto(origin + detail, { waitUntil: 'domcontentloaded' }),
  ]);
  assert.equal(sha(await entry.body()), x.html);
  const account = await identity.json();
  assert(account.session.viaCookie && account.access.allowedSurfaces.includes('workspace'));
  assert.equal(account.user.email, x.auth.email);
  assert(account.applications.applications.some(app =>
    app.applicationId === 'opsweave.ops' && app.permissions.includes('clusters.read')));
  stage = 'snapshot';
  await page.getByTestId('cluster-detail').waitFor();
  await Promise.all(reads);
  assert(!invalid && reads.length && documents === 1 && page.url() === origin + detail);
  stage = 'alert';
  await frame(page, x);
  const visibleAt = now();
  const root = page.getByTestId('clusters-page');
  const images = [], sha256 = {};
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.getByTestId('theme-switch').locator('button').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
      stage = [mode, width, theme].join('-');
      await page.setViewportSize({ width, height });
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      await frame(page, x);
      const clip = await root.boundingBox();
      const header = await page.getByTestId('app-header').boundingBox();
      assert(clip && header && clip.y >= header.y + header.height);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert(await root.locator('table, table a, h1, .panel, [role=alert]').evaluateAll(nodes =>
        nodes.every(n => !n.clientWidth || n.scrollWidth <= n.clientWidth + 2)));
      const png = await page.screenshot({ animations: 'disabled', fullPage: true, clip,
        mask: [page.getByTestId('clusters-workspace')], maskColor: '#64748b' });
      const name = stage + '.png';
      writeFileSync(join(x.shots, name), png, { mode: 0o600, flag: 'wx' });
      images.push(name);
      sha256[name] = sha(png);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  stage = 'verify';
  const verified = await Promise.all(reads);
  assert.equal(verified.length, reads.length);
  assert(!invalid && documents === 1 && page.url() === origin + detail);
  assert.equal(new Set(Object.values(sha256)).size, 6);
  return { mode, ...verified[0], notice: windows.get(mode)[4], documents, reads: reads.length, images, sha256, visibleAt };
}

let browser, context, timer, result, closedAt;
try {
  const x = await input();
  stage = 'launch';
  browser = await chromium.launch({ headless: true, timeout: 6000, args: [
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server', '--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] });
  timer = setTimeout(() => { stage = 'deadline'; void browser.close().catch(() => {}); }, 18000);
  context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false,
    locale: 'zh-CN', timezoneId: 'UTC', viewport: { width: 1440, height: 900 } });
  result = { ok: true, chromium: browser.version(), ...await measure(context, x) };
} catch {
  result = { ok: false, stage };
} finally {
  clearTimeout(timer);
  if (browser) {
    try {
      try { await context?.close(); } finally { await browser.close(); }
      assert(!browser.isConnected());
      closedAt = now();
    } catch {
      result = { ok: false, stage: 'close' };
    }
  }
}
if (!result.ok) process.exitCode = 1;
console.log(JSON.stringify({ ...result, startedAt, closedAt }));
