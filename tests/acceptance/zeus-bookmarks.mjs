// Started only by zeus-local.py in a private Kernel/PG directory. Full document
// navigation, no Vite fallback, mocked API, retained login or remote requests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { chromium, expect } from '@playwright/test';

const uuid = '11111111-1111-4111-8111-111111111111';
const pipeline = 'missing-pipeline';
const plugin = 'dev.missing.local';
const cases = [
  ['/plugins', 'plugins-summary', '/plugins'],
  ['/plugins/install', 'install-dropzone'],
  ['/plugins/:id', 'plugin-retry', '/plugins/' + plugin, 404],
  ['/nodes', 'nodes-page', '/nodes'],
  ['/nodes/:id', 'node-retry', '/nodes/' + uuid, 404],
  ['/pipelines', 'pipelines-page', '/pipelines'],
  ['/pipelines/:pipelineId', 'pipeline-retry', '/pipelines/' + pipeline, 404],
  ['/pipelines/:pipelineId/editor', 'studio-error', '/pipelines/' + pipeline, 404],
  ['/pipelines/:pipelineId/run', 'job-pipeline-retry', '/pipelines/' + pipeline, 404],
  ['/jobs', 'jobs-status-filter', '/jobs'],
  ['/jobs/:jobId', 'job-detail-page', '/jobs/' + uuid, 404],
  ['/governance', 'governance-no-workspace', '/business-workspaces'],
  ['/access', 'access-users', '/users'],
  ['/settings', 'settings-policies', '/settings/runtime-policies'],
  ['/settings/diagnostics', 'diagnostics-visual', '/diagnostics'],
  ['/ops-center', 'ops-center-health', '/overview'],
  ['/instances/:id/logs', 'logs-error', '/instances/' + uuid, 404],
  ['/ext/*', 'extension-denied', '/extensions'],
  ['/activity', 'activity-count', '/audit'],
];
const me = '/api/v1/auth/me';
const login = '/api/v1/auth/login';
const staticPaths = new Set(['/favicon.svg', '/favicon.ico']);
const api = new Set(['/version', '/overview', '/extensions', '/publishers', '/business-workspaces', '/nodes', '/plugins',
  ...cases.map(row => row[2]).filter(Boolean)].map(path => '/api/v1' + path));
let browser;
let stage = 'fixture';
let index = 0;

function bookmarks() {
  const inventory = new URL('../../docs/design/ops-web-zeus/migration-inventory.json', import.meta.url);
  const { legacy } = JSON.parse(readFileSync(inventory, 'utf8'));
  assert.equal(cases.length, 19);
  assert.deepEqual(cases.map(row => row[0]).sort(), legacy.map(row => row.path).sort());
  const params = { tab: 'overview', filter: 'ready', draft: uuid, node: 'source' };
  return cases.map(([pattern, marker, api, expected = 200]) => {
    const { query } = legacy.find(row => row.path === pattern);
    const path = pattern.replace(':id', pattern.startsWith('/plugins') ? plugin : uuid)
      .replace(':jobId', uuid).replace(':pipelineId', pipeline).replace('*', 'trusted-team/hello');
    const keep = new URLSearchParams(query.map(key => [key, params[key]])).toString();
    const input = new URLSearchParams({ drop: 'discard', next: '/app/home', node: 'source',
      draft: uuid, filter: 'ready', tab: 'overview' });
    return { source: path + '?' + input + '#discard', target: '/admin' + path + (keep ? '?' + keep : ''),
      marker, read: api ? '/api/v1' + api : null, expected };
  });
}

async function run() {
  const dir = realpathSync('.');
  assert.equal(dirname(dir), realpathSync('/tmp'));
  assert.match(basename(dir), /^ow-zeus-[A-Za-z0-9]{8}$/);
  assert.equal(lstatSync(dir).mode & 0o077, 0);
  assert.ok(lstatSync('pg/postmaster.pid').isFile() && lstatSync('.s.PGSQL.5432').isSocket());
  const { origin, admin, html } = JSON.parse(readFileSync(0, 'utf8'));
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
  assert.equal(readFileSync('origin', 'utf8'), origin);
  assert.equal(admin.email, 'manager@example.invalid');
  assert.match(admin.password, /^[a-zA-Z0-9_-]{32}$/);
  assert.match(html, /^[0-9a-f]{64}$/);
  const paths = bookmarks();
  const visits = { anonymous: 0, authenticated: 0, refresh: 0 };
  let manager;
  browser = await chromium.launch({ args: ['--no-proxy-server', '--disable-background-networking',
    '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  let blocked = false;
  let permit = false;
  let sent = false;
  let documentPath;
  let requests = 0;
  let interrupt;
  let lostReplies = 0;
  let recoveries = 0;
  page.on('pageerror', () => { blocked = true; });
  await context.routeWebSocket('**/*', socket => { blocked = true; return socket.close(); });
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    try {
      assert.ok(!blocked && ++requests <= 1500 && !req.redirectedFrom() && url.origin === origin);
      if (req.method() === 'GET') {
        if (req.isNavigationRequest()) {
          assert.equal(path + url.search, documentPath);
          documentPath = null;
        } else {
          assert.ok(staticPaths.has(path) || /^\/admin\/assets\/[\w.-]+$/.test(path) ||
            (path === me && !url.search) || (sent && api.has(path)));
          if (interrupt === path) {
            interrupt = undefined;
            assert.ok(!url.search && sent && api.has(path));
            const reply = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 5000 });
            try {
              assert.equal(reply.status(), 200);
            } finally {
              await reply.dispose();
            }
            lostReplies++;
            return route.abort('connectionreset');
          }
        }
      } else {
        assert.ok(permit && !sent && req.method() === 'POST' && path === login && !url.search);
        assert.deepEqual(req.postDataJSON(), { email: admin.email, password: admin.password });
        permit = false;
        sent = true;
      }
      return route.continue();
    } catch {
      blocked = true;
      return route.abort();
    }
  });
  async function visit(row, refresh = false) {
    const path = refresh ? row.target : row.source;
    documentPath = path.split('#')[0];
    const waits = [page.waitForResponse(r => r.url() === origin + me)];
    if (sent && row.read) waits.push(page.waitForResponse(r => new URL(r.url()).pathname === row.read));
    const [entry, identity, data] = await Promise.all([
      refresh ? page.reload({ waitUntil: 'domcontentloaded' }) :
        page.goto(origin + path, { waitUntil: 'domcontentloaded' }), ...waits,
    ]);
    assert.equal(documentPath, null);
    assert.equal(entry.status(), 200);
    assert.equal(createHash('sha256').update(await entry.body()).digest('hex'), html);
    assert.equal(identity.status(), sent ? 200 : 401);
    if (sent) assert.equal((await identity.json()).user.id, manager);
    if (data) assert.equal(data.status(), row.expected);
    if (!sent) {
      await expect(page.getByTestId('login-email')).toBeVisible();
      await expect(page).toHaveURL(origin + '/admin/login?next=' + encodeURIComponent(row.target));
    } else {
      await expect(page).toHaveURL(origin + row.target);
      await expect(page.getByTestId(row.marker)).toBeVisible();
      if (['nodes-page', 'pipelines-page', 'jobs-status-filter'].includes(row.marker)) {
        await expect(page.locator('[data-empty-state="none"]')).toBeVisible();
      }
      if (row.marker === 'job-detail-page') await expect(page.locator('[data-job-error]')).toBeVisible();
      if (row.marker === 'job-pipeline-retry') await expect(page.getByTestId('job-no-workspace')).toBeVisible();
      if (row.marker === 'ops-center-health') await expect(page.getByTestId('ops-center-nodes-empty')).toBeVisible();
      assert.equal(page.url(), origin + row.target);
    }
    assert.ok(!blocked);
    visits[stage]++;
  }
  async function recovery(row) {
    const center = row.marker === 'ops-center-health';
    const marker = page.getByTestId(row.marker);
    const refresh = page.getByTestId(center ? 'ops-center-refresh' : 'diagnostics-refresh').locator('button');
    const stale = page.locator('[data-notice="stale"]');
    const url = origin + row.read;
    await expect(refresh).toBeEnabled();
    await expect(stale).toHaveCount(0);
    const baseline = center ? await marker.getAttribute('data-health') : null;
    if (center) assert.ok(baseline && !['STALE', 'READY'].includes(baseline));
    stage = 'interrupt';
    interrupt = row.read;
    await Promise.all([page.waitForEvent('requestfailed', request => request.url() === url), refresh.click()]);
    assert.ok(!blocked && !interrupt && lostReplies === recoveries + 1);
    await expect(stale).toBeVisible();
    assert.ok(Number.isFinite(Date.parse(await stale.getAttribute('data-observed-at'))));
    await expect(marker).toBeVisible();
    if (center) {
      await expect(marker).toHaveAttribute('data-health', 'STALE');
      await expect(page.getByTestId('ops-center-nodes-empty')).toBeVisible();
    }
    stage = 'recover';
    const [reply] = await Promise.all([page.waitForResponse(url), refresh.click()]);
    assert.equal(reply.status(), 200);
    await expect(stale).toHaveCount(0);
    if (center) {
      await expect(marker).toHaveAttribute('data-health', baseline);
      await expect(page.getByTestId('ops-center-nodes-empty')).toBeVisible();
    } else {
      const toggle = page.getByTestId('diagnostics-toggle').locator('button');
      await toggle.click();
      await expect(page.getByTestId('diagnostics-raw')).toBeVisible();
      await toggle.click();
      await expect(page.getByTestId('diagnostics-raw')).toHaveCount(0);
      await expect(marker).toBeVisible();
    }
    assert.equal(page.url(), origin + row.target);
    assert.ok(!blocked);
    recoveries++;
  }
  for (const [i, row] of paths.entries()) {
    stage = 'anonymous';
    index = i + 1;
    await visit(row);
  }
  stage = 'login';
  await page.getByTestId('login-email').fill(admin.email);
  await page.getByTestId('login-password').fill(admin.password);
  permit = true;
  const [signed] = await Promise.all([page.waitForResponse(r => r.url() === origin + login),
    page.getByTestId('login-submit').locator('button').click()]);
  assert.equal(signed.status(), 200);
  const { user } = await signed.json();
  assert.ok(user.id && user.role === 'admin' && user.email === admin.email);
  manager = user.id;
  await expect(page).toHaveURL(origin + paths.at(-1).target);
  await expect(page.getByTestId(paths.at(-1).marker)).toBeVisible();
  assert.ok(sent && !blocked && !permit);
  for (const [i, row] of paths.entries()) {
    index = i + 1;
    stage = 'authenticated';
    await visit(row);
    stage = 'refresh';
    await visit(row, true);
    if (row.marker === 'ops-center-health' || row.marker === 'diagnostics-visual') await recovery(row);
  }
  stage = 'isolation';
  await context.close();
  assert.ok(!blocked && sent && !permit);
  assert.ok(!interrupt && lostReplies === 2 && recoveries === 2);
  return [visits.anonymous, visits.authenticated, visits.refresh, requests, lostReplies, recoveries];
}

try {
  const counts = await run();
  process.stdout.write('verified ' + counts.join(' ') + '\n');
} catch {
  process.exitCode = 1;
  process.stdout.write('failed ' + stage + ' ' + index + '\n');
} finally {
  await browser?.close();
}
