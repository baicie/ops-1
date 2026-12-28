import { adminMenu } from './support/admin-menu.mjs';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { externalDirectory } from './support/zeus-targets.mjs';

const PLUGINS = '/api/v1/plugins';
const ID = 'org.example.one';
const API = PLUGINS + '/' + ID;
const LIST = '/admin/plugins';
const DETAIL = LIST + '/' + ID;
const NOW = '2026-12-26T01:00:00Z';
const row = {
  id: ID, name: 'Example Connector', state: 'INSTALLED', activeVersion: '1.0.0', latestVersion: '2.0.0', publisher: 'Example',
  signatureState: 'VERIFIED', hasBackend: true, hasFrontend: false, desiredReplicas: 2, readyInstances: 1,
  totalInstances: 2, isSystem: false, updatedAt: NOW,
};
const pkg = {
  version: '2.0.0', status: 'VERIFIED', signatureState: 'VERIFIED', imageRef: 'example.invalid/one@sha256:123',
  bundleDigest: 'sha256:abc', artifactDigest: 'sha256:xyz', createdAt: NOW,
};
const deployment = {
  id: 'deployment-a', pluginId: ID, version: '2.0.0', generation: 3, desiredReplicas: 2, readyInstances: 2,
  totalInstances: 2, status: 'READY', createdAt: NOW, updatedAt: NOW, placement: {}, resources: { cpuMillis: 500, memoryMiB: 128 },
  instances: [{ id: 'inst-a', deploymentId: 'deployment-a', nodeId: 'node-a', slot: 0, restartCount: 0,
    generation: 3, desiredAction: 'START', state: 'UNKNOWN', lastError: 'untrusted detail' }],
};
const plugin = {
  ...row, activeRevision: { id: 'rev-a', version: '1.0.0', generation: 5, status: 'ACTIVE' },
  manifest: { id: ID, version: '2.0.0', schemaVersion: '1.1', compatibility: { kernelApiMajor: 1, webSdkMajor: 2 } },
  packageVersions: [pkg, { ...pkg, version: '1.0.0' }], deployments: [deployment],
  permissions: ['read:sample'], provides: [{ pluginId: ID, version: '2.0.0', name: 'sample', major: 1, direction: 'PROVIDES' }], requires: [],
};
const NODES = '/api/v1/nodes';
const SPACES = '/api/v1/business-workspaces';
const CATALOG = '/api/v1/gateway/opsweave.data-catalog/api/data-catalog';
const GOVERNANCE = '/admin/governance';
const LOGS = '/admin/instances/inst/logs';
const DETAIL_INSTANCE = '/api/v1/instances/inst';
const LIVE = DETAIL_INSTANCE + '/logs/live';
const node = { id: 'node-1', name: 'node one', generation: 1, status: 'READY', stale: false, os: 'linux', arch: 'arm64',
  enrolledAt: NOW, lastSeenAt: NOW, labels: {}, capabilities: [], instancesReady: 1, instancesTotal: 2 };
const workspace = { workspaceId: 'w', member: true, name: 'West' };
const dataset = { datasetId: 'd', workspaceId: 'w', schemaRevision: 12, name: 'Example dataset' };
const run = { datasetId: 'd', runId: 'r1', status: 'FAILED', createdAt: NOW, recordsExamined: 13, recordsFailed: 3 };
const summary = {
  datasetCount: 3, datasetsWithQualityRuns: 1,
  latestQuality: { passed: 0, failed: 1, error: 0, pending: 0, unknown: 2 }, lineageWindowCount: 3, lineageWindow: '1h',
  recentFailures: [{ ...run, datasetName: dataset.name, completedAt: NOW }],
};
const instance = { id: 'inst', streamId: 'inst', nodeId: node.id, nodeName: '', nodeStatus: 'READY',
  pluginId: 'example.plugin', version: '1.0.0', state: 'RUNNING', slot: 0 };
const line = { instanceId: 'inst', nodeId: node.id, eventId: 'e-1', streamId: 'ring-1', streamEpoch: 1, sequence: 1,
  level: 'INFO', channel: 'stdout', message: 'Synthetic greeting', observedAt: NOW, truncated: false };
const SETTINGS = '/admin/settings';
const DIAGNOSTICS = SETTINGS + '/diagnostics';
const POLICIES = '/api/v1/settings/runtime-policies';
const EXTENSIONS = '/api/v1/extensions';
const DIAG = '/api/v1/diagnostics';
const policy = { environment: 'local-development', sessionHours: 0 };
const event = {
  id: 'evt-1', eventType: 'node.joined', actorType: 'user', actorId: 'local', action: 'join', result: 'REJECTED',
  subjectType: 'node', subjectId: 'node-1', details: {}, occurredAt: '2026-01-01T00:00:00Z',
};
const sample = {
  kernel: { version: '1.0.0', apiMajor: 1, uptimeSeconds: 0, database: 'connected', runtimeProtocol: 'http-json-v1',
    dataDir: 'synthetic', webDist: 'synthetic' },
  counts: { packages: 0, readyInstances: 4, deployments: 1000 },
  nodes: [{ id: 'node-1', name: 'one', status: 'UNKNOWN', lastSeenAt: null }],
  recentEvents: [event], policies: { 'bundle.signature': 1, 'placement.fence': 1, extra: 20 },
  jobs: { backlog: 0, window: '24h', avgRunSeconds24h: null },
  bootstrap: { note: 'bootstrap-note' },
};

const install = LIST + '/install';
const center = '/admin/ops-center';
const me = '/api/v1/auth/me';
const access = '/admin/access';
const jobs = '/admin/jobs';
const jobId = '10000000-0000-4000-8000-000000000001';
const jobPage = jobs + '/' + jobId;
const jobApi = '/api/v1/jobs/' + jobId;
const job = {
  jobId, pipelineId: 'sample-flow', pipelineRevision: 4, status: 'RUNNING', currentFence: 2,
  attempts: 2, maxAttempts: 3, currentLeaseId: 'lease-7', startedAt: NOW, createdAt: NOW, updatedAt: NOW,
};
const account = {
  id: '11111111-1111-4111-8111-111111111111', email: 'admin@example.invalid', displayName: 'Operator',
  role: 'admin', disabled: false, createdAt: NOW,
};
const member = { ...account, id: '22222222-2222-4222-8222-222222222222', role: 'viewer',
  email: 'viewer@example.invalid', displayName: 'Local Viewer' };
const screens = [
  [LIST, 'plugins-summary', 'plugins'], [DETAIL, 'plugin-manifest', 'plugin'],
  [install, 'install-dropzone', 'install'], [GOVERNANCE, 'governance-failures', 'governance'],
  [LOGS, 'logs-gap', 'logs'], [SETTINGS, 'settings-copy', 'settings'],
  [DIAGNOSTICS, 'diagnostics-visual', 'diagnostics'], [center, 'ops-center-health', 'center'],
  [access, 'access-user-toggle', 'access'], [jobs, 'jobs-status-filter', 'jobs'],
  [jobPage, 'job-truncated', 'job'],
] as const;
const control = (page: Page, id: string) => page.getByTestId(id).locator('button');
let out: string;
test.beforeAll(() => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  out = mkdtempSync(join(externalDirectory(root, process.env.OPS_ZEUS_VISUAL_OUT ?? ''), 'management-'));
});

// Only static assets can leave Playwright, all service data is synthetic.
async function fixture(page: Page, origin: string, role = 'admin') {
  expect(origin).toBe('http://127.0.0.1:48162');
  const state = { role, status: 200, write: false, reads: [] as string[], rejected: [] as string[], writes: [] as string[] };
  page.on('pageerror', err => state.rejected.push(err.message.slice(0, 150)));
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const reject = () => {
      state.rejected.push(request.method() + ' ' + path);
      return route.abort();
    };
    if (url.origin !== origin) return reject();
    if (request.method() === 'GET' && path.startsWith('/admin/')) return route.continue();
    const json = (data: unknown, status = 200) => route.fulfill({ json: data, status });
    if (request.method() !== 'GET') {
      if (request.method() !== 'POST' || state.role !== 'admin' || !state.write
          || request.headers()['x-csrf-token'] !== 'local-fixture' || !request.headers()['idempotency-key']) return reject();
      state.writes.push(path);
      if (path === API + '/disable') return route.abort();
      if (path === PLUGINS + '/packages' && request.headers()['content-type'] === 'application/octet-stream') {
        return json({ code: 'BAD_REQUEST', message: 'RAW_RESPONSE' }, 400);
      }
      return reject();
    }
    if (request.isNavigationRequest() && (['/', '/admin', '/unrelated'].includes(path) || screens.some(([dest]) => dest === '/admin' + path))) {
      return route.fetch({ url: origin + '/admin/index.html', maxRedirects: 0 }).then(response => route.fulfill({ response }));
    }
    state.reads.push(path);
    if (path === me) return json({
      user: { id: '11111111-1111-4111-8111-111111111111', displayName: 'Operator', role: state.role },
      access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
      csrfToken: 'local-fixture', applications: { applications: [], denied: [] },
    });
    if (path === '/api/v1/users') return json([account, member]);
    if (path === '/api/v1/publishers') return json([{ publisherId: 'dev.test', fingerprint: 'sha256:' + 'a'.repeat(64),
      trustState: 'TRUSTED', note: null, createdAt: NOW }]);
    if (path === '/api/v1/jobs') return json({ items: [job] });
    if (path === jobApi) return json(job);
    if (path === jobApi + '/diagnostics') return json({
      jobId, truncated: true, leases: [], checkpoints: [],
      events: [{ eventId: 2, eventType: 'JOB_STARTED', occurredAt: NOW, toStatus: 'RUNNING', details: {} }],
      attempts: [{ attemptNumber: 2, nodeId: member.id, status: 'RUNNING', fencingSequence: 2, startedAt: NOW }],
    });
    if (path === NODES) return json([node]);
    if (path === PLUGINS) return json([row]);
    if (path === API) {
      if (state.status !== 200) return json({ code: 'FORBIDDEN', message: 'RAW_RESPONSE' }, state.status);
      return json(state.writes.includes(API + '/disable')
        ? { ...plugin, state: 'DISABLED', activeVersion: null, activeRevision: null } : plugin);
    }
    if (path === '/api/v1/audit') return json({ events: [], scope: { seesAll: false, readableSubjectTypes: [],
      requested: { subjectType: 'plugin', mayRead: false } } });
    if (path === SPACES) return json([workspace, { workspaceId: 'forbidden', member: false, name: 'HIDDEN_SCOPE' }]);
    if (path === CATALOG + '/governance-summary' && url.search === '?workspaceId=w') return json(summary);
    if (path === CATALOG + '/datasets' && url.search === '?workspaceId=w') return json({ items: [dataset] });
    if (path === CATALOG + '/datasets/d/quality-runs' && url.search === '?limit=20') return json({ items: [run] });
    if (path === DETAIL_INSTANCE) return json(instance);
    if (path === LIVE) {
      const event = (id: number) => 'id: event-' + id + '\nevent: log\ndata: ' +
        JSON.stringify({ ...line, eventId: 'e-' + id, sequence: id }) + '\n\n';
      return route.fulfill({ contentType: 'text/event-stream', body: event(1) + event(3) });
    }
    if (path === POLICIES) return json(policy);
    if (path === EXTENSIONS) return json([]);
    if (path === DIAG) return json(sample);
    if (path === '/api/v1/version') return json({ environment: 'PRODUCTION' });
    if (path === '/api/v1/overview') return json({ health: 'DEGRADED', nodesTotal: 1, nodesReady: 1,
      instancesReady: 1, instancesTotal: 2, pluginsInstalled: 1, activeDeployments: 1, attention: [] });
    return reject();
  });
  return state;
}

async function display(page: Page, screen: typeof screens[number], legacy = false) {
  const [dest, marker] = screen;
  const address = legacy ? dest.slice('/admin'.length) + (dest === DETAIL ? '?tab=overview&drop=x' : '?drop=x') : dest;
  await page.goto(address);
  await expect(page.getByTestId(marker), dest).toBeVisible();
  if (dest === jobs) await expect(page.locator('[data-job-row]')).toHaveCount(1);
  if (dest === access) {
    await expect(page.locator('[data-publisher]')).toHaveCount(1);
    await expect(page.locator('[data-user="' + account.id + '"]').getByTestId('access-user-toggle')).toHaveCount(0);
  }
  await expect(page).toHaveURL(dest + (legacy && dest === DETAIL ? '?tab=overview' : ''));
  await page.waitForFunction(() => [...document.querySelectorAll('zw-button')].every(host =>
    !host.getClientRects().length || host.querySelector('button')));
  await page.evaluate(() => document.fonts.ready);
}

for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
  const suffix = '-' + width + '-' + theme + '-' + lang;
  test('platform pages' + suffix, async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    const state = await fixture(page, baseURL!);
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
    await page.addInitScript(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
    for (const screen of screens) {
      await display(page, screen, width === 1024 && lang === 'en');
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('body')).not.toContainText('HIDDEN_SCOPE');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), screen[0]).toBeLessThanOrEqual(1);
      if (screen[2] === 'access' && width > 768) {
        const tables = page.locator('.access-page table.nd-table');
        await expect(tables).toHaveCount(2);
        const aligned = await tables.evaluateAll(items => items.map(table => {
          const headers = Array.from(table.querySelectorAll('thead th'), th => th.getBoundingClientRect().left);
          const rows = [...table.querySelectorAll('tbody tr')];
          return rows.length > 0 && rows.every(row => row.children.length === headers.length
            && [...row.children].every((cell, i) => Math.abs(cell.getBoundingClientRect().left - headers[i]) <= 1));
        }));
        expect(aligned).toEqual([true, true]);
      }
      await page.screenshot({ path: join(out, screen[2] + suffix + '.png'), animations: 'disabled', fullPage: true });
      expect(state.rejected, screen[0]).toEqual([]);
      expect(state.writes).toEqual([]);
    }
    await adminMenu(page);
    await page.getByTestId('nav-opsCenter').click();
    await page.getByTestId('ops-center-diagnostics').click();
    await expect(page.getByTestId('diagnostics-visual')).toBeVisible();
    await control(page, 'diagnostics-toggle').click();
    await expect(page.getByTestId('diagnostics-raw')).toBeVisible();
    await adminMenu(page);
    await page.getByTestId('nav-plugins').click();
    await expect(page.getByTestId('nav-plugins')).toHaveAttribute('aria-current', 'page');
  });
}

test('an interrupted log paint replays from the last committed cursor without loss', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  // Hold one synthetic SSE connection open. A normal fulfilled HTTP fixture
  // immediately reaches EOF and flushes the pending paint before it can race.
  await page.addInitScript(({ live, line }) => {
    const fetch = window.fetch.bind(window);
    const requests: string[] = [];
    const stops: number[] = [];
    const encoder = new TextEncoder();
    let current: ReadableStreamDefaultController<Uint8Array>;
    window.fetch = (input, init) => {
      const address = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (address.origin !== location.origin || address.pathname !== live || (init?.method ?? 'GET') !== 'GET') {
        return fetch(input, init);
      }
      const id = requests.push(address.search);
      const body = new ReadableStream<Uint8Array>({
        start(controller) { current = controller; },
        cancel() { stops.push(id); },
      });
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
    Object.assign(window, { logTest: { requests, stops, send(sequence: number) {
      current.enqueue(encoder.encode('id: log/' + sequence + '\nevent: log\ndata: ' +
        JSON.stringify({ ...line, sequence, eventId: 'e-' + sequence }) + '\n\n'));
    } } });
  }, { live: LIVE, line });
  await page.clock.install();
  await page.goto(LOGS);
  const requests = () => page.evaluate(() => Reflect.get(window, 'logTest').requests);
  const stopped = () => page.evaluate(() => Reflect.get(window, 'logTest').stops);
  const rows = () => page.locator('[data-sequence]').evaluateAll(items => items.map(x => x.getAttribute('data-sequence')));
  const send = (...numbers: number[]) => page.evaluate(list => {
    for (const n of list) Reflect.get(window, 'logTest').send(n);
  }, numbers);
  const hide = (value: boolean) => page.evaluate(hidden => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: hidden ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  await expect.poll(requests).toEqual(['']);
  await send(1);
  await expect.poll(rows).toEqual(['1']);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  await send(2, 4);
  await page.clock.runFor(20);
  expect(await rows()).toEqual(['1']);
  await hide(true);
  await expect.poll(stopped).toEqual([1]);
  await hide(false);
  await expect.poll(requests).toEqual(['', '?cursor=log%2F1']);
  await send(1, 2, 2, 3);
  await page.clock.runFor(45);
  await expect.poll(rows).toEqual(['1', '2', '3']);
  await expect(page.getByTestId('logs-gap')).toHaveCount(0);
  expect(state.rejected).toEqual([]);
  expect(state.writes).toEqual([]);
});

test('viewer sees no privileged reads or write controls through direct addresses', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!, 'viewer');
  await display(page, screens[1]);
  await expect(page.getByTestId('plugin-uninstall')).toHaveCount(0);
  await page.goto(install);
  await expect(page.getByTestId('install-page')).toBeVisible();
  await expect(page.getByTestId('install-file')).toHaveCount(0);
  await page.goto(SETTINGS);
  await expect(page.getByTestId('settings-extensions')).toBeVisible();
  await page.goto(DIAGNOSTICS);
  await expect(page.getByTestId('diagnostics-page')).toBeVisible();
  await page.goto(access);
  await expect(page.locator('[data-publisher]')).toHaveCount(1);
  await expect(page.getByTestId('access-add-user')).toHaveCount(0);
  await page.goto(jobPage);
  await page.getByTestId('job-detail-page').locator('details.advanced > summary').click();
  await expect(page.getByTestId('job-id-full')).toBeVisible();
  await expect(page.getByTestId('job-id-full')).toHaveAttribute('title', jobId);
  await expect(page.getByTestId('job-cancel')).toHaveCount(0);
  expect(state.reads.filter(path => ['/api/v1/users', jobApi + '/result', jobApi + '/diagnostics'].includes(path))).toEqual([]);
  await page.goto(LOGS);
  await expect(page.getByTestId('instance-logs-denied')).toBeVisible();
  expect(state.reads.filter(path => [POLICIES, DIAG, DETAIL_INSTANCE, LIVE].includes(path))).toEqual([]);
  expect(state.writes).toEqual([]);
  expect(state.rejected).toEqual([]);
});

test('rejected package uploads stay at selection without a deployment or a second upload', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await display(page, screens[2]);
  state.write = true;
  await page.getByTestId('install-file').setInputFiles({
    name: 'example.zip', mimeType: 'application/zip', buffer: Buffer.from('synthetic invalid archive'),
  });
  await expect(page.locator('[data-install-error]')).toBeVisible();
  await expect(page.getByTestId('install-dropzone')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('RAW_RESPONSE');
  expect(state.writes).toEqual([PLUGINS + '/packages']);
  expect(state.rejected).toEqual([]);
});

test('tab keys follow the route and a lost disable response is verified without resubmission', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await display(page, screens[1]);
  await page.locator('[data-tab=overview]').press('ArrowRight');
  await expect(page.locator('[data-tab=versions]')).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(DETAIL + '?tab=versions');
  await control(page, 'plugin-disable').click();
  await expect(page.getByTestId('confirm-dialog')).toBeVisible();
  expect(state.writes).toEqual([]);
  state.write = true;
  await control(page, 'plugin-confirm').click();
  await expect(page.getByTestId('plugin-results')).toBeVisible();
  await control(page, 'plugin-close').click();
  await expect(control(page, 'plugin-enable')).toBeVisible();
  expect(state.writes).toEqual([API + '/disable']);
  expect(state.rejected).toEqual([]);
});

for (const width of [390, 1440]) test('management accessibility ' + width, async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  for (const screen of screens) {
    await display(page, screen);
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect.soft(axe.violations.map(v => [v.id, v.nodes.slice(0, 2).map(n => [n.target, n.failureSummary])]), screen[0]).toEqual([]);
  }
  expect(state.rejected).toEqual([]);
});

test('root and index reach overview while an unrelated bookmark stays outside the shell', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  for (const url of ['/', '/admin', '/admin/overview']) {
    await page.goto(url);
    await expect(page).toHaveURL('/admin/overview');
    await expect(page.getByTestId('overview-observed')).toBeVisible();
  }
  const count = state.reads.length;
  await page.goto('/unrelated');
  await expect(page.getByTestId('not-found')).toBeVisible();
  expect(state.reads.slice(count).every(path => path === me)).toBe(true);
  expect(state.rejected).toEqual([]);
});

for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
  const suffix = '-' + width + '-' + theme + '-' + lang;
  test('header navigation' + suffix, async ({ page, baseURL }) => {
    const state = await fixture(page, baseURL!, 'viewer');
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
    await page.addInitScript(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
    await display(page, screens[1]);
    const crumbs = page.locator('.admin-breadcrumb');
    await expect(crumbs.locator('span[aria-current="page"]')).toBeVisible();
    if (width === 390) await expect(crumbs.locator('.breadcrumb-item:visible')).toHaveCount(1);
    else {
      await crumbs.locator('a[href="' + LIST + '"]').click();
      await expect(page.getByTestId('plugins-summary')).toBeVisible();
      await expect(page).toHaveURL(LIST);
    }
    const toggle = page.getByTestId('admin-navigation-toggle');
    if (width === 390) {
      await expect(toggle).toBeVisible();
      await expect(page.getByTestId('nav-plugins')).toBeHidden();
      await toggle.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByTestId('nav-plugins')).toBeVisible();
      await expect(page.getByTestId('language-switcher')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: join(out, 'menu' + suffix + '.png'), animations: 'disabled' });
      await page.getByTestId('nav-plugins').press('Escape');
      await expect(toggle).toBeFocused();
      await expect(page.getByTestId('nav-plugins')).toBeHidden();
    } else await expect(toggle).toBeHidden();
    const trigger = page.getByTestId('command-trigger');
    const dialog = page.getByRole('dialog');
    const input = page.getByTestId('command-input');
    await trigger.focus();
    await page.keyboard.press('Control+k');
    await expect(input).toBeFocused();
    await expect(dialog).toHaveAccessibleName(/.+/);
    await expect(page.getByTestId('command-option')).toHaveCount(10);
    await expect(input).toHaveAttribute('aria-activedescendant', 'command-option-overview');
    await page.keyboard.press('ArrowDown');
    await expect(input).toHaveAttribute('aria-activedescendant', 'command-option-plugins');
    await expect(dialog.locator('[aria-selected="true"]')).toHaveAttribute('data-path', LIST);
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(-1);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
    if (width === 390) expect(box.width).toBeGreaterThanOrEqual(374);
    if (width === 1440) expect(Math.abs(box.y - 180)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: join(out, 'command' + suffix + '.png'), animations: 'disabled' });
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(input).toBeFocused();
    await input.fill('/app/home');
    await expect(page.getByTestId('command-option')).toHaveCount(0);
    await input.press('Enter');
    await expect(dialog.getByRole('status')).toBeVisible();
    await input.fill(jobs);
    await expect(page.getByTestId('command-option')).toHaveCount(1);
    await input.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(jobs);
    await expect(page.getByTestId('jobs-status-filter')).toBeVisible();
    expect(state.rejected).toEqual([]);
    expect(state.writes).toEqual([]);
  });
}
