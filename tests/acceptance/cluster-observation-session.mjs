// A4 driver. Receive only disposable identities on an anonymous pipe. Never
// log HTTP bodies, browser diagnostics, paths, origins or credentials.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const { chromium, expect } = createRequire(new URL('../ui/package.json', import.meta.url))('@playwright/test');
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const output = msg => process.stdout.write(JSON.stringify(msg) + '\n');
async function send(msg) {
  output(msg);
  assert.equal((await read()).ok, true);
}
const change = action => send({ action });
let browser;
let stage = 'launch';

async function run({ url, workspace, other, cluster, users, html, history, replayTarget, historyShots }) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(html, /^[a-f0-9]{64}$/);
  browser = await chromium.launch({ headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server', '--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] });
  const context = await browser.newContext({
    baseURL: url, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
  });
  let rejected = 0;
  let authWrite = null;
  await context.routeWebSocket('**/*', socket => { rejected++; return socket.close(); });
  await context.route('**/*', route => {
    const req = route.request();
    const target = new URL(req.url());
    if (target.origin === url && !target.username && !target.password && !req.redirectedFrom()) {
      if (req.method() === 'GET') return route.continue();
      if (req.method() === 'POST' && authWrite === target.pathname + target.search) {
        authWrite = null;
        return route.continue();
      }
    }
    rejected++;
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', () => { rejected++; });
  page.setDefaultTimeout(12_000);
  const id = name => page.getByTestId(name);
  const app = '/app/observability/clusters';
  const selectedPath = app + '/' + cluster + '?workspaceId=' + workspace;
  const otherPath = app + '?workspaceId=' + other;
  const api = '/api/v1/apps/opsweave.ops/workspaces/' + workspace + '/clusters';
  const detail = api + '/' + cluster;
  let historyPath;
  const button = name => id(name).locator('button');
  const refresh = () => button('clusters-refresh').click();
  const forbidden = () => id('clusters-forbidden').waitFor();
  const responded = path => page.waitForResponse(r => new URL(r.url()).pathname === path);
  const clear = async () => {
    for (const testId of ['target-link', 'target-copy', 'cluster-coverage', 'cluster-link', 'cluster-detail', 'history-list', 'target-timeline']) {
      await expect(id(testId)).toHaveCount(0);
    }
  };
  const ready = async () => {
    await expect(id('target-gap')).toHaveCount(3);
    await expect(id('target-health')).toHaveCount(0);
    await expect(button('clusters-refresh')).toBeEnabled();
    // UI priority and locale sorting differ from the database result order.
    if (history.length) {
      assert.match(replayTarget, /^[a-f0-9-]{36}$/);
      if (new URL(page.url()).searchParams.get('targetId') !== replayTarget) {
        await page.locator('[data-target-id="' + replayTarget + '"]').getByTestId('target-link').click();
      }
    } else if (!await id('target-copy').count()) await id('target-link').first().click();
    await id('target-copy').waitFor();
    if (!history.length) return;
    const target = new URL(page.url()).searchParams.get('targetId');
    assert.equal(target, replayTarget);
    historyPath = detail + '/targets/' + target + '/history';
    const windows = [1, 6, 24];
    for (const hours of windows) {
      const pending = responded(historyPath);
      await id(hours === 1 ? 'history-open' : 'history-hours-' + hours).click();
      const response = await pending;
      assert.equal(response.status(), 200);
      assert.equal(response.headers()['cache-control'], 'private, no-store');
      const body = await response.json();
      assert.equal(body.hours, hours);
      assert.deepEqual(body.items.map(item => item.observation), history);
      assert.equal(body.nextCursor, null);
      const rows = id('history-list').getByRole('listitem');
      await expect(rows).toHaveCount(4);
      await expect(id('history-hours-' + hours)).toHaveAttribute('aria-pressed', 'true');
      for (const [index, sample] of history.entries()) {
        const row = rows.nth(index);
        const times = row.locator('time');
        await expect(times.first()).toHaveAttribute('datetime', sample.observedAt);
        await expect(times.last()).toHaveAttribute('datetime', sample.occurredAt);
        if (sample.httpStatus) await expect(row.locator('strong')).toContainText(String(sample.httpStatus));
        else {
          assert.equal(sample.reason, 'TIMEOUT');
          await expect(row.locator('strong')).not.toContainText(/200|503/);
        }
        if (historyShots && hours === 24) {
          // Only a synthetic observation card, never the page or the account bar.
          await row.scrollIntoViewIfNeeded();
          const png = await row.screenshot({ animations: 'disabled' });
          await writeFile(join(historyShots, 'sample-' + (history.length - index) + '.png'), png,
            { flag: 'wx', mode: 0o600 });
        }
      }
    }
    if (historyShots) {
      historyShots = null;
      await send({ event: 'history-cards', count: history.length, hours: 24 });
    }
    await send({ event: 'history-verified', windows, newestFirst: history.map(item => item.reason) });
  };
  async function login(actor) {
    stage = 'login-' + actor;
    const entry = await page.goto('/app/login');
    assert.equal(entry.status(), 200);
    assert.equal(createHash('sha256').update(await entry.body()).digest('hex'), html);
    await page.locator('input[type=email]').fill(users[actor].email);
    await page.locator('input[type=password]').fill(users[actor].password);
    const result = responded('/api/v1/auth/login');
    authWrite = '/api/v1/auth/login';
    await button('login-submit').click();
    assert.equal((await result).status(), 200);
    assert.equal(authWrite, null);
    await id('zeus-shell').waitFor();
    const me = await page.request.get('/api/v1/auth/me', { maxRedirects: 0 });
    assert.equal(me.status(), 200);
    assert.equal((await me.json()).user.id, users[actor].userId);
    await send({ event: 'browser-login', actor, status: 200 });
  }
  async function logout() {
    stage = 'logout';
    const result = responded('/api/v1/auth/logout');
    authWrite = '/api/v1/auth/logout';
    await button('sign-out').click();
    assert.ok((await result).ok());
    assert.equal(authWrite, null);
    await clear();
    assert.equal((await page.request.get('/api/v1/auth/me', { maxRedirects: 0 })).status(), 401);
  }
  async function readStatus(status, code) {
    for (const path of [api, detail, ...(historyPath ? [historyPath] : [])]) {
      const reply = await page.request.get(path, { maxRedirects: 0 });
      assert.equal(reply.status(), status);
      const body = await reply.json();
      if (code) {
        assert.equal(body.code, code);
        assert.ok(!body.targets && !body.cluster && !body.items);
      }
    }
  }
  // Delay only the completed, authenticated 200. No status, headers, payload
  // or other endpoint is fabricated. The browser may abort before release.
  async function holdRefresh() {
    let entered, finish, release;
    const captured = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const done = new Promise(resolve => { finish = resolve; });
    let request;
    const handler = async route => {
      request = route.request();
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
        assert.equal(response.status(), 200);
        assert.equal(response.headers()['cache-control'], 'private, no-store');
        const original = await response.json();
        assert.equal(original.workspaceId, workspace);
        assert.equal(original.targets.length, 3);
        entered(true);
        await gate;
        await route.fulfill({ response });
        finish(true);
      } catch {
        entered(false);
        finish(false);
      }
    };
    await page.route(url + detail, handler, { times: 1 });
    await refresh();
    assert.equal(await Promise.race([captured, delay(6000, false, { ref: false })]), true);
    return async () => {
      await page.evaluate(() => {
        const containsData = () => Boolean(document.querySelector(
          '[data-target-id], [data-cluster-id], [data-testid="target-copy"], [data-testid="cluster-coverage"]',
        ));
        window.resurfaced = containsData();
        window.watcher = new MutationObserver(() => { if (containsData()) window.resurfaced = true; });
        window.watcher.observe(document.body, { subtree: true, childList: true });
      });
      release();
      const released = await Promise.race([done, delay(5000, null, { ref: false })]);
      assert.notEqual(released, null);
      await delay(350);
      const aborted = Boolean(request.failure());
      assert.ok(released || aborted);
      assert.equal(await page.evaluate(() => {
        window.watcher.disconnect();
        return window.resurfaced;
      }), false);
      await clear();
      await send({ event: 'late-response', boundary: stage, originalStatus: 200, aborted, resurfaced: false });
    };
  }
  await login('reader');
  stage = 'open-detail';
  await page.goto(selectedPath);
  await ready();
  stage = 'workspace-change';
  const releaseWorkspace = await holdRefresh();
  await id('clusters-workspace').click();
  // The only other member workspace sorts before the pilot by key.
  await page.getByRole('option').first().click();
  await page.waitForURL(url + otherPath);
  await id('clusters-empty').waitFor();
  await releaseWorkspace();
  await page.goBack();
  await ready();
  await send({ event: 'workspace-return', targets: 3 });

  stage = 'session-change';
  const releaseAccount = await holdRefresh();
  await logout();
  await login('outsider');
  stage = 'session-change';
  await page.goto(otherPath);
  await id('clusters-empty').waitFor();
  await releaseAccount();
  await readStatus(404, 'CLUSTER_NOT_FOUND');
  await page.goto(selectedPath);
  await forbidden();
  await clear();
  await send({ event: 'cross-workspace-denied', status: 404 });
  await logout();
  await change('single');
  await login('reader');
  await page.goto(selectedPath);
  await ready();

  stage = 'remove-member';
  const releaseMember = await holdRefresh();
  await change('remove-member');
  await readStatus(404, 'CLUSTER_NOT_FOUND');
  // The delayed response must time out and expose history only. Let the
  // next real poll clear the selected service before releasing the old 200.
  await id('clusters-stale').waitFor({ timeout: 8000 });
  await id('target-history').waitFor();
  await id('clusters-forbidden').waitFor({ timeout: 16000 });
  await clear();
  await releaseMember();
  await send({ event: 'membership-denied', status: 404, automaticPoll: true });
  await change('restore-member');
  await refresh();
  await ready();

  for (const [action, code] of [
    ['remove-verb', 'APPLICATION_PERMISSION_FORBIDDEN'],
    ['remove-entry', 'APPLICATION_FORBIDDEN'],
  ]) {
    stage = action;
    await change(action);
    await readStatus(403, code);
    if (action === 'remove-verb') await id('clusters-forbidden').waitFor({ timeout: 17000 });
    else {
      const checked = responded('/api/v1/auth/me');
      await refresh();
      assert.equal((await checked).status(), 200);
      await id('access-denied-page').waitFor();
      await expect(id('zeus-shell')).toHaveCount(0);
    }
    await clear();
    await send({ event: 'access-denied', action, code, status: 403 });
  }
  await change('restore-entry');
  await button('gate-reverify').click();
  await id('zeus-shell').waitFor();
  await page.goto(selectedPath);
  await ready();
  for (const action of ['disable', 'expire']) {
    stage = action;
    await change(action);
    await readStatus(401, 'UNAUTHENTICATED');
    await id('login-submit').waitFor({ timeout: 17000 });
    await clear();
    await send({ event: 'session-rejected', action, status: 401, automaticPoll: true });
    if (action === 'disable') {
      await change('enable');
      assert.equal((await page.request.get('/api/v1/auth/me', { maxRedirects: 0 })).status(), 401);
    }
    await login('reader');
    await page.goto(selectedPath);
    await ready();
  }
  stage = 'final-check';
  await change('verify');
  assert.equal(rejected, 0);
  await context.close();
}

try {
  await run(await read());
  await browser.close();
  output({ event: 'browser-passed', realLogin: true, replacedResponses: 0, crossOriginRequests: 0 });
} catch (error) {
  // Keep failures useful without disclosing browser/HTTP diagnostic text.
  const line = Number(error.stack?.match(/cluster-observation-session\.mjs:(\d+):/)?.[1]) || 0;
  output({ event: 'browser-failed', stage, line, timeout: error.name === 'TimeoutError' });
  if (browser) await browser.close();
  process.exitCode = 1;
} finally {
  await lines.return();
}
