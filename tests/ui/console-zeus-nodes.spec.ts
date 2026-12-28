import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { externalDirectory } from './support/zeus-targets.mjs';

const id = '00000000-0000-4000-8000-000000000012';
const api = '/api/v1/nodes';
const path = api + '/' + id;
const screen = '/admin/nodes';
let out: string;
test.beforeAll(() => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  out = mkdtempSync(join(externalDirectory(root, process.env.OPS_ZEUS_VISUAL_OUT ?? ''), 'nodes-'));
});

async function setup(page: Page, origin: string, role = 'admin') {
  // Only previewed static GETs go to the network. Every API call is intercepted.
  expect(origin).toBe('http://127.0.0.1:48162');
  const state = { role, status: 200, issue: 200, revoked: false, stale: false, empty: false, production: false,
    unexpected: [] as string[], reads: [] as string[], writes: [] as string[] };
  page.on('pageerror', () => state.unexpected.push('pageerror'));
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname;
    const method = request.method();
    const reject = () => {
      state.unexpected.push(method + ' ' + p);
      return route.abort();
    };
    if (url.origin !== origin) return reject();
    // Vite serves only /admin/. Supply that same entry document to the legacy URL.
    if (request.isNavigationRequest() && method === 'GET' && (p === '/nodes' || p === '/nodes/' + id)) {
      return route.fetch({ url: origin + '/admin/index.html', maxRedirects: 0 }).then(response => route.fulfill({ response }));
    }
    if (method === 'GET' && p.startsWith('/admin/')) return route.continue();
    const json = (data: unknown, status = 200) => route.fulfill({ status, json: data });
    if (method !== 'GET') {
      if (state.role !== 'admin' || request.headers()['x-csrf-token'] !== 'fixture') return reject();
      state.writes.push(method + ' ' + p);
      if (method === 'POST' && p === api + '/enrollment-tokens') {
        if (!state.issue) return route.abort();
        return json({ token: 'test-only', expiresAt: new Date(Date.now() + 300000).toISOString() }, state.issue);
      }
      if (method === 'DELETE' && p === path) {
        state.revoked = true;
        return route.fulfill({ status: 204 });
      }
      return reject();
    }
    state.reads.push(p + url.search);
    if (p === '/api/v1/auth/me') return json({
      user: { id: 'fixture', displayName: 'Operator', role: state.role }, csrfToken: 'fixture',
      access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
      applications: { applications: [], denied: [] },
    });
    const now = new Date().toISOString();
    if (p === '/api/v1/diagnostics' && state.role === 'admin') {
      return json({ kernel: { version: '0.0.1', database: 'connected', uptimeSeconds: 120 } });
    }
    if (p === '/api/v1/version') return json({ version: '0.0.1', commitSha: 'df0186c'.padEnd(40, '5'),
      environment: state.production ? 'PRODUCTION' : 'STAGING', startedAt: '2026-12-27T00:00:00Z', buildTime: null });
    if (p === '/api/v1/overview') return json(state.empty ? {
      health: 'ATTENTION', nodesTotal: 0, nodesReady: 0, instancesReady: 0, instancesTotal: 0,
      pluginsInstalled: 0, activeDeployments: 0, recentEvents: [],
      attention: [{ severity: 'info', title: 'No nodes enrolled', detail: '', link: '/nodes' }],
    } : {
      health: 'DEGRADED', nodesTotal: 1, nodesReady: 0, instancesReady: 1, instancesTotal: 2,
      pluginsInstalled: 1, activeDeployments: 1,
      attention: [
        { severity: 'warning', title: 'Node worker-01 heartbeat is stale',
          detail: 'Node worker-01 has not sent a heartbeat for longer than the stale threshold.', link: '/nodes/' + id },
        { severity: 'critical', title: 'Deployment dev.test is FAILED', detail: 'RAW_TEST', link: '/plugins/dev.test' },
      ],
      recentEvents: [
        { id: 'recent', eventType: 'pipeline.draft_updated', actorId: 'user', actorType: 'user',
          subjectType: 'pipeline_draft', subjectId: id, action: 'update', result: 'ACCEPTED',
          details: { pipelineId: 'local-flow' }, occurredAt: now },
        { id: 'previous', eventType: 'pipeline.job_failed', actorId: 'user', actorType: 'user',
          subjectType: 'job', subjectId: id, action: 'run', result: 'FAILED', details: {}, occurredAt: now },
      ],
    });
    const sample = { nodeId: id, generation: 1, sampledAt: now, observedAt: now, cpuUtilization: 0,
      memoryUsedBytes: 0, memoryTotalBytes: 8192, filesystemUsedBytes: 4096, filesystemTotalBytes: 8192 };
    const node = { id, name: 'worker-01', generation: 1, status: state.revoked ? 'REVOKED' : 'READY',
      stale: state.stale, os: 'linux', arch: 'arm64', enrolledAt: now, lastSeenAt: now, labels: { zone: 'local' },
      capabilities: ['storage'], instancesReady: 1, instancesTotal: 2, resourceSnapshot: sample,
      ...(state.revoked ? { revokedAt: now } : {}) };
    if (p === api || p === path) {
      if (state.status !== 200) return json({ code: 'UNAVAILABLE', message: 'RAW_TEST' }, state.status);
      return json(p === api ? [node] : node);
    }
    if (p === path + '/instances') return json([{ id: 'in-1', pluginId: 'dev.test', version: '1.2.0',
      state: 'UNKNOWN', restartCount: 0, slot: 0, observedAt: now }]);
    if (p === path + '/resource-history') return json([sample]);
    if (p === '/api/v1/audit') return json({ events: [], scope: { seesAll: false, readableSubjectTypes: ['job'],
      requested: { subjectType: url.searchParams.get('subjectType'), mayRead: false } } });
    return reject();
  });
  return state;
}

const button = (page: Page, id: string) => page.getByTestId(id).locator('button');
async function snapshot(page: Page, name: string) {
  await page.waitForFunction(() => [...document.querySelectorAll('zw-button')].every(host =>
    !host.getClientRects().length || host.querySelector('button')));
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', fullPage: !await page.getByRole('dialog').isVisible() });
}

for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
  const suffix = '-' + width + '-' + theme + '-' + lang;
  test('overview' + suffix, async ({ page, baseURL }) => {
    const state = await setup(page, baseURL!);
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
    await page.addInitScript(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
    await page.goto('/admin/overview');
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('[data-source="diagnostics"]')).toHaveAttribute('data-source-state', 'answered');
    await expect(page.locator('[data-module="kernel"]')).toHaveAttribute('href', '/admin/settings/diagnostics');
    await expect(page.locator('#attention li a').last()).toHaveAttribute('href', '/admin/plugins/dev.test');
    await expect(page.getByTestId('overview-page')).not.toContainText('RAW_TEST');
    await expect(page.getByTestId('overview-events-all')).toHaveAttribute('href', '/admin/activity');
    await expect(page.locator('a.event-row').first()).toHaveAttribute('href', '/admin/pipelines/local-flow');
    await expect(page.locator('a.event-row').last()).toHaveAttribute('href', '/admin/jobs/' + id);
    const identity = page.getByTestId('deployment-version');
    await expect(identity.locator('[data-version-field="environment"] strong')).toHaveText('STAGING');
    await expect(identity.locator('[data-version-field="commit"] strong')).toHaveText('df0186c');
    expect(state.reads.filter(path => path === '/api/v1/version')).toHaveLength(1);
    await snapshot(page, 'overview' + suffix);
    await page.getByTestId('overview-fix-first').press('Enter');
    await expect(page).toHaveURL(screen + '/' + id);
    await expect(page.getByTestId('node-instances')).toBeVisible();
    state.empty = true;
    await page.goto('/admin/overview');
    await expect(page.getByTestId('overview-setup')).toBeVisible();
    await snapshot(page, 'overview-empty' + suffix);
    await page.getByTestId('overview-primary-join').press('Enter');
    await expect(page).toHaveURL(screen);
    await expect(page.getByTestId('nodes-summary')).toBeVisible();
    expect(state.writes).toEqual([]);
    expect(state.unexpected).toEqual([]);
  });

  test('node pages' + suffix, async ({ page, baseURL }) => {
    const state = await setup(page, baseURL!);
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
    await page.addInitScript(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
    await page.goto(screen);
    await expect(page.getByTestId('nodes-summary')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByTestId('nav-nodes')).toHaveAttribute('aria-current', 'page');
    await snapshot(page, 'list' + suffix);
    await button(page, 'nodes-join').press('Enter');
    await expect(page.getByTestId('node-join-dialog')).toBeVisible();
    await snapshot(page, 'join' + suffix);
    await page.keyboard.press('Escape');
    await expect(button(page, 'nodes-join')).toBeFocused();
    await page.locator('[data-status-entity]').click();
    await expect(page.getByTestId('node-instances').locator('[data-status="UNKNOWN"]')).toBeVisible();
    await expect(page.locator('[data-source="node-audit"] [data-async-state]')).toHaveCount(0);
    await button(page, 'node-history-6').press('Enter');
    await expect.poll(() => state.reads.some(p => p.includes('resolution=hour'))).toBe(true);
    await expect(page.locator('[data-source="node-history"] [data-async-state]')).toHaveCount(0);
    await snapshot(page, 'detail' + suffix);
    await button(page, 'node-revoke').click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await snapshot(page, 'confirm' + suffix);
    await page.keyboard.press('Escape');
    await expect(button(page, 'node-revoke')).toBeFocused();
    expect(state.writes).toEqual([]);
    expect(state.unexpected).toEqual([]);
  });
}

test('old node addresses retain only the list filter or the detail tab', async ({ page, baseURL }) => {
  const state = await setup(page, baseURL!, 'operator');
  await page.goto('/nodes?filter=ready&tab=events&next=outside');
  await expect(page.getByTestId('nodes-summary')).toBeVisible();
  await expect(page).toHaveURL(screen + '?filter=ready');
  await page.goto('/nodes/' + id + '?tab=events&next=outside&filter=ready');
  await expect(page.getByTestId('node-instances')).toBeVisible();
  await expect(page).toHaveURL(screen + '/' + id + '?tab=events');
  expect(state.writes).toEqual([]);
  expect(state.unexpected).toEqual([]);
});

test('read-only operator cannot enroll or revoke, including on a deep link', async ({ page, baseURL }) => {
  const state = await setup(page, baseURL!, 'operator');
  await page.goto(screen);
  await expect(page.getByTestId('nodes-summary')).toBeVisible();
  await expect(button(page, 'nodes-join')).toBeDisabled();
  await page.goto(screen + '/' + id);
  await expect(page.getByTestId('node-instances')).toBeVisible();
  await expect(page.getByTestId('node-revoke')).toHaveCount(0);
  expect(state.writes).toEqual([]);
  expect(state.unexpected).toEqual([]);
});

test('a lost issuance is checked once and a confirmed revoke is read back', async ({ page, baseURL }) => {
  const state = await setup(page, baseURL!);
  state.issue = 0;
  await page.goto(screen);
  await expect(page.getByTestId('nodes-summary')).toBeVisible();
  await button(page, 'nodes-join').click();
  await button(page, 'node-confirm').click();
  await expect(page.getByTestId('node-write-result')).toHaveAttribute('data-result', 'verify.readbackFailed');
  expect(state.reads.some(p => p.includes('subjectType=enrollment_token'))).toBe(true);
  await button(page, 'node-dialog-close').click();
  await page.goto(screen + '/' + id);
  await button(page, 'node-revoke').click();
  const before = state.reads.filter(p => p === path).length;
  await button(page, 'node-confirm').click();
  await expect(page.getByTestId('node-write-result')).toHaveAttribute('data-result', 'nodeDetail.revoked.title');
  expect(state.reads.filter(p => p === path).length).toBeGreaterThan(before);
  expect(state.writes).toEqual(['POST ' + api + '/enrollment-tokens', 'DELETE ' + path]);
  expect(state.unexpected).toEqual([]);
});

test('a successful issuance is masked initially and removed on close', async ({ page, baseURL }) => {
  const state = await setup(page, baseURL!);
  await page.goto(screen);
  await expect(page.getByTestId('nodes-summary')).toBeVisible();
  await button(page, 'nodes-join').click();
  await button(page, 'node-confirm').click();
  await expect(page.getByTestId('node-issued-value')).toHaveValue('');
  await button(page, 'node-token-toggle').click();
  await expect(page.getByTestId('node-issued-value')).toHaveValue('test-only');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('node-issued-value')).toHaveCount(0);
  expect(state.writes).toEqual(['POST ' + api + '/enrollment-tokens']);
  expect(state.unexpected).toEqual([]);
});

test('transient and denied responses evict the correct data, then recover', async ({ page, baseURL }) => {
  const state = await setup(page, baseURL!);
  await page.goto(screen);
  await expect(page.getByTestId('nodes-summary')).toBeVisible();
  state.status = 503;
  await button(page, 'nodes-refresh').click();
  await expect(page.locator('[data-notice="stale"]')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('RAW_TEST');
  state.status = 403;
  await button(page, 'nodes-refresh').click();
  await expect(page.locator('[data-async-state="forbidden"]')).toBeVisible();
  await expect(page.locator('[data-status-entity]')).toHaveCount(0);
  state.status = 200;
  await button(page, 'nodes-retry').click();
  await expect(page.getByTestId('nodes-summary')).toBeVisible();
  expect(state.unexpected).toEqual([]);
});

for (const width of [1440, 390]) {
  test('node accessibility at ' + width, async ({ page, baseURL }) => {
    await setup(page, baseURL!);
    await page.setViewportSize({ width, height: 900 });
    const audit = async (selector: string) => {
      const result = await new AxeBuilder({ page }).include(selector)
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(result.violations.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
    };
    await page.goto(screen);
    await expect(page.getByTestId('nodes-summary')).toBeVisible();
    await audit('[data-testid="nodes-page"]');
    await page.locator('[data-status-entity]').click();
    await expect(page.locator('[data-status="UNKNOWN"]')).toBeVisible();
    await audit('[data-testid="node-detail-page"]');
  });
}

test('the production overview does not expose deployment identity', async ({ page, baseURL }) => {
  const state = await setup(page, baseURL!);
  state.production = true;
  const version = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/version');
  await page.goto('/admin/overview');
  expect((await version).status()).toBe(200);
  await expect(page.getByTestId('overview-observed')).toBeVisible();
  await expect(page.getByTestId('deployment-version')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('df0186c');
  expect(state.unexpected).toEqual([]);
});
