import { expect, test, type Browser, type BrowserContext, type Page, type Response } from '@playwright/test';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveTargets } from './support/zeus-targets.mjs';

// V8 on the two private Kernels. Navigation → actionable overview, plus encoded JS
// transfer bytes (CDP, including HTTP overhead). Report gzip body bytes separately.
// Both p95s must be <= 1.10x the previous Zeus build. The fixture has one node that never reported.
const LOCAL = process.env.OPSWEAVE_ZEUS_LOCAL_BENCH === '1' && !!process.env.OPSWEAVE_ZEUS_CONSOLE_FILES;
const INITIAL = LOCAL && process.env.OPSWEAVE_ZEUS_INITIAL_BENCH === '1';
test.skip(!LOCAL, 'requires zeus-local.py --console-benchmark');
test.use({ launchOptions: { args: ['--disable-background-networking', '--disable-quic',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] } });

const MAX_P95_RATIO = 1.10;
const CONFIG = { rounds: 20, warmups: 3, compression: 'gzip', viewport: [1440, 900],
  ...(!INITIAL && { maxP95Ratio: MAX_P95_RATIO }) };
const PATH = '/admin/overview';
const OVERVIEW = '/api/v1/overview';
const DIAGNOSTICS = '/api/v1/diagnostics';
const ME = '/api/v1/auth/me';
const TARGET = '/nodes/00000000-0000-4000-8000-0000000000b1';
const READS = new Set([PATH, OVERVIEW, DIAGNOSTICS, ME, '/api/v1/extensions', '/api/v1/applications',
  '/api/v1/version', '/favicon.ico', '/favicon.svg']);
type Side = 'a' | 'b';
type Files = Record<string, string>;
declare global {
  interface Window { __owOverviewReadyMs?: number }
}

async function observe(page: Page) {
  await page.addInitScript(target => {
    const observer = new MutationObserver(() => {
      const at = performance.now();
      const body = document.querySelector('#main-content');
      if (!body || document.visibilityState !== 'visible') return;
      const action = body.querySelector<HTMLAnchorElement>('a[data-testid="overview-fix-first"]');
      const source = body.querySelector('[data-source="overview"][data-source-state="answered"]');
      if (!source || !Number.isFinite(Date.parse(source.getAttribute('data-observed-at') ?? ''))
        || !body.querySelector('[data-kernel-health="ATTENTION"][data-health="ATTENTION"]')
        || !body.querySelector('.attention-item[data-severity="warning"]')
        || !action || action.origin !== location.origin || ![target, '/admin' + target].includes(action.pathname)
        || !action.getClientRects().length || !source.getClientRects().length) return;
      window.__owOverviewReadyMs = at;
      observer.disconnect();
    });
    observer.observe(document, { childList: true, attributes: true, subtree: true });
  }, TARGET);
}

async function verifyOverview(page: Page, replies: Response[], user: string) {
  const reads = (path: string) => replies.filter(response => new URL(response.url()).pathname === path);
  const auth = reads(ME);
  expect(auth.length).toBeGreaterThan(0);
  for (const reply of auth) {
    const me = await reply.json();
    expect(me?.user?.id === user && me.user.role === 'admin' && me.session?.viaCookie === true
      && Array.isArray(me.access?.allowedSurfaces) && me.access.allowedSurfaces.includes('admin')
      && Array.isArray(me.access.capabilities) && me.access.capabilities.includes('platform:access')).toBe(true);
  }
  const overview = reads(OVERVIEW);
  expect(overview.length).toBeGreaterThan(0);
  expect(overview.length).toBeLessThanOrEqual(1);
  for (const reply of overview) {
    const data = await reply.json();
    expect(data).toMatchObject({ health: 'ATTENTION', nodesTotal: 1, nodesReady: 0, pluginsInstalled: 0,
      pluginsAvailable: 0, instancesReady: 0, instancesTotal: 0, activeDeployments: 0, scope: { seesAll: true },
      attention: [{ severity: 'warning', link: TARGET, title: expect.stringContaining('ow-zeus-live-node') }] });
    expect(Array.isArray(data.recentEvents)).toBe(true);
  }
  const diag = reads(DIAGNOSTICS);
  expect(diag).toHaveLength(1);
  expect((await diag[0].json()).kernel.database).toBe('connected');
  await expect(page.locator('[data-source="diagnostics"][data-source-state="answered"]')).toBeVisible();
  await expect(page.getByTestId('overview-events-missing')).toHaveCount(0);
  await expect(page.getByTestId('overview-audit')).toBeVisible();
  await expect(page.getByTestId('health-pill')).toHaveAttribute('data-verdict', 'attention');
  await expect(page.getByTestId('overview-observed')).toBeVisible();
  await page.getByTestId('overview-fix-first').click({ trial: true, timeout: 5000 });
  return overview.length;
}

async function track(context: BrowserContext, page: Page, origin: string, files: Files) {
  const problems = new Set<string>();
  const replies: Response[] = [];
  const scripts = new Map<string, { path: string; bytes?: number }>();
  const client = await context.newCDPSession(page);
  await client.send('Network.enable');
  client.on('Network.responseReceived', ({ requestId, response, type }) => {
    if (type === 'Script' || response.url.endsWith('.js')) {
      if (response.fromDiskCache || response.fromServiceWorker || response.status !== 200) problems.add('SCRIPT');
      scripts.set(requestId, { path: new URL(response.url).pathname });
    }
  });
  client.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
    const script = scripts.get(requestId);
    if (script) script.bytes = encodedDataLength;
  });
  page.on('pageerror', () => problems.add('DOCUMENT'));
  page.on('requestfailed', () => problems.add('NETWORK'));
  page.on('response', reply => {
    const url = new URL(reply.url());
    if (url.origin !== origin || (!url.pathname.startsWith('/favicon.') && reply.status() !== 200)) problems.add('STATUS');
    replies.push(reply);
  });
  await context.routeWebSocket('**/*', socket => { problems.add('WEBSOCKET'); return socket.close(); });
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const asset = /^\/admin\/assets\/[A-Za-z0-9_.-]+\.(js|css)$/.test(url.pathname)
      && Object.hasOwn(files, url.pathname) && !url.pathname.includes('legacy-runtime');
    if (url.origin !== origin || url.search || url.username || url.password || request.method() !== 'GET'
      || (!READS.has(url.pathname) && !asset)) {
      problems.add('ROUTE');
      return route.abort();
    }
    return route.continue();
  });
  return { replies, scripts, problems };
}

async function verifyScripts(log: Awaited<ReturnType<typeof track>>, files: Files, entry: string) {
  const js = log.replies.filter(reply => reply.request().resourceType() === 'script' || reply.url().endsWith('.js'));
  const paths = js.map(reply => new URL(reply.url()).pathname).sort();
  const transfers = [...log.scripts.values()];
  expect(paths).toContain(entry);
  expect(transfers.map(item => item.path).sort()).toEqual(paths);
  expect(new Set(paths).size).toBe(paths.length);
  let jsBytesConsole = 0;
  for (const item of transfers) {
    if (!Number.isSafeInteger(item.bytes) || !item.bytes || item.bytes < 0) throw Error('TRANSFER');
    jsBytesConsole += item.bytes;
  }
  // Verify actual loaded bytes, including renamed or inlined compatibility runtimes.
  let compatibilityRequests = 0;
  for (const reply of js) {
    const path = new URL(reply.url()).pathname;
    const code = await reply.body();
    expect(createHash('sha256').update(code).digest('hex')).toBe(files[path]);
    expect(reply.headers()['content-encoding']).toBe(CONFIG.compression);
    const text = code.toString('utf8');
    const runtime = /["']react\.(?:transitional\.element|element|fragment|memo)["']|__CLIENT_INTERNALS_DO_NOT_USE|__DOM_INTERNALS_DO_NOT_USE|react\.dev\/errors\//.test(text);
    // The main shell references both methods on a dynamic import. Only their exports
    // identify the bridge itself, just like tests/ci/zeus-bundle.mjs.
    const bridge = /export\s*\{[^}]*\bmountLegacy\b/.test(text) && /export\s*\{[^}]*\bprepareLegacyRuntime\b/.test(text);
    if (runtime || bridge) {
      compatibilityRequests++;
    }
  }
  expect(compatibilityRequests).toBe(0);
  expect([...log.problems]).toEqual([]);
  return { paths, jsBytesConsole, compatibilityRequests };
}

async function attempt(browser: Browser, side: Side, origin: string, files: Files) {
  let stage = 'CONTEXT';
  try {
    const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block', timezoneId: 'UTC',
      viewport: { width: CONFIG.viewport[0], height: CONFIG.viewport[1] }, locale: 'en-US', colorScheme: 'light',
      storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'opsweave-locale', value: 'en' }] }] } });
    try {
      stage = 'AUTH';
      const user = process.env.OPSWEAVE_ZEUS_FIXTURE_USER;
      const login = await context.request.post(origin + '/api/v1/auth/login', { maxRedirects: 0, timeout: 5000,
        data: { email: process.env.OPSWEAVE_TEST_EMAIL, password: process.env.OPSWEAVE_TEST_PASSWORD } });
      if (!user || !login.ok() || (await login.json()).user.id !== user) throw Error('LOGIN');
      const page = await context.newPage();
      const log = await track(context, page, origin, files);
      await observe(page);
      stage = 'NAVIGATION';
      await page.goto(origin + PATH, { waitUntil: 'domcontentloaded', timeout: 10000 });
      const entry = process.env['OPSWEAVE_ZEUS_ENTRY_' + side.toUpperCase()];
      if (!entry || !files[entry]) throw Error('MODULE');
      await expect(page.locator('script[type=module]')).toHaveAttribute('src', entry);
      await expect(page.getByTestId('admin-shell')).toBeVisible();
      stage = 'OVERVIEW';
      await page.waitForFunction(() => !!window.__owOverviewReadyMs, undefined, { timeout: 6000 });
      await page.waitForLoadState('networkidle', { timeout: 5000 });
      const overviewReads = await verifyOverview(page, log.replies, user);
      stage = 'SCRIPTS';
      const { paths, jsBytesConsole, compatibilityRequests } = await verifyScripts(log, files, entry);
      stage = 'TIMING';
      const timing = await page.evaluate(({ path, reads, scripts }) => {
        const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
        const calls = resources.filter(entry => entry.name === location.origin + path)
          .sort((a, b) => a.responseEnd - b.responseEnd);
        const files = resources.filter(entry => new URL(entry.name).pathname.endsWith('.js'));
        const coldStartMs = window.__owOverviewReadyMs!;
        if (document.visibilityState !== 'visible' || calls.length !== reads || files.length !== scripts.length
          || !scripts.every(file => files.some(entry => entry.encodedBodySize > 0 && entry.name === location.origin + file))
          || !calls.every(entry => entry.requestStart > 0 && entry.responseEnd > entry.requestStart)
          || !(calls[0].responseEnd < coldStartMs)) throw Error('TIMING');
        return { coldStartMs, firstOverviewStartMs: calls[0].requestStart, firstOverviewEndMs: calls[0].responseEnd,
          gzipBodyBytes: files.reduce((n, entry) => n + entry.encodedBodySize, 0) };
      }, { path: OVERVIEW, reads: overviewReads, scripts: paths });
      expect(page.url()).toBe(origin + PATH);
      expect(timing.gzipBodyBytes).toBeLessThanOrEqual(jsBytesConsole);
      expect([...log.problems]).toEqual([]);
      return { ok: true, overviewReads, scripts: paths.length, compatibilityRequests, jsBytesConsole, ...timing } as const;
    } finally {
      await context.close().catch(() => { stage = 'CLOSE'; throw Error('CLOSE'); });
    }
  } catch (error) {
    const line = error instanceof Error && error.stack?.match(/console-zeus-benchmark\.spec\.ts:(\d+):/);
    if (line) console.log('console-zeus-benchmark.spec.ts:' + line[1] + ':');
    return { ok: false, stage } as const;
  }
}

test('V8 private platform overview cold start and gzip JS transfer', async ({ browser }) => {
  test.setTimeout(550_000);
  const { main, a: previous, b: next } = liveTargets();
  const a = INITIAL ? main : previous;
  const b = next ?? '';
  const local = /^http:\/\/127\.0\.0\.1:\d{4,5}$/;
  if (!a || a !== main || !local.test(a)
    || (INITIAL ? previous !== undefined || next !== undefined : !b || a === b || !local.test(b))
    || '/nodes/' + process.env.OPSWEAVE_ZEUS_NODE_ID !== TARGET
    || process.env.OPSWEAVE_TEST_EMAIL !== 'manager@example.invalid') throw Error('PRIVATE_FIXTURE_REQUIRED');
  const builds: Record<Side, Files> = JSON.parse(process.env.OPSWEAVE_ZEUS_CONSOLE_FILES!);
  const startedAt = new Date().toISOString();
  const samples = [];
  const values: Record<Side, { coldStartMs: number; jsBytesConsole: number }[]> = { a: [], b: [] };
  for (const warmup of [true, false]) {
    for (let round = 1; round <= (warmup ? CONFIG.warmups : CONFIG.rounds); ++round) {
      const order: Side[] = INITIAL ? ['a'] : round % 2 ? ['a', 'b'] : ['b', 'a'];
      for (const side of order) {
        const sample = await attempt(browser, side, side === 'a' ? a : b, builds[side]);
        samples.push({ side, warmup, round, ...sample });
        if (!sample.ok) console.log('[bench.failure] ' + side + '/' + round + '/' + sample.stage);
        else if (!warmup) values[side].push(sample);
      }
    }
  }
  writeFileSync(join(process.env.OPSWEAVE_ZEUS_OUT!, 'console-zeus-benchmark.json'), JSON.stringify({
    startedAt, generatedAt: new Date().toISOString(), browser: browser.version(), node: process.version,
    fixture: 'private-postgresql-offline-node', initial: INITIAL, config: CONFIG, samples,
  }), { flag: 'wx', mode: 0o600 });
  expect(samples.every(sample => sample.ok)).toBe(true);
  expect(values.a).toHaveLength(CONFIG.rounds);
  if (INITIAL) return;
  for (const field of ['coldStartMs', 'jsBytesConsole'] as const) {
    const p95 = (side: Side) => {
      expect(values[side]).toHaveLength(CONFIG.rounds);
      return values[side].map(row => row[field]).sort((x, y) => x - y)[Math.ceil(CONFIG.rounds * 0.95) - 1];
    };
    expect.soft(p95('b')).toBeLessThanOrEqual(MAX_P95_RATIO * p95('a'));
  }
});
