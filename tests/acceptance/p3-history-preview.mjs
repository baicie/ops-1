// P8.3 / Z4. Use only the loopback site and disposable identity sent by the
// private Python runner. Login is the sole browser write.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium, expect } = createRequire(new URL('../ui/package.json', import.meta.url))('@playwright/test');
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const output = msg => process.stdout.write(JSON.stringify(msg) + '\n');
async function send(msg) {
  output(msg);
  const reply = await read();
  assert.equal(reply.ok, true);
  return reply;
}
const rounded = ms => Math.round(ms * 10) / 10;
let stage = 'launch';
let browser;

function synthetic(anchor, offset) {
  const at = anchor - offset * 30_000;
  return {
    observation: {
      observedAt: new Date(at).toISOString(), occurredAt: new Date(at - 1).toISOString(),
      bindingGeneration: offset < 25 ? 2 : 1, collectorName: 'Probe', durationMs: offset === 10 ? 3000 : 5,
      httpStatus: offset === 10 ? null : offset === 11 ? 503 : 200,
      reason: offset === 10 ? 'TIMEOUT' : offset === 11 ? 'HTTP_STATUS' : 'HTTP_OK',
    },
    olderBoundary: ({ 24: 'BINDING_CHANGED', 49: 'ROUTE_CHANGED', 72: 'GAP' })[offset] ?? null,
  };
}

async function run({ url, workspace, cluster, targets, user, observations, html }) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(html, /^[a-f0-9]{64}$/);
  assert.equal(new Set(targets).size, 3);
  for (const id of [workspace, cluster, ...targets]) assert.match(id, /^[a-f0-9-]{36}$/);
  const api = '/api/v1/apps/opsweave.ops/workspaces/' + workspace + '/clusters';
  const path = index => api + '/' + cluster + '/targets/' + targets[index] + '/history';
  browser = await chromium.launch({ headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server', '--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] });
  const context = await browser.newContext({
    baseURL: url, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
  });
  let login = false;
  let rejected = 0;
  await context.routeWebSocket('**/*', socket => { rejected++; return socket.close(); });
  await context.route('**/*', route => {
    const req = route.request();
    const target = new URL(req.url());
    if (target.origin === url && !target.username && !target.password && !req.redirectedFrom()) {
      if (req.method() === 'GET') return route.continue();
      if (req.method() === 'POST' && login && target.pathname + target.search === '/api/v1/auth/login') {
        login = false;
        return route.continue();
      }
    }
    rejected++;
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const id = name => page.getByTestId(name);
  const response = path => page.waitForResponse(r => new URL(r.url()).pathname === path);
  page.on('pageerror', () => { rejected++; });
  const reads = [];
  let peakReads = 0;
  let readCount = 0;
  let historyReads = 0;
  let waitMs = 0;
  // Account for background detail polling too. Leave room for those polls
  // throughout each cooldown and for the final direct denied read.
  function recent() {
    while (reads.length && reads[0] < performance.now() - 61_000) reads.shift();
    return reads.length;
  }
  page.on('request', req => {
    const { pathname } = new URL(req.url());
    if (pathname.startsWith(api) && req.method() === 'GET') {
      reads.push(performance.now());
      readCount++;
      if (pathname.endsWith('/history')) historyReads++;
      peakReads = Math.max(peakReads, recent());
    }
  });
  page.on('response', r => { if (r.status() === 429) rejected++; });
  async function budget(count = 1) {
    while (recent() + count > 47) {
      const pause = Math.ceil(reads[0] + 61_001 - performance.now());
      if (pause > 0) {
        waitMs += pause;
        if (pause >= 1000) await send({ event: 'z4-wait', ms: pause, historyReads });
        await delay(pause);
      }
    }
    assert.ok(peakReads < 60 && rejected === 0);
  }

  stage = 'login';
  const entry = await page.goto('/app/login');
  assert.equal(entry.status(), 200);
  assert.equal(createHash('sha256').update(await entry.body()).digest('hex'), html);
  await page.locator('input[type=email]').fill(user.email);
  await page.locator('input[type=password]').fill(user.password);
  const pending = response('/api/v1/auth/login');
  login = true;
  await id('login-submit').locator('button').click();
  assert.equal((await pending).status(), 200);
  assert.equal(login, false);
  await id('zeus-shell').waitFor();
  const me = await page.request.get('/api/v1/auth/me', { maxRedirects: 0 });
  assert.equal((await me.json()).user.id, user.userId);
  await send({ event: 'browser-login', chromium: browser.version(), renderer: 'zeus' });

  async function open(index) {
    stage = 'target-' + index;
    await page.goto('/app/observability/clusters/' + cluster + '?workspaceId=' + workspace + '&targetId=' + targets[index]);
    await id('history-open').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('targetId'), targets[index]);
    await expect(id('history-list')).toHaveCount(0);
  }

  // Measure the trusted click event through DOM commit. Exclude automation,
  // budget waits, assertions and paint. A new list must replace the old one.
  async function arm(control, expected) {
    await control.evaluate((button, expected) => {
      const find = selector => document.querySelector('[data-testid="' + selector + '"]');
      const first = () => find('history-list')?.querySelector('li');
      const prior = first();
      window.historyCommit = null;
      button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        const start = performance.now();
        const monitor = new MutationObserver(() => {
          const complete = expected.count === 0 ? find('history-empty')
            : first() && first() !== prior && first().querySelector('time')?.dateTime === expected.first
            && find('history-list').children.length === expected.count;
          if (complete) {
            window.historyCommit = performance.now() - start;
            monitor.disconnect();
          }
        });
        monitor.observe(document.body, { childList: true, subtree: true });
      }, { once: true, capture: true });
    }, { count: expected.length, first: expected[0]?.observation.observedAt });
  }

  let maxQueryMs = 0;
  async function check(index, hours, expected, previous, offset = 0) {
    const label = [index, hours, offset].join('-');
    stage = 'budget-' + label;
    await budget();
    const control = id(previous ? 'history-older' : hours === 1 ? 'history-open' : 'history-hours-' + hours);
    stage = 'click-' + label;
    await arm(control, expected);
    const pending = response(path(index));
    await control.click();
    const result = await pending;
    stage = 'response-' + label;
    assert.equal(result.status(), 200);
    assert.equal(result.headers()['cache-control'], 'private, no-store');
    const params = new URL(result.url()).searchParams;
    assert.equal(params.get('limit'), '25');
    assert.equal(params.get('hours'), String(hours));
    assert.equal(params.get('cursor'), previous?.nextCursor ?? null);
    const body = await result.json();
    const timing = result.request().timing();
    const queryMs = timing.responseEnd - timing.requestStart;
    assert.ok(timing.requestStart >= 0 && queryMs > 0 && queryMs <= 2000);
    maxQueryMs = Math.max(maxQueryMs, queryMs);
    assert.deepEqual([body.workspaceId, body.clusterId, body.targetId, body.hours],
      [workspace, cluster, targets[index], hours]);
    assert.equal(Date.parse(body.asOf) - Date.parse(body.from), hours * 3600_000);
    if (previous) assert.equal(body.asOf, previous.asOf);
    assert.deepEqual(body.items, expected);
    stage = 'commit-' + label;
    await page.waitForFunction(() => window.historyCommit !== null);
    const ms = rounded(await page.evaluate(() => window.historyCommit));
    await expect(id('history-hours-' + hours)).toHaveAttribute('aria-pressed', 'true');
    stage = 'dom-' + label;
    const actual = await id('history-list').getByRole('listitem').evaluateAll(rows => rows.map(row => ({
      times: Array.from(row.querySelectorAll('time'), t => t.dateTime),
      status: row.querySelector('strong')?.textContent.match(/200|503/)?.[0] ?? null,
      break: Boolean(row.querySelector('[data-testid="history-boundary"]')?.textContent),
    })));
    assert.deepEqual(actual, expected.map(({ observation: o, olderBoundary }) => ({
      times: [o.observedAt, o.occurredAt], status: o.httpStatus ? String(o.httpStatus) : null, break: !!olderBoundary,
    })));
    if (!expected.length) await id('history-empty').waitFor();
    return { ms, body, queryMs: rounded(queryMs) };
  }

  await open(0);
  for (const hours of [1, 6, 24]) {
    const { body } = await check(0, hours, observations.map(observation => ({ observation, olderBoundary: null })));
    assert.equal(body.nextCursor, null);
  }
  await send({ event: 'p3-browser', windows: [1, 6, 24], samples: 4, clocksVerified: true });
  await open(2);
  assert.equal((await check(2, 1, [])).body.nextCursor, null);
  await send({ event: 'z4-empty', samples: 0 });
  await open(1);
  // Establish all three snapshots in the first 25 s after inserting data.
  // The cursor then freezes each window during the rate-limit cooldown.
  await budget(36);
  const { anchor } = await send({ action: 'seed' });
  for (const hours of [1, 6, 24]) {
    const total = hours * 120;
    let previous;
    const pages = [];
    const requests = [];
    const seen = new Set();
    for (let offset = 0; offset < total; offset += 25) {
      const items = Array.from({ length: Math.min(total - offset, 25) }, (_, n) => synthetic(anchor, offset + n));
      const { ms, queryMs, body } = await check(1, hours, items, previous, offset);
      assert.equal(body.nextCursor !== null, offset + items.length < total);
      for (const { observation } of body.items) seen.add(observation.observedAt);
      previous = body;
      pages.push(ms);
      requests.push(queryMs);
    }
    assert.equal(seen.size, total);
    await send({ event: 'z4-window', hours, samples: total, pages: pages.length, pageSize: 25,
      boundaries: ['BINDING_CHANGED', 'ROUTE_CHANGED', 'GAP'], timeouts: 1,
      firstMs: hours === 1 ? pages[0] : null, switchMs: hours === 1 ? null : pages[0],
      nextMs: pages.slice(1), requestMs: requests });
  }

  // Hold a genuine authorized 200. Revoke while it is in flight and wait
  // for the ordinary detail poll to clear the timeline before release.
  stage = 'late-history';
  await budget(3);
  let captured, release, finish;
  const entered = new Promise(resolve => { captured = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const done = new Promise(resolve => { finish = resolve; });
  let held;
  await page.route(url + path(1) + '?hours=24&limit=25', async route => {
    held = route.request();
    try {
      assert.equal(held.method(), 'GET');
      const real = await route.fetch({ maxRedirects: 0, timeout: 5000 });
      assert.equal(real.status(), 200);
      assert.equal((await real.json()).targetId, targets[1]);
      captured(true);
      await gate;
      await route.fulfill({ response: real });
      finish(true);
    } catch {
      captured(false);
      finish(false);
    }
  }, { times: 1 });
  await id('history-refresh').click();
  assert.equal(await Promise.race([entered, delay(6000, false, { ref: false })]), true);
  stage = 'revoke';
  await send({ action: 'revoke' });
  await id('clusters-forbidden').waitFor({ timeout: 17_000 });
  await expect(id('target-timeline')).toHaveCount(0);
  await page.evaluate(() => {
    const data = () => !!document.querySelector('[data-testid="history-list"],[data-testid="target-timeline"]');
    window.resurfaced = data();
    new MutationObserver(() => { if (data()) window.resurfaced = true; })
      .observe(document.body, { subtree: true, childList: true });
  });
  release();
  const released = await Promise.race([done, delay(5000, null, { ref: false })]);
  assert.notEqual(released, null);
  await delay(400);
  assert.ok(released || held.failure());
  assert.equal(await page.evaluate(() => window.resurfaced), false);
  await expect(id('history-list')).toHaveCount(0);
  assert.equal(historyReads, 155);
  assert.ok(peakReads < 60 && rejected === 0);
  await send({ event: 'z4-limits', waitMs, readCount, historyReads, browserPeak61s: peakReads,
    maxRequestMs: rounded(maxQueryMs), delayedStatus: 200, aborted: !!held.failure(), resurfaced: false });
}

try {
  await run(await read());
  await browser.close();
  output({ action: 'passed' });
} catch (error) {
  output({ event: 'browser-failed', stage, error: error.name });
  await browser?.close();
  process.exitCode = 1;
} finally {
  process.stdin.destroy();
}
