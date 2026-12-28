// One real browser session, one detail page. Observe automatic polling across
// all four slots. The controller provides assertions only, never API responses.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';

let stage = 'start';
let browser;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const messages = lines[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await messages.next()).value);
const send = data => console.log(JSON.stringify(data));
try {
  const { origin, workspace, cluster, target, shots, auth } = await receive();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  for (const id of [workspace, cluster, target]) assert.match(id, /^[0-9a-f-]{36}$/);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'zh-CN' });
  stage = 'login';
  const session = await context.request.post(origin + '/api/v1/auth/login', {
    data: auth, maxRedirects: 0, timeout: 10000,
  });
  assert.equal(session.status(), 200);
  await session.dispose();
  const page = await context.newPage();
  page.setDefaultTimeout(3500);
  const api = '/api/v1/apps/opsweave.ops/workspaces/' + workspace + '/clusters/' + cluster;
  let invalid = false, documents = 0, reads = 0, latest;
  page.on('pageerror', () => { invalid = true; });
  await context.route('**/*', route => {
    const req = route.request();
    if (new URL(req.url()).origin !== origin || req.method() !== 'GET') {
      invalid = true;
      return route.abort();
    }
    if (req.resourceType() === 'document') documents++;
    return route.continue();
  });
  page.on('response', response => {
    if (new URL(response.url()).pathname !== api) return;
    const cache = response.headers()['cache-control'] || '';
    if (response.status() !== 200 || !cache.includes('private') || !cache.includes('no-store')) invalid = true;
    latest = response.json().catch(() => null);
    reads++;
  });
  await page.addInitScript(() => {
    localStorage.setItem('opsweave-locale', 'zh-CN');
    localStorage.setItem('opsweave-theme', 'light');
  });
  send({ ready: true, chromium: browser.version() });
  const row = page.locator('tr[data-target-id="' + target + '"]');
  const alert = page.getByTestId('cluster-http-alert');
  const root = page.getByTestId('clusters-page');
  const html = page.locator('html');
  for (const mode of ['normal', 'failure', 'timeout', 'recovery']) {
    stage = mode + '-frame';
    const expected = await receive();
    assert.equal(expected.mode, mode);
    if (mode === 'normal') {
      stage = 'navigate';
      await page.goto(origin + '/app/observability/clusters/' + cluster + '?workspaceId=' + workspace,
        { timeout: 12000, waitUntil: 'domcontentloaded' });
    }
    stage = mode + '-response';
    await expect.poll(async () => {
      const body = await latest;
      const item = body?.targets?.[0];
      return body?.targets?.length === 1 && item.targetId === target && item.reason === expected.reason &&
        item.state === expected.state && item.lastAttempt?.observedAt === expected.observedAt &&
        item.lastHttp?.occurredAt === expected.lastHttpAt;
    }, { timeout: 15000, intervals: [150, 300] }).toBe(true);
    stage = mode + '-row';
    await expect(row).toBeVisible();
    await expect(page.locator('tr[data-target-id]')).toHaveCount(1);
    const unknown = mode === 'timeout';
    const indicator = unknown ? 'unknown' : mode === 'failure' ? 'error' : 'ready';
    await expect(row.getByTestId(unknown ? 'target-gap' : 'target-health')
      .locator('[data-indicator="' + indicator + '"]')).toBeVisible();
    if (unknown) await expect(row.getByTestId('target-http')).not.toHaveText(/\d/);
    else await expect(row.getByTestId('target-http')).toHaveText(String(expected.code));

    stage = mode + '-alert';
    const notice = unknown ? 'unconfirmed' : mode === 'failure' ? 'active' : null;
    if (notice) {
      await expect(alert).toHaveCount(1);
      await expect(alert).toBeVisible();
      await expect(alert).toHaveAttribute('role', 'alert');
      await expect(alert).toHaveAttribute('data-state', notice);
      await expect(alert).toHaveAttribute('data-alert-target-id', target);
      await expect(alert.locator('time')).toHaveAttribute('datetime', expected.lastHttpAt);
      await expect(alert.locator('strong')).toContainText('503');
    } else {
      await expect(alert).toHaveCount(0);
    }
    const images = [];
    // Alternate theme order so there is only one user-initiated toggle per slot.
    const current = await html.getAttribute('data-theme');
    for (const theme of [current, current === 'light' ? 'dark' : 'light']) {
      assert(['light', 'dark'].includes(theme));
      if (theme !== current) await page.getByTestId('theme-switch').locator('button').click({ timeout: 2500 });
      await expect(html).toHaveAttribute('data-theme', theme);
      await expect(html).toHaveAttribute('lang', 'zh-CN');
      for (const [width, height] of [[1440, 900], [1024, 768], [390, 844]]) {
        stage = [mode, width, theme].join('-');
        await page.setViewportSize({ width, height });
        await page.evaluate(async () => {
          await document.fonts.ready;
          window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        });
        const clip = await root.boundingBox();
        const header = await page.getByTestId('app-header').boundingBox();
        assert(clip && header && clip.y >= header.y + header.height);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        assert(await root.locator('table, table a, h1, .panel, [role=alert]').evaluateAll(nodes =>
          nodes.every(n => !n.clientWidth || n.scrollWidth <= n.clientWidth + 2)));
        if (notice) await expect(alert).toHaveAttribute('data-state', notice);
        else await expect(alert).toHaveCount(0);
        const name = stage + '.png';
        await page.screenshot({ path: join(shots, name), animations: 'disabled', fullPage: true, clip,
          mask: [page.getByTestId('clusters-workspace')], maskColor: '#64748b' });
        images.push(name);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    assert(!invalid && documents === 1);
    send({ mode, notice, documents, reads, images, ok: true });
  }
} catch {
  send({ failed: true, stage });
  process.exitCode = 1;
} finally {
  lines.close();
  await browser?.close();
}
