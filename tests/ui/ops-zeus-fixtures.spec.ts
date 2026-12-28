import { lifetime } from './support/zeus-lifetime';
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Z16 fixture browser tier for the Zeus application (B).
 *
 * A real Chromium loads the built candidate from Vite preview at `/app`. The
 * session and observability endpoints are deterministic route fixtures so the
 * states the live tier cannot arrange (races, revocations, 503s, hidden tabs,
 * 500-row history) are repeatable. Every call made by the page is recorded.
 * Live login and real-backend evidence stay in ops-zeus-session.spec.ts and are
 * never claimed from this file.
 */

const OUT = process.env.OPS_ZEUS_VISUAL_OUT as string;
const GiB = 1024 ** 3;
const THEMES = ['light', 'dark'] as const;
const LOCALES = ['en', 'zh-CN'] as const;
const VIEWPORTS = [
  { w: 1440, h: 900 },
  { w: 1024, h: 768 },
  { w: 390, h: 844 },
] as const;

const ago = (seconds: number): string => new Date(Date.now() - seconds * 1000).toISOString();

const SESSION_USER = {
  id: 'user-1',
  email: 'admin@opsweave.local',
  displayName: 'Platform Admin',
  role: 'admin',
};
const SESSION_ACCESS = {
  allowedSurfaces: ['workspace'],
  capabilities: ['workspace:access'],
};
const OPS_GRANT = {
  applications: [
    {
      applicationId: 'opsweave.ops',
      displayName: 'OpsWeave Operations',
      surfacePrefix: '/app',
      permissions: ['observability.read'],
    },
  ],
  denied: [],
};
const DENIED_GRANT = { applications: [], denied: ['opsweave.ops'] };

function sessionBody(authorized: boolean) {
  return {
    user: SESSION_USER,
    csrfToken: 'csrf-fixture',
    access: SESSION_ACCESS,
    applications: authorized ? OPS_GRANT : DENIED_GRANT,
  };
}

const staleAfterSeconds = 90;
const staleSampleAge = staleAfterSeconds + 30;

interface NodeSpec {
  id: string;
  name: string;
  status: string;
  stale: boolean;
  sample: { cpu: number; memory: number; filesystem: number } | null;
  ready: number;
  total: number;
}

const NODES: NodeSpec[] = [
  { id: 'node-a', name: 'ow-node-a', status: 'READY', stale: false, sample: { cpu: 0.41, memory: 4.1, filesystem: 30 }, ready: 3, total: 3 },
  { id: 'node-b', name: 'ow-node-b', status: 'READY', stale: false, sample: { cpu: 0.72, memory: 5.2, filesystem: 61 }, ready: 2, total: 4 },
  { id: 'node-c', name: 'ow-node-c', status: 'DEGRADED', stale: false, sample: { cpu: 0.88, memory: 6.7, filesystem: 82 }, ready: 1, total: 2 },
  { id: 'node-d', name: 'ow-node-d', status: 'READY', stale: true, sample: { cpu: 0.17, memory: 2.1, filesystem: 44 }, ready: 2, total: 3 },
  { id: 'node-e', name: 'ow-node-e', status: 'READY', stale: false, sample: null, ready: 0, total: 2 },
  { id: 'node-f', name: 'ow-node-f', status: 'UNREACHABLE', stale: true, sample: { cpu: 0.33, memory: 2.9, filesystem: 40 }, ready: 0, total: 2 },
  { id: 'node-g', name: 'ow-node-g', status: 'REVOKED', stale: true, sample: null, ready: 0, total: 0 },
  { id: 'node-h', name: 'ow-node-h', status: 'UNKNOWN', stale: true, sample: null, ready: 0, total: 1 },
];

function fleetNode(spec: NodeSpec) {
  return {
    id: spec.id,
    name: spec.name,
    status: spec.status,
    lastSeenAt: spec.stale ? ago(staleSampleAge) : ago(3),
    stale: spec.stale,
    instancesReady: spec.ready,
    instancesTotal: spec.total,
    resourceSnapshot: spec.sample
      ? {
        sampledAt: spec.stale ? ago(staleSampleAge) : ago(5),
        cpuUtilization: spec.sample.cpu,
        memoryUsedBytes: Math.round(spec.sample.memory * GiB),
        memoryTotalBytes: 8 * GiB,
        filesystemUsedBytes: Math.round(spec.sample.filesystem * GiB),
        filesystemTotalBytes: 100 * GiB,
      }
      : null,
    os: 'linux',
    arch: 'amd64',
  };
}

function fleetFixture(nodes: NodeSpec[]) {
  return {
    nodes: nodes.map(fleetNode),
    staleAfterSeconds,
    covers: ['node liveness and staleness', 'recent resource samples'],
    doesNotCover: ['distributed traces', 'log search'],
  };
}

interface HistoryOptions {
  count?: number;
  gap?: boolean;
  missing?: boolean;
  generationChange?: boolean;
}

function historyFixture(url: URL, options: HistoryOptions = {}) {
  const to = Date.parse(url.searchParams.get('to') ?? new Date().toISOString());
  const from = Date.parse(url.searchParams.get('from') ?? new Date(to - 3_600_000).toISOString());
  const resolution = url.searchParams.get('resolution') ?? 'raw';
  const span = Math.max(1, to - from);
  const count = options.count ?? (resolution === 'hour' ? 48 : span >= 21_600_000 ? 120 : 96);
  const gap = options.gap ?? true;
  const missing = options.missing ?? true;
  const generationChange = options.generationChange ?? true;
  const samples: Array<Record<string, unknown>> = [];
  const half = Math.ceil(count / 2);
  const rest = count - half;

  for (let index = 0; index < count; index += 1) {
    // With a gap the two halves occupy [0.6, 1] and [0, 0.4] of the window:
    // the sample count stays exact (500 still means truncated) while a real
    // silence remains between them.
    const fraction = gap
      ? index < half
        ? (half === 1 ? 1 : 1 - (index / (half - 1)) * 0.4)
        : (rest <= 1 ? 0 : (1 - (index - half) / (rest - 1)) * 0.4)
      : count === 1 ? 0 : (count - 1 - index) / (count - 1);
    const at = new Date(to - fraction * span).toISOString();
    const generation = generationChange && fraction > 0.5 ? 8 : 7;
    const cpuUtilization = missing && index === 2 ? null : 0.2 + 0.55 * fraction;
    samples.push({
      sampleId: index + 1,
      generation,
      observedAt: at,
      sampledAt: at,
      cpuUtilization,
      memoryUsedBytes: Math.round((2 + 4 * fraction) * GiB),
      memoryTotalBytes: 8 * GiB,
      filesystemUsedBytes: Math.round((20 + 40 * fraction) * GiB),
      filesystemTotalBytes: 100 * GiB,
      cpuCores: 4,
    });
  }
  return samples;
}

function instancesFixture(nodeId: string) {
  return [
    {
      id: 'inst-ready',
      deploymentId: 'dep-1',
      nodeId,
      nodeName: 'ow-node-a',
      slot: 1,
      generation: 4,
      desiredAction: 'RUN',
      state: 'READY',
      observedAt: ago(5),
      restartCount: 0,
    },
    {
      id: 'inst-unhealthy',
      deploymentId: 'dep-1',
      nodeId,
      nodeName: 'ow-node-a',
      slot: 2,
      generation: 4,
      desiredAction: 'RUN',
      state: 'UNHEALTHY',
      observedAt: null,
      restartCount: 3,
    },
    {
      id: 'inst-stopped',
      deploymentId: 'dep-1',
      nodeId,
      nodeName: 'ow-node-a',
      slot: 3,
      generation: 4,
      desiredAction: 'STOP',
      state: 'STOPPED',
      observedAt: ago(120),
      restartCount: 9,
    },
  ];
}

function auditFixture(nodeId: string) {
  return [
    {
      id: 'event-1',
      eventType: 'node.observed',
      actorType: 'system',
      actorId: 'node-agent',
      subjectType: 'node',
      subjectId: nodeId,
      action: 'observe',
      result: 'CONFIRMED',
      details: {},
      occurredAt: ago(30),
    },
  ];
}

interface ApiCall {
  method: string;
  path: string;
  search: string;
}

interface Control {
  authorized: boolean;
  fleetStatus?: number;
  fleetAbort?: boolean;
  historyTruncated?: boolean;
  nodes?: NodeSpec[];
  calls: ApiCall[];
  /** Per-test injection; return true when the route was handled. */
  handler?: (route: Route, url: URL, callIndex: number) => Promise<boolean> | boolean;
}

function makeControl(): Control {
  return { authorized: true, calls: [] };
}

async function installRoutes(page: Page, control: Control): Promise<void> {
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const callIndex = control.calls.length;
    control.calls.push({
      method: request.method(),
      path: pathname,
      search: url.search,
    });

    if (control.handler && await control.handler(route, url, callIndex)) return;

    const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers,
        body: JSON.stringify(body),
      });

    if (pathname === '/api/v1/auth/me') return json(200, sessionBody(control.authorized));
    if (pathname === '/api/v1/auth/login') return json(200, sessionBody(control.authorized));
    if (pathname === '/api/v1/auth/logout') return route.fulfill({ status: 204, body: '' });

    if (pathname === '/api/v1/apps/opsweave.ops/observability/fleet') {
      if (control.fleetAbort) return route.abort('failed');
      if (control.fleetStatus) {
        return json(
          control.fleetStatus,
          {
            code: control.fleetStatus === 403 ? 'FORBIDDEN' : 'HTTP_ERROR',
            message: 'fixture failure',
          },
          control.fleetStatus === 429 ? { 'retry-after': '1' } : {},
        );
      }
      return json(200, fleetFixture(control.nodes ?? NODES));
    }

    const historyMatch = pathname.match(
      /^\/api\/v1\/apps\/opsweave\.ops\/observability\/nodes\/([^/]+)\/history$/,
    );
    if (historyMatch) {
      const nodeId = decodeURIComponent(historyMatch[1]);
      if (!NODES.some((node) => node.id === nodeId)) return json(404, { code: 'NOT_FOUND' });
      return json(200, historyFixture(url, { count: control.historyTruncated ? 500 : undefined }));
    }

    const instancesMatch = pathname.match(
      /^\/api\/v1\/apps\/opsweave\.ops\/observability\/nodes\/([^/]+)\/instances$/,
    );
    if (instancesMatch) {
      const nodeId = decodeURIComponent(instancesMatch[1]);
      if (!NODES.some((node) => node.id === nodeId)) return json(404, { code: 'NOT_FOUND' });
      return json(200, instancesFixture(nodeId));
    }

    const detailMatch = pathname.match(
      /^\/api\/v1\/apps\/opsweave\.ops\/observability\/nodes\/([^/]+)$/,
    );
    if (detailMatch) {
      const nodeId = decodeURIComponent(detailMatch[1]);
      const node = NODES.find((entry) => entry.id === nodeId);
      if (!node) return json(404, { code: 'NOT_FOUND' });
      return json(200, fleetNode(node));
    }

    if (pathname === '/api/v1/audit') {
      return json(200, auditFixture(url.searchParams.get('subjectId') ?? 'node-a'));
    }

    return json(404, { code: 'NOT_FOUND' });
  });
}

const countPath = (control: Control, fragment: string): number =>
  control.calls.filter((call) => call.path.includes(fragment)).length;

async function openFleet(page: Page): Promise<void> {
  await page.goto('/app/observability');
  await expect(page.getByTestId('observability-page')).toBeVisible();
  await expect(page.locator('[data-testid^="fleet-row-"]').first()).toBeVisible();
}

async function openNode(page: Page, nodeId: string): Promise<void> {
  await page.goto(`/app/observability/nodes/${nodeId}`);
  await expect(page.getByTestId('observability-entity')).toBeVisible();
  await expect(page.locator('[data-testid="series-cpu"][data-series-state="plotted"]')).toBeVisible();
}

const VISIBILITY_INIT = `(() => {
  let hidden = false;
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  window.__setTestHidden = (next) => {
    hidden = next;
    document.dispatchEvent(new Event('visibilitychange'));
  };
})();`;

test.describe('Zeus application visual matrix (fixture)', () => {
  for (const theme of THEMES) {
    for (const locale of LOCALES) {
      test(`${theme} ${locale}: 3 widths x fleet/node`, async ({ browser }) => {
        const shots = path.join(OUT, 'shots');
        fs.mkdirSync(shots, { recursive: true });
        const rows: Array<Record<string, unknown>> = [];

        for (const viewport of VIEWPORTS) {
          const context = await browser.newContext({
            viewport: { width: viewport.w, height: viewport.h },
            deviceScaleFactor: 1,
          });
          await context.addInitScript(([t, l]) => {
            localStorage.setItem('opsweave-theme', t as string);
            localStorage.setItem('opsweave-locale', l as string);
          }, [theme, locale]);
          const page = await context.newPage();
          await installRoutes(page, makeControl());

          const targets: Array<[string, string]> = [
            ['fleet', '/app/observability'],
            ['node', '/app/observability/nodes/node-a'],
          ];
          for (const [key, route] of targets) {
            await page.goto(route);
            await expect(
              page.getByTestId(key === 'fleet' ? 'observability-page' : 'observability-entity'),
            ).toBeVisible();
            if (key === 'fleet') {
              await expect(page.locator('[data-testid^="fleet-row-"]').first()).toBeVisible();
            } else {
              await expect(
                page.locator('[data-testid="series-cpu"][data-series-state="plotted"]'),
              ).toBeVisible();
            }
            await page.waitForTimeout(300);

            const refresh = page.getByTestId(key === 'fleet' ? 'observability-refresh' : 'node-refresh');
            await expect(refresh.locator('button')).toBeVisible();
            const control = await refresh.locator('button').evaluate(button => ({
              radius: parseFloat(getComputedStyle(button).borderRadius),
              height: button.getBoundingClientRect().height,
            }));
            expect(control.radius).toBeGreaterThan(0);
            expect(control.height).toBeGreaterThanOrEqual(viewport.w === 390 ? 44 : 32);
            if (key === 'node') {
              const windows = page.locator('.ow-window-switch button');
              await expect(windows).toHaveCount(3);
              await expect(windows.first()).toHaveAttribute('aria-pressed', 'true');
              expect(await windows.evaluateAll(items => items.every(item => {
                const range = document.createRange();
                range.selectNodeContents(item);
                return range.getClientRects().length === 1 && item.scrollWidth <= item.clientWidth + 1;
              }))).toBe(true);
              await expect(page.locator('.ow-series-axis')).toHaveCount(3);
              await expect(page.locator('.ow-series-time time[datetime]')).toHaveCount(6);
            }
            const geometry = await page.evaluate(() => ({
              innerWidth: window.innerWidth,
              scrollWidth: document.documentElement.scrollWidth,
            }));
            expect(
              geometry.scrollWidth,
              `${key} @${viewport.w} ${theme} ${locale}`,
            ).toBeLessThanOrEqual(viewport.w + 1);

            const file = `${key}-r${viewport.w}-${theme}-${locale}.png`;
            await page.screenshot({ path: path.join(shots, file), fullPage: true });
            rows.push({
              page: key,
              width: viewport.w,
              overflow: geometry.scrollWidth - geometry.innerWidth,
              screenshot: file,
            });
          }
          await context.close();
        }

        fs.mkdirSync(path.join(OUT, 'metrics'), { recursive: true });
        fs.writeFileSync(
          path.join(OUT, 'metrics', `visual-${theme}-${locale}.json`),
          `${JSON.stringify({ theme, locale, rows }, null, 2)}\n`,
        );
        expect(rows).toHaveLength(VIEWPORTS.length * 2);
      });
    }
  }
});

test.describe('Zeus application fixtures: races, permissions and failures', () => {
  test('triage distinguishes equal names and slots and gates platform links on declared grants', async ({ page }) => {
    const control = makeControl();
    control.nodes = [NODES[0], { ...NODES[1], name: NODES[0].name }];
    let platform = true;
    control.handler = async (route, url) => {
      if (platform && url.pathname === '/api/v1/auth/me') {
        await route.fulfill({ json: { ...sessionBody(true), access: {
          allowedSurfaces: ['workspace', 'admin'], capabilities: ['workspace:access', 'platform:access'],
        } } });
        return true;
      }
      if (url.pathname.endsWith('/observability/nodes/node-a/instances')) {
        const [one, two] = instancesFixture('node-a');
        await route.fulfill({ json: [one, { ...two, slot: one.slot }] });
        return true;
      }
      return false;
    };
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (id: string) => { document.documentElement.dataset.copied = id; } },
      });
    });
    await installRoutes(page, control);
    await openFleet(page);
    const first = page.getByTestId('node-link-node-a');
    const second = page.getByTestId('node-link-node-b');
    await expect(first).toBeVisible();
    await expect(second).toBeVisible();
    expect(await first.innerText()).not.toBe(await second.innerText());
    await expect(page.getByTestId('fleet-admin-nodes')).toHaveAttribute('href', '/admin/nodes');
    await page.getByTestId('fleet-copy-node-b').press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-copied', 'node-b');
    await first.click();
    await page.getByTestId('node-copy-id').click();
    await expect(page.locator('html')).toHaveAttribute('data-copied', 'node-a');
    const ready = page.getByTestId('node-instance-id-inst-ready');
    const unhealthy = page.getByTestId('node-instance-id-inst-unhealthy');
    await expect(ready).toBeVisible();
    await expect(unhealthy).toBeVisible();
    expect(await ready.innerText()).not.toBe(await unhealthy.innerText());
    await page.getByTestId('node-instance-copy-inst-unhealthy').click();
    await expect(page.locator('html')).toHaveAttribute('data-copied', 'inst-unhealthy');
    await expect(page.getByTestId('node-logs-inst-ready')).toHaveAttribute('href', '/admin/instances/inst-ready/logs');
    platform = false;
    await page.reload();
    await expect(ready).toBeVisible();
    await expect(page.locator('a[href^="/admin/instances/"]')).toHaveCount(0);
    await openFleet(page);
    await expect(page.getByTestId('fleet-admin-nodes')).toHaveCount(0);
  });

  test('T02 an old history window response cannot replace the window now selected', async ({ page }) => {
    const control = makeControl();
    let releaseOld!: () => void;
    let held = 0;
    control.handler = async (route, url) => {
      const span = Date.parse(url.searchParams.get('to') ?? '') - Date.parse(url.searchParams.get('from') ?? '');
      if (url.pathname.endsWith('/history') && span === 3_600_000 && held === 0) {
        held += 1;
        await new Promise<void>((resolve) => { releaseOld = resolve; });
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(historyFixture(url, { count: 4, gap: false, missing: false })),
          });
        } catch {
          // The browser aborted the stale fetch when the window switched; that is the expected path.
        }
        return true;
      }
      return false;
    };
    await installRoutes(page, control);
    await page.goto('/app/observability/nodes/node-a');
    await expect(page.getByTestId('observability-entity')).toBeVisible();
    await expect.poll(() => held).toBe(1);

    await page.getByTestId('window-6').click();
    await expect(page.getByTestId('observability-entity-freshness')).toHaveAttribute('data-window', '6');
    await expect(page.locator('[data-testid="series-cpu"][data-series-state="plotted"]')).toBeVisible();
    const points = await page.getByTestId('series-cpu').getAttribute('data-points');

    releaseOld();
    await page.waitForTimeout(400);
    await expect(page.getByTestId('observability-entity-freshness')).toHaveAttribute('data-window', '6');
    expect(await page.getByTestId('series-cpu').getAttribute('data-points')).toBe(points);
  });

  test('T02 a late node A history cannot replace node B after navigation', async ({ page }) => {
    const control = makeControl();
    let releaseOld!: () => void;
    let held = 0;
    control.handler = async (route, url) => {
      if (url.pathname.endsWith('/nodes/node-a/history') && held === 0) {
        held += 1;
        await new Promise<void>((resolve) => { releaseOld = resolve; });
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(historyFixture(url, { count: 4, gap: false, missing: false })),
          });
        } catch {
          // Expected when navigating away aborts the old fetch.
        }
        return true;
      }
      return false;
    };
    await installRoutes(page, control);
    await page.goto('/app/observability/nodes/node-a');
    await expect(page.getByTestId('observability-entity')).toBeVisible();
    await expect.poll(() => held).toBe(1);

    await page.getByTestId('back-to-observability').click();
    await expect(page.locator('[data-testid^="fleet-row-"]').first()).toBeVisible();
    await page.getByTestId('node-link-node-b').click();
    await expect(page.getByTestId('observability-entity')).toContainText('ow-node-b');
    await expect(page.locator('[data-testid="series-cpu"][data-series-state="plotted"]')).toBeVisible();
    const points = await page.getByTestId('series-cpu').getAttribute('data-points');

    releaseOld();
    await page.waitForTimeout(400);
    await expect(page.getByTestId('observability-entity')).toContainText('ow-node-b');
    expect(await page.getByTestId('series-cpu').getAttribute('data-points')).toBe(points);
  });

  test('T03 revoking the Ops grant removes the surface; restoring it reads again', async ({ page }) => {
    const control = makeControl();
    await installRoutes(page, control);
    await openFleet(page);

    control.authorized = false;
    control.fleetStatus = 403;
    await page.getByTestId('observability-refresh').click();
    await expect(page.getByTestId('access-denied-page')).toBeVisible();
    await expect(page.locator('[data-testid^="fleet-row-"]')).toHaveCount(0);

    control.authorized = true;
    control.fleetStatus = undefined;
    const readsBefore = countPath(control, '/observability/fleet');
    await page.getByTestId('gate-reverify').click();
    await expect(page.getByTestId('observability-page')).toBeVisible();
    await expect(page.locator('[data-testid^="fleet-row-"]').first()).toBeVisible();
    expect(countPath(control, '/observability/fleet')).toBeGreaterThan(readsBefore);
  });

  test('T04 a failed refresh keeps rows; hidden tabs stop polling and reverify on return', async ({ page }) => {
    await page.addInitScript(VISIBILITY_INIT);
    const control = makeControl();
    await installRoutes(page, control);
    await openFleet(page);

    control.fleetStatus = 503;
    await page.getByTestId('observability-refresh').click();
    await expect(page.getByTestId('observability-refresh-error')).toBeVisible();
    await expect(page.locator('[data-testid^="fleet-row-"]').first()).toBeVisible();
    control.fleetStatus = undefined;
    await page.getByTestId('observability-stale-retry').click();
    await expect(page.getByTestId('observability-refresh-error')).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as { __setTestHidden: (next: boolean) => void }).__setTestHidden(true);
    });
    const fleetWhileHidden = countPath(control, '/observability/fleet');
    await page.waitForTimeout(5_500);
    expect(countPath(control, '/observability/fleet')).toBe(fleetWhileHidden);

    const meWhileHidden = countPath(control, '/api/v1/auth/me');
    await page.evaluate(() => {
      (window as unknown as { __setTestHidden: (next: boolean) => void }).__setTestHidden(false);
    });
    await expect.poll(() => countPath(control, '/observability/fleet'), { timeout: 8_000 })
      .toBeGreaterThan(fleetWhileHidden);
    expect(countPath(control, '/api/v1/auth/me')).toBeGreaterThan(meWhileHidden);
  });

  test('T05 gaps, missing samples, truncation, expected-running instances and unreachable nodes stay distinct', async ({ page }) => {
    const control = makeControl();
    control.historyTruncated = true;
    await installRoutes(page, control);
    await openNode(page, 'node-a');

    await expect(page.getByTestId('history-truncated')).toBeVisible();
    expect(Number(await page.getByTestId('series-cpu').getAttribute('data-gaps'))).toBeGreaterThan(0);
    expect(Number(await page.getByTestId('series-cpu').getAttribute('data-missing'))).toBeGreaterThan(0);
    await expect(page.getByTestId('reading-instances')).toContainText('1/2');
    await expect(page.getByTestId('instance-inst-stopped')).toHaveCount(0);

    await page.goto('/app/observability/nodes/node-f');
    await expect(page.getByTestId('node-state')).toHaveAttribute('data-entity-state', 'unreachable');
    await expect(page.getByTestId('reading-cpu')).toHaveAttribute('data-reading', 'unknown');
    await expect(page.getByTestId('reading-cpu')).toContainText('UNKNOWN');
  });
});

test('state snapshots: loading, empty, filtered, stale, forbidden, unreachable and section errors', async ({ browser }) => {
  const dir = path.join(OUT, 'states');
  fs.mkdirSync(dir, { recursive: true });

  async function snap(
    name: string,
    viewport: { width: number; height: number },
    theme: 'light' | 'dark',
    locale: 'en' | 'zh-CN',
    scenario: (page: Page, control: Control) => Promise<void>,
  ) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    await context.addInitScript(([t, l]) => {
      localStorage.setItem('opsweave-theme', t as string);
      localStorage.setItem('opsweave-locale', l as string);
    }, [theme, locale]);
    const page = await context.newPage();
    const control = makeControl();
    await installRoutes(page, control);
    await scenario(page, control);
    const geometry = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(geometry.scrollWidth, `${name} horizontal overflow`).toBeLessThanOrEqual(geometry.innerWidth + 1);
    await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
    await context.close();
  }

  const desktop = { width: 1440, height: 900 };
  const phone = { width: 390, height: 844 };

  await snap('loading-1440-light-en', desktop, 'light', 'en', async (page, control) => {
    control.handler = async (route, url) => {
      if (url.pathname.endsWith('/observability/fleet')) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        try {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(fleetFixture(NODES)),
          });
        } catch {
          // The context may close after the screenshot while the held fixture resolves.
        }
        return true;
      }
      return false;
    };
    await page.goto('/app/observability');
    await expect(page.getByTestId('observability-loading')).toBeVisible();
  });

  await snap('empty-fleet-1440-light-en', desktop, 'light', 'en', async (page, control) => {
    control.nodes = [];
    await page.goto('/app/observability');
    await expect(page.getByTestId('observability-empty-fleet')).toBeVisible();
  });

  await snap('filtered-empty-390-dark-zh-CN', phone, 'dark', 'zh-CN', async (page) => {
    await openFleet(page);
    await page.getByTestId('observability-search').fill('no-such-node');
    await expect(page.getByTestId('observability-empty-filtered')).toBeVisible();
  });

  await snap('stale-390-dark-zh-CN', phone, 'dark', 'zh-CN', async (page, control) => {
    await openFleet(page);
    control.fleetStatus = 503;
    await page.getByTestId('observability-refresh').click();
    await expect(page.getByTestId('observability-refresh-error')).toBeVisible();
    await expect(page.locator('[data-testid^="fleet-row-"]').first()).toBeVisible();
  });

  await snap('forbidden-390-dark-zh-CN', phone, 'dark', 'zh-CN', async (page, control) => {
    control.authorized = false;
    await page.goto('/app/observability');
    await expect(page.getByTestId('access-denied-page')).toBeVisible();
    const heading = page.locator('[data-testid="access-denied-page"] h1');
    await expect(heading).toBeVisible();
    expect((await heading.boundingBox())?.width ?? 0).toBeGreaterThan(200);
  });

  await snap('unreachable-node-390-dark-zh-CN', phone, 'dark', 'zh-CN', async (page) => {
    await page.goto('/app/observability/nodes/node-f');
    await expect(page.getByTestId('node-state')).toHaveAttribute('data-entity-state', 'unreachable');
    await expect(page.getByTestId('reading-cpu')).toHaveAttribute('data-reading', 'unknown');
  });

  await snap('history-denied-1440-light-en', desktop, 'light', 'en', async (page, control) => {
    control.handler = async (route, url) => {
      if (url.pathname.endsWith('/nodes/node-a/history')) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'FORBIDDEN', message: 'fixture' }),
        });
        return true;
      }
      return false;
    };
    await page.goto('/app/observability/nodes/node-a');
    await expect(page.getByTestId('observability-entity')).toBeVisible();
    await expect(page.getByTestId('history-failed')).toBeVisible();
    await expect(page.getByTestId('history-loading')).toHaveCount(0);
  });

  await snap('instances-denied-1440-light-en', desktop, 'light', 'en', async (page, control) => {
    control.handler = async (route, url) => {
      if (url.pathname.endsWith('/nodes/node-a/instances')) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'FORBIDDEN', message: 'fixture' }),
        });
        return true;
      }
      return false;
    };
    await page.goto('/app/observability/nodes/node-a');
    await expect(page.getByTestId('observability-instances-unavailable')).toBeVisible();
    await expect(page.getByTestId('observability-instances-loading')).toHaveCount(0);
  });
});

test('an unknown workspace route can return to observations without making a write', async ({ page }) => {
  const control = makeControl();
  await installRoutes(page, control);
  await page.goto('/app/unknown-bookmark');
  await expect(page.getByTestId('not-found-page')).toBeVisible();
  await page.getByTestId('not-found-page').getByRole('link').click();
  await expect(page).toHaveURL('/app/observability');
  expect(control.calls.every(row => row.method === 'GET')).toBe(true);
});

test('a misplaced Ops document shows the outer fallback without claiming a foreign path', async ({ page, baseURL }) => {
  const control = makeControl();
  await installRoutes(page, control);
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  await page.route(origin + '/misplaced-ops-document', async route => {
    const response = await route.fetch({ url: origin + '/app/index.html', maxRedirects: 0 });
    await route.fulfill({ response });
  });
  await page.goto('/misplaced-ops-document');
  await expect(page.getByTestId('outer-not-found')).toBeVisible();
  await expect(page.getByTestId('zeus-shell')).toHaveCount(0);
  expect(control.calls.map(call => call.path)).toEqual(['/api/v1/auth/me']);
  await page.getByTestId('outer-not-found').getByRole('link').click();
  await expect(page).toHaveURL('/app/observability');
  await expect(page.getByTestId('zeus-shell')).toBeVisible();
});

test('workspace resource lifetime across node and extension transitions', async ({ page, baseURL }) => {
  const extended = process.env.OPS_ZEUS_LIFETIME === 'extended';
  const full = extended || process.env.OPS_ZEUS_LIFETIME === 'full';
  const diagnostic = process.env.OPS_ZEUS_LIFETIME?.startsWith('diagnostic-');
  test.setTimeout(extended ? 7_500_000 : full || diagnostic ? 2_040_000 : 120_000);
  const control = makeControl();
  control.handler = async (route, url) => {
    if (url.origin === baseURL && route.request().method() === 'GET'
      && (url.pathname.startsWith('/api/v1/apps/opsweave.ops/observability/') || url.pathname === '/api/v1/audit')) return false;
    await route.fallback();
    return true;
  };
  await installRoutes(page, control);
  await lifetime(page, baseURL, OUT, full);
});
