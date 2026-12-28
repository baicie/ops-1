import { expect, test, type Browser, type BrowserContext, type Page, type Response } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveTargets } from './support/zeus-targets.mjs';

// V8, private PostgreSQL fixture only. No clock simulation, API substitution or app instrumentation.
// 1h and 6h both return these six raw samples. The window must change all 18 SVG coordinates.
const LOCAL = process.env.OPSWEAVE_ZEUS_LOCAL_BENCH === '1' && !!process.env.OPSWEAVE_ZEUS_HISTORY_TIMES;
const INITIAL = LOCAL && process.env.OPSWEAVE_ZEUS_INITIAL_BENCH === '1';
test.skip(!LOCAL, 'requires zeus-local.py --history-benchmark');
test.use({ launchOptions: { args: ['--disable-background-networking', '--disable-quic',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] } });

const CONFIG = { rounds: 20, warmups: 3, fromHours: 1, toHours: 6, points: 6, resolution: 'raw' };
const ID = '00000000-0000-4000-8000-0000000000b1';
const PATH = '/app/observability/nodes/' + ID;
const NODE = '/api/v1/apps/opsweave.ops/observability/nodes/' + ID;
const HISTORY = NODE + '/history';
const ME = '/api/v1/auth/me';
const READS = new Set([PATH, NODE, HISTORY, NODE + '/instances', ME, '/api/v1/audit', '/api/v1/applications',
  '/api/v1/version', '/api/v1/extensions', '/favicon.ico', '/favicon.svg']);
const FRESHNESS = '[data-testid="observability-entity-freshness"]';
const CHARTS = '[data-testid="observability-history"] [data-series-state="plotted"] svg[role="img"]';
const SIX = '[data-testid="observability-history"] button[data-window="6"]';
type Side = 'a' | 'b';
type Plot = { key: string | null; width: number; height: number; d: string | null };
type Commit = { clickMs: number; chartCommitMs: number; plots: Plot[] };
declare global {
  interface Window { __owHistoryCommit?: Commit }
}

async function arm(page: Page) {
  await expect(page.locator(FRESHNESS + '[data-window="1"][data-samples="6"]')).toBeVisible();
  await expect(page.locator(CHARTS)).toHaveCount(3);
  // Timestamp the first mutation that actually replaced every old plot. Validate its
  // captured paths independently against the matching response, even if a later render fixes them.
  return page.evaluate(({ charts, freshness, button }) => {
    const read = (): Plot[] => [...document.querySelectorAll<SVGSVGElement>(charts)].map(svg => {
      const { width, height } = svg.viewBox.baseVal;
      const lines = svg.querySelectorAll('path.ow-series-line');
      return { key: svg.closest('[data-series]')!.getAttribute('data-series'), width, height,
        d: lines.length === 1 ? lines[0].getAttribute('d') : null };
    });
    const initial = read();
    let clickMs = 0;
    document.querySelector(button)!.addEventListener('click', () => { clickMs = performance.now(); },
      { capture: true, once: true });
    const observer = new MutationObserver(() => {
      const chartCommitMs = performance.now();
      if (!clickMs || document.visibilityState !== 'visible'
        || !document.querySelector(button + '[aria-pressed="true"]')
        || !document.querySelector(freshness + '[data-window="6"][data-samples="6"]')) return;
      const plots = read();
      if (plots.length !== 3 || plots.some((plot, i) => !plot.d || plot.d === initial[i].d)) return;
      observer.disconnect();
      window.__owHistoryCommit = { clickMs, chartCommitMs, plots };
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    return initial;
  }, { charts: CHARTS, freshness: FRESHNESS, button: SIX });
}

async function verifyPlots(reply: Response, plots: Plot[], hours: number, times: string[]) {
  const query = new URL(reply.url()).searchParams;
  expect([...query.keys()].sort()).toEqual(['from', 'limit', 'resolution', 'to']);
  expect(query.get('limit')).toBe('500');
  expect(query.get('resolution')).toBe('raw');
  const from = Date.parse(query.get('from')!);
  const to = Date.parse(query.get('to')!);
  expect(to - from).toBe(hours * 3_600_000);
  expect(await reply.json()).toEqual(times.map(observedAt => ({
    observedAt, sampledAt: observedAt, sampleId: expect.any(Number), generation: 1, cpuUtilization: 0.25,
    memoryUsedBytes: 1048576, memoryTotalBytes: 2097152, filesystemUsedBytes: 1048576, filesystemTotalBytes: 4194304,
  })));
  expect(plots.map(plot => plot.key)).toEqual(['cpu', 'memory', 'filesystem']);
  for (const { key, width, height, d } of plots) {
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    const y = (height * (key === 'memory' ? 0.5 : 0.75)).toFixed(2);
    const expected = times.map(Date.parse).sort((a, b) => a - b).map((at, i) => {
      expect(at >= from && at <= to).toBe(true);
      return (i ? 'L' : 'M') + ((at - from) / (to - from) * width).toFixed(2) + ',' + y;
    }).join(' ');
    expect(d).toBe(expected);
  }
}

async function guardedPage(context: BrowserContext, origin: string) {
  const page = await context.newPage();
  const problems = new Set<string>();
  const replies = new Map<string, Response>();
  const histories: Response[] = [];
  let requests = 0;
  page.on('pageerror', () => problems.add('DOCUMENT'));
  page.on('requestfailed', () => problems.add('NETWORK'));
  await context.routeWebSocket('**/*', socket => { problems.add('WEBSOCKET'); return socket.close(); });
  await context.route('**/*', route => {
    const request = route.request();
    const { pathname, origin: target } = new URL(request.url());
    const asset = /^\/app\/assets\/[A-Za-z0-9_.-]+\.(js|css)$/.test(pathname) && !pathname.includes('legacy-runtime');
    if (target !== origin || request.method() !== 'GET' || !(READS.has(pathname) || asset)) {
      problems.add('ROUTE');
      return route.abort();
    }
    if (pathname === HISTORY) ++requests;
    return route.continue();
  });
  page.on('response', reply => {
    const url = new URL(reply.url());
    if (url.origin !== origin || (!url.pathname.startsWith('/favicon.') && reply.status() !== 200)) problems.add('STATUS');
    if (reply.request().resourceType() === 'script' && reply.headers()['content-encoding'] !== 'gzip') problems.add('ENCODING');
    if (url.pathname === HISTORY) histories.push(reply);
    replies.set(url.pathname, reply);
  });
  return { page, replies, histories, verify() {
    expect(requests).toBe(2);
    expect(histories).toHaveLength(2);
    expect([...problems]).toEqual([]);
  } };
}

async function attempt(browser: Browser, side: Side, origin: string, times: string[]) {
  let stage = 'CONTEXT';
  try {
    const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block', timezoneId: 'UTC',
      viewport: { width: 1440, height: 900 }, locale: 'en-US',
      storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: 'opsweave-locale', value: 'en' }] }] } });
    try {
      stage = 'AUTH';
      const login = await context.request.post(origin + '/api/v1/auth/login', { maxRedirects: 0, timeout: 5000,
        data: { email: process.env.OPSWEAVE_TEST_EMAIL, password: process.env.OPSWEAVE_TEST_PASSWORD } });
      const user = process.env.OPSWEAVE_ZEUS_FIXTURE_USER;
      if (!user || !login.ok() || (await login.json()).user.id !== user) throw Error('LOGIN');
      stage = 'BASELINE';
      const { page, replies, histories, verify } = await guardedPage(context, origin);
      await page.goto(origin + PATH, { waitUntil: 'domcontentloaded', timeout: 10000 });
      const entry = process.env['OPSWEAVE_ZEUS_ENTRY_' + side.toUpperCase()];
      if (!entry) throw Error('MODULE');
      await expect(page.locator('script[type=module]')).toHaveAttribute('src', entry);
      await expect(page.getByTestId('zeus-shell')).toBeVisible();
      await expect(page.getByTestId('observability-events-empty')).toBeVisible();
      const me = await replies.get(ME)!.json();
      if (me.user.id !== user || !me.session.viaCookie || !replies.has(entry)) throw Error('IDENTITY');
      expect(await replies.get(NODE)!.json()).toMatchObject({ id: ID, name: process.env.OPSWEAVE_ZEUS_NODE_NAME,
        status: 'UNKNOWN', stale: true });
      const first = await arm(page);
      expect(histories).toHaveLength(1);
      await verifyPlots(histories[0], first, CONFIG.fromHours, times);

      stage = 'SWITCH';
      await page.locator(SIX).click({ timeout: 5000 });
      await page.waitForFunction(() => !!window.__owHistoryCommit, undefined, { timeout: 6000 });
      stage = 'CHART';
      expect(histories).toHaveLength(2);
      const second = histories[1];
      const timing = await page.evaluate(url => {
        const entries = performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[];
        if (entries.length !== 1 || document.visibilityState !== 'visible') throw Error('TIMING');
        const { requestStart: requestMs, responseEnd: responseEndMs } = entries[0];
        return { ...window.__owHistoryCommit!, requestMs, responseEndMs };
      }, second.url());
      await verifyPlots(second, timing.plots, CONFIG.toHours, times);
      const { clickMs, requestMs, responseEndMs, chartCommitMs } = timing;
      if (!(0 < clickMs && clickMs <= requestMs && requestMs <= responseEndMs && responseEndMs < chartCommitMs)) {
        throw Error('CLOCK');
      }
      stage = 'VERIFY';
      await expect(page.locator(CHARTS)).toHaveCount(3);
      for (const plot of timing.plots) {
        // A constant reading yields a horizontal path with a zero-height geometry box.
        const svg = page.locator('[data-series="' + plot.key + '"] svg[role="img"]');
        await expect(svg).toBeVisible();
        await expect(svg.locator('path.ow-series-line')).toHaveAttribute('d', plot.d!);
      }
      expect(await second.json()).toEqual(await histories[0].json());
      verify();
      return { ok: true, clickMs, requestMs, responseEndMs, chartCommitMs } as const;
    } finally {
      await context.close().catch(() => { stage = 'CLOSE'; throw Error('CLOSE'); });
    }
  } catch (error) {
    const line = error instanceof Error && error.stack?.match(/ops-zeus-history-benchmark\.spec\.ts:(\d+):/);
    if (line) console.log('ops-zeus-history-benchmark.spec.ts:' + line[1] + ':');
    return { ok: false, stage } as const;
  }
}

test('V8 private history window response to committed SVG', async ({ browser }) => {
  test.setTimeout(550_000);
  const { main, a: previous, b: next } = liveTargets();
  const a = INITIAL ? main : previous;
  const b = next ?? '';
  const local = /^http:\/\/127\.0\.0\.1:\d{4,5}$/;
  if (!a || a !== main || !local.test(a)
    || (INITIAL ? previous !== undefined || next !== undefined : !b || a === b || !local.test(b))
    || process.env.OPSWEAVE_ZEUS_NODE_ID !== ID || process.env.OPSWEAVE_TEST_EMAIL !== 'manager@example.invalid') {
    throw Error('PRIVATE_FIXTURE_REQUIRED');
  }
  const times: string[] = JSON.parse(process.env.OPSWEAVE_ZEUS_HISTORY_TIMES!);
  expect(times).toHaveLength(CONFIG.points);
  for (let i = 1; i < times.length; ++i) expect(Date.parse(times[i - 1]) - Date.parse(times[i])).toBe(5000);
  const startedAt = new Date().toISOString();
  const samples = [];
  const values: Record<Side, number[]> = { a: [], b: [] };
  for (const warmup of [true, false]) {
    for (let round = 1; round <= (warmup ? CONFIG.warmups : CONFIG.rounds); ++round) {
      const order: Side[] = INITIAL ? ['a'] : round % 2 ? ['a', 'b'] : ['b', 'a'];
      for (const side of order) {
        const sample = await attempt(browser, side, side === 'a' ? a : b, times);
        samples.push({ side, warmup, round, ...sample });
        if (!sample.ok) console.log('[bench.failure] ' + side + '/' + round + '/' + sample.stage);
        else if (!warmup) values[side].push(sample.chartCommitMs - sample.responseEndMs);
      }
    }
  }
  writeFileSync(join(process.env.OPSWEAVE_ZEUS_OUT!, 'ops-zeus-history-benchmark.json'), JSON.stringify({
    startedAt, generatedAt: new Date().toISOString(), browser: browser.version(), node: process.version,
    fixture: 'private-postgresql-offline-node', initial: INITIAL, config: CONFIG, samples,
  }), { flag: 'wx', mode: 0o600 });
  expect(samples.every(sample => sample.ok)).toBe(true);
  expect(values.a).toHaveLength(CONFIG.rounds);
  if (INITIAL) return;
  const p95 = (side: Side) => {
    expect(values[side]).toHaveLength(CONFIG.rounds);
    return values[side].sort((x, y) => x - y)[Math.ceil(CONFIG.rounds * 0.95) - 1];
  };
  expect(p95('b')).toBeLessThanOrEqual(1.10 * p95('a'));
});
