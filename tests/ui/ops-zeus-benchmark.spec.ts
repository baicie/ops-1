import { liveTargets } from './support/zeus-targets.mjs';
import { expect, test, type Browser, type BrowserContext, type Page, type Response } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Z16 / V8 A-vs-B benchmark on the same machine, browser, Kernel and database.
 *
 *   A = Prior Zeus Ops build      (OPSWEAVE_BENCH_A_URL, e.g. 127.0.0.1:18299)
 *   B = Zeus application bundle     (OPSWEAVE_BENCH_B_URL, e.g. 127.0.0.1:18300)
 *
 * Warm-up: 3 Fleet loads per version, plus 3 Node loads in the private local
 * fixture only (not counted). Measured: 20 cold loads per version
 * in fresh browser contexts, interleaved A/B (order alternates). A failed round
 * is recorded as a failed sample and FAILS the test; it is never dropped.
 *
 * Metrics:
 *   - coldStartMs: navigation start -> first real data (seeded node row visible)
 *   - responseToCommitMs: first fleet responseEnd -> MutationObserver first
 *     data-visible timestamp (in-page, same clock)
 *   - jsBytesFleet / jsBytesNode: CDP Network.loadingFinished encodedDataLength
 *     summed over Script responses (compressed transfer bytes)
 *   - 60s foreground windows: fleet <=13, node <=7, instances <=7, history <=1,
 *     audit <=1 (the B candidate thresholds; A counts are reported too)
 *   - hidden tab: visibilitychange -> hidden (DOM visibility simulation, live
 *     APIs still); B must issue zero new Ops requests for 12s, then one read
 *     after returning visible.
 *
 * Raw samples are written to $OPSWEAVE_ZEUS_OUT/ops-zeus-benchmark.json (outside
 * the repository). Stubbed comparisons belong in a fixture-marked harness and
 * are NOT claimed by this live benchmark.
 */
const LOCAL = process.env.OPSWEAVE_ZEUS_LOCAL_BENCH === '1';
const INITIAL = LOCAL && process.env.OPSWEAVE_ZEUS_INITIAL_BENCH === '1';
const OUT = process.env.OPSWEAVE_ZEUS_OUT ?? '';
const LIVE = Boolean(OUT && process.env.OPSWEAVE_URL && process.env.OPSWEAVE_TEST_EMAIL && process.env.OPSWEAVE_TEST_PASSWORD && (INITIAL || process.env.OPSWEAVE_BENCH_B_URL));
if (LOCAL) test.use({ launchOptions: { args: ['--disable-background-networking', '--disable-quic',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] } });
test.skip(!LIVE, 'requires playwright.ops-live.config.ts plus OPSWEAVE_BENCH_A_URL/OPSWEAVE_BENCH_B_URL');

const EMAIL = process.env.OPSWEAVE_TEST_EMAIL ?? '';
const PASSWORD = process.env.OPSWEAVE_TEST_PASSWORD ?? '';
const pair = LIVE ? liveTargets() : undefined;
const A_URL = (INITIAL ? pair?.main : pair?.a) ?? '';
const B_URL = pair?.b ?? '';
const NODE_ID = process.env.OPSWEAVE_ZEUS_NODE_ID || '00000000-0000-4000-8000-0000000000b1';
const NODE_NAME = process.env.OPSWEAVE_ZEUS_NODE_NAME || 'ow-zeus-live-node';
const OPS_PREFIX = '/api/v1/apps/opsweave.ops/';
const AUDIT_PREFIX = '/api/v1/audit';

const ROUNDS = Number(process.env.OPSWEAVE_BENCH_ROUNDS || 20);
const NODE_ROUNDS = Number(process.env.OPSWEAVE_BENCH_NODE_ROUNDS || 20);
const WARMUPS = 3;
const WINDOW_MS = Number(process.env.OPSWEAVE_BENCH_WINDOW_MS || 60_000);
const HIDDEN_MS = Number(process.env.OPSWEAVE_BENCH_HIDDEN_MS || 12_000);

const VERSIONS = [
  { key: 'a', label: 'Zeus A', url: A_URL },
  { key: 'b', label: 'Zeus B', url: B_URL },
] as const;
type VersionKey = (typeof VERSIONS)[number]['key'];

interface ColdSample {
  round: number;
  ok: boolean;
  error?: string;
  coldStartMs?: number;
  responseToCommitMs?: number;
  jsBytesFleet?: number;
}

interface NodeSample {
  round: number;
  ok: boolean;
  error?: string;
  coldStartMs?: number;
  jsBytesNode?: number;
  phases?: {
    entryEndMs: number;
    authStartMs: number;
    authEndMs: number;
    requestStartMs: number;
    responseEndMs: number;
  };
}

interface Counts {
  fleet: number;
  node: number;
  instances: number;
  history: number;
  audit: number;
  otherOps: number;
  totalOps: number;
}

function emptyCounts(): Counts {
  return { fleet: 0, node: 0, instances: 0, history: 0, audit: 0, otherOps: 0, totalOps: 0 };
}

function classify(url: string, counts: Counts): void {
  const isOps = url.includes(OPS_PREFIX);
  const isAudit = url.includes(AUDIT_PREFIX);
  if (!isOps && !isAudit) return;
  counts.totalOps += 1;
  if (isAudit) { counts.audit += 1; return; }
  if (url.includes('/observability/fleet')) { counts.fleet += 1; return; }
  if (url.includes(`/observability/nodes/${NODE_ID}/instances`)) { counts.instances += 1; return; }
  if (url.includes(`/observability/nodes/${NODE_ID}/history`)) { counts.history += 1; return; }
  if (new RegExp(`/observability/nodes/${NODE_ID}(\\?|$)`).test(url)) { counts.node += 1; return; }
  counts.otherOps += 1;
}

function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function summary(samples: number[]): { n: number; median: number | null; p95: number | null; min: number | null; max: number | null } {
  return { n: samples.length, median: median(samples), p95: quantile(samples, 0.95), min: samples.length ? Math.min(...samples) : null, max: samples.length ? Math.max(...samples) : null };
}

function ratio(b: number | null, a: number | null): number | null {
  if (b === null || a === null || a === 0) return null;
  return Math.round((b / a) * 1000) / 1000;
}

async function apiLogin(context: BrowserContext, baseURL: string): Promise<void> {
  if (LOCAL && !/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(baseURL)) throw Error('LOCAL_ONLY');
  const login = await context.request.post(baseURL + '/api/v1/auth/login', {
    maxRedirects: 0,
    data: { email: EMAIL, password: PASSWORD },
    headers: { 'content-type': 'application/json' },
  });
  if (!login.ok()) throw new Error(`login -> ${login.status()}`);
  if (LOCAL && (await login.json()).user.id !== process.env.OPSWEAVE_ZEUS_FIXTURE_USER) throw Error('LOGIN_MISMATCH');
}

// Private local mode uses the two disposable Kernels provisioned by zeus-local.py.
// The route guard forwards live reads only. It never supplies a response.
async function measurementPage(context: BrowserContext, version: (typeof VERSIONS)[number], view: 'fleet' | 'node') {
  const page = await context.newPage();
  if (!LOCAL) return { page, verify: async () => {} };
  const prefix = OPS_PREFIX + 'observability/';
  const node = prefix + 'nodes/' + NODE_ID;
  const path = view === 'fleet' ? '/app/observability' : '/app/observability/nodes/' + NODE_ID;
  const required = view === 'fleet' ? [prefix + 'fleet'] : [node, node + '/instances', node + '/history', AUDIT_PREFIX];
  const allowed = new Set([...required, path, '/api/v1/auth/me', '/api/v1/applications',
    '/api/v1/extensions', '/api/v1/version', '/favicon.ico', '/favicon.svg']);
  const module = process.env['OPSWEAVE_ZEUS_ENTRY_' + version.key.toUpperCase()];
  const answered = new Map<string, Response>();
  const problems = new Set<string>();
  page.on('pageerror', () => { problems.add('DOCUMENT'); });
  page.on('requestfailed', request => {
    if (new URL(request.url()).pathname.startsWith('/api/')) problems.add('NETWORK');
  });
  await context.routeWebSocket('**/*', socket => { problems.add('WEBSOCKET'); return socket.close(); });
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const asset = /^\/app\/assets\/[A-Za-z0-9_.-]+\.(js|css)$/.test(url.pathname)
      && !url.pathname.includes('legacy-runtime');
    if (url.origin === version.url && request.method() === 'GET' && (allowed.has(url.pathname) || asset)) {
      return route.continue();
    }
    problems.add('ROUTE');
    return route.abort();
  });
  page.on('response', reply => {
    const url = new URL(reply.url());
    if (url.origin !== version.url || (!url.pathname.startsWith('/favicon.') && reply.status() !== 200)) problems.add('RESPONSE_' + reply.status());
    if (reply.request().resourceType() === 'script' && reply.headers()['content-encoding'] !== 'gzip') problems.add('ENCODING');
    answered.set(url.pathname, reply);
  });
  async function verify() {
    if (!module) throw Error('MISSING_MODULE');
    await expect.poll(() => [path, module, '/api/v1/auth/me', ...required].every(item => answered.has(item)),
      { timeout: 5000 }).toBe(true);
    await expect(page.locator('script[type=module]')).toHaveAttribute('src', module);
    await expect(page.getByTestId('zeus-shell')).toBeVisible();
    const get = (key: string) => answered.get(key)!.json();
    const me = await get('/api/v1/auth/me');
    if (me.user.id !== process.env.OPSWEAVE_ZEUS_FIXTURE_USER || !me.session.viaCookie) throw Error('SESSION_CHANGED');
    const payload = await get(required[0]);
    const row = view === 'fleet' ? payload.nodes?.[0] : payload;
    if (row?.id !== NODE_ID || row?.name !== NODE_NAME || !row?.stale || row?.status !== 'UNKNOWN') throw Error('FIXTURE_MISSING');
    if (view === 'fleet') expect(payload.nodes).toHaveLength(1);
    else {
      expect(await get(node + '/history')).toHaveLength(6);
      expect(await get(node + '/instances')).toEqual([]);
      expect(await get(AUDIT_PREFIX)).toMatchObject({
        events: [], scope: { seesAll: true, requested: { subjectType: 'node', mayRead: true } },
      });
      await expect(page.getByTestId('observability-events-empty')).toBeVisible();
    }
    if (problems.size) throw Error([...problems].join('_'));
  }
  return { page, verify };
}

async function waitFleetReady(page: Page): Promise<void> {
  await expect(page.getByTestId('observability-page')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
}

async function waitNodeReady(page: Page): Promise<void> {
  await expect(page.getByTestId('observability-entity')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
}

async function installFirstDataObserver(context: BrowserContext, nodeName: string, entity = false): Promise<void> {
  await context.addInitScript(({ targetName, entity }) => {
    const state = window as unknown as { __owFirstDataAt?: number | null };
    state.__owFirstDataAt = null;
    const ready = () => {
      const pageEl = document.querySelector<HTMLElement>(entity
        ? '[data-testid="observability-entity"]' : '[data-testid="observability-page"]');
      if (pageEl?.innerText.includes(targetName)) {
        if (state.__owFirstDataAt === null || state.__owFirstDataAt === undefined) {
          state.__owFirstDataAt = performance.now();
        }
      }
    };
    const start = () => {
      if (!document.documentElement) return;
      new MutationObserver(ready).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
      ready();
    };
    if (document.documentElement) start();
    else document.addEventListener('DOMContentLoaded', start, { once: true });
  }, { targetName: nodeName, entity });
}

async function attachScriptMeter(context: BrowserContext, page: Page): Promise<() => number> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const types = new Map<string, string>();
  let bytes = 0;
  cdp.on('Network.responseReceived', (event) => {
    types.set(event.requestId, event.type);
  });
  cdp.on('Network.loadingFinished', (event) => {
    if (types.get(event.requestId) === 'Script') bytes += event.encodedDataLength;
  });
  return () => bytes;
}

async function coldRound(browser: Browser, version: (typeof VERSIONS)[number], round: number): Promise<ColdSample> {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ baseURL: version.url, ...(LOCAL && { serviceWorkers: 'block', timezoneId: 'UTC' }) });
    await apiLogin(context, version.url);
    await installFirstDataObserver(context, NODE_NAME);
    const { page, verify } = await measurementPage(context, version, 'fleet');
    const scriptBytes = await attachScriptMeter(context, page);
    const startedAt = Date.now();
    await page.goto(version.url + '/app/observability', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await waitFleetReady(page);
    const coldStartMs = Date.now() - startedAt;
    const timing = await page.evaluate(() => {
      const state = window as unknown as { __owFirstDataAt?: number | null };
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const fleet = resources
        .filter((entry) => entry.name.includes('/observability/fleet'))
        .sort((x, y) => x.startTime - y.startTime)[0];
      return {
        firstDataAt: state.__owFirstDataAt ?? null,
        fleetResponseEnd: fleet ? fleet.responseEnd : null,
      };
    });
    if (LOCAL && (!timing.firstDataAt || !timing.fleetResponseEnd || timing.firstDataAt < timing.fleetResponseEnd)) {
      throw Error('INVALID_RENDER_CLOCK');
    }
    await verify();
    const responseToCommitMs = timing.firstDataAt !== null && timing.fleetResponseEnd !== null
      ? Math.max(0, Math.round((timing.firstDataAt - timing.fleetResponseEnd) * 10) / 10)
      : undefined;
    return {
      round,
      ok: true,
      coldStartMs: LOCAL ? timing.firstDataAt! : coldStartMs,
      ...(responseToCommitMs === undefined ? {} : { responseToCommitMs }),
      jsBytesFleet: scriptBytes(),
    };
  } catch (error) {
    if (LOCAL && error instanceof Error) {
      const code = /^[A-Z_0-9]{3,60}$/.test(error.message) ? error.message : 'ASSERTION';
      const line = error.stack?.match(/ops-zeus-benchmark\.spec\.ts:(\d+):/)?.[1] ?? '0';
      console.log('[bench.failure] ' + version.key + '/' + line + '/' + code);
    }
    return { round, ok: false, error: error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'ROUND_FAILED' };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

async function nodeRound(browser: Browser, version: (typeof VERSIONS)[number], round: number): Promise<NodeSample> {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ baseURL: version.url, ...(LOCAL && { serviceWorkers: 'block', timezoneId: 'UTC' }) });
    await apiLogin(context, version.url);
    if (LOCAL) await installFirstDataObserver(context, NODE_NAME, true);
    const { page, verify } = await measurementPage(context, version, 'node');
    const scriptBytes = await attachScriptMeter(context, page);
    const startedAt = Date.now();
    await page.goto(version.url + `/app/observability/nodes/${NODE_ID}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await waitNodeReady(page);
    const coldStartMs = LOCAL ? await page.evaluate(() =>
      (window as unknown as { __owFirstDataAt?: number }).__owFirstDataAt) : Date.now() - startedAt;
    if (!coldStartMs) throw Error('INVALID_RENDER_CLOCK');
    await verify();
    // Read existing resource timings after readiness. Keep the original observer and gate.
    const phases = LOCAL ? await page.evaluate(nodePath => {
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const entry = document.querySelector<HTMLScriptElement>('script[type=module]')?.src;
      const script = resources.find(r => r.name === entry);
      const auth = resources.find(r => new URL(r.name).pathname === '/api/v1/auth/me');
      const read = resources.find(r => new URL(r.name).pathname === nodePath);
      if (!script || !auth || !read) throw Error('MISSING_RESOURCE_TIMING');
      return {
        entryEndMs: script.responseEnd, authStartMs: auth.requestStart, authEndMs: auth.responseEnd,
        requestStartMs: read.requestStart, responseEndMs: read.responseEnd,
      };
    }, OPS_PREFIX + 'observability/nodes/' + NODE_ID) : undefined;
    return { round, ok: true, coldStartMs, jsBytesNode: scriptBytes(), phases };
  } catch (error) {
    if (LOCAL && error instanceof Error) {
      const code = /^[A-Z_0-9]{3,60}$/.test(error.message) ? error.message : 'ASSERTION';
      const line = error.stack?.match(/ops-zeus-benchmark\.spec\.ts:(\d+):/)?.[1] ?? '0';
      console.log('[bench.failure] ' + version.key + '/' + line + '/' + code);
    }
    return { round, ok: false, error: error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'ROUND_FAILED' };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

async function measureWindow(browser: Browser, version: (typeof VERSIONS)[number], route: 'fleet' | 'node'): Promise<Counts> {
  const context = await browser.newContext({ baseURL: version.url, ...(LOCAL && { serviceWorkers: 'block', timezoneId: 'UTC' }) });
  try {
    await apiLogin(context, version.url);
    const { page, verify } = await measurementPage(context, version, route);
    const counts = emptyCounts();
    let startedAt = LOCAL ? 0 : Date.now();
    page.on('request', (request) => {
      classify(request.url(), counts);
      if (!startedAt && counts.totalOps) startedAt = Date.now();
    });
    await page.goto(version.url + (route === 'fleet' ? '/app/observability' : `/app/observability/nodes/${NODE_ID}`), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (route === 'fleet') await waitFleetReady(page);
    else await waitNodeReady(page);
    if (!startedAt) throw Error('NO_REQUESTS');
    const remaining = WINDOW_MS - (Date.now() - startedAt);
    if (remaining > 0) await page.waitForTimeout(remaining);
    expect(await page.evaluate(() => document.visibilityState), 'foreground window must run visible').toBe('visible');
    const result = { ...counts };
    await verify();
    return result;
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function setVisibility(page: Page, state: 'hidden' | 'visible'): Promise<void> {
  await page.evaluate((next) => {
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => next });
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => next === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

async function hiddenCheck(browser: Browser, version: (typeof VERSIONS)[number]): Promise<{ hiddenNewRequests: number; resumedRequests: number }> {
  const context = await browser.newContext({ baseURL: version.url, ...(LOCAL && { serviceWorkers: 'block', timezoneId: 'UTC' }) });
  try {
    await apiLogin(context, version.url);
    const { page, verify } = await measurementPage(context, version, 'node');
    let count = 0;
    page.on('request', (request) => {
      const url = request.url();
      if (url.includes(OPS_PREFIX) || url.includes(AUDIT_PREFIX)) count += 1;
    });
    await page.goto(version.url + `/app/observability/nodes/${NODE_ID}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await waitNodeReady(page);
    await verify();
    const baseline = count;
    await setVisibility(page, 'hidden');
    await page.waitForTimeout(HIDDEN_MS);
    const hiddenNewRequests = count - baseline;
    const beforeResume = count;
    const resumed = LOCAL ? page.waitForResponse(r => r.url().startsWith(version.url + OPS_PREFIX)
      && r.status() === 200, { timeout: 12_000 }) : undefined;
    await setVisibility(page, 'visible');
    if (resumed) await resumed;
    const deadline = Date.now() + 10_000;
    while (count === beforeResume && Date.now() < deadline) await page.waitForTimeout(200);
    await verify();
    return { hiddenNewRequests, resumedRequests: count - beforeResume };
  } finally {
    await context.close().catch(() => undefined);
  }
}

test(INITIAL ? 'V8 private initial baseline: fleet and node loads, requests and hidden tab'
  : 'A vs B benchmark: 20 interleaved cold starts, script transfer, 60s windows, hidden tab', async ({ browser }) => {
  test.setTimeout(540_000);
  const startedAt = new Date().toISOString();
  expect(A_URL, 'OPSWEAVE_BENCH_A_URL (or OPSWEAVE_URL)').toBeTruthy();
  if (INITIAL) {
    if (pair?.a || pair?.b || !/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(A_URL)
      || EMAIL !== 'manager@example.invalid') throw Error('PRIVATE_FIXTURE_REQUIRED');
  } else {
    expect(B_URL, 'OPSWEAVE_BENCH_B_URL').toBeTruthy();
  }
  const versions = INITIAL ? [VERSIONS[0]] : [...VERSIONS];
  const order = (round: number) => round % 2 ? versions : [...versions].reverse();
  const nodeWarmups: Record<VersionKey, NodeSample[]> = { a: [], b: [] };
  const warmups = Array.from({ length: WARMUPS }, (_, i) => i + 1);
  const sequence = LOCAL
    ? warmups.flatMap(warm => order(warm).map(version => ({ version, warm })))
    : versions.flatMap(version => warmups.map(warm => ({ version, warm })));
  for (const { version, warm } of sequence) {
    const sample = await coldRound(browser, version, warm);
    expect(sample.ok, `${version.label} warm-up ${warm}: ${sample.error ?? ''}`).toBeTruthy();
    if (!LOCAL) continue;
    const node = await nodeRound(browser, version, warm);
    expect(node.ok, `${version.label} node warm-up ${warm}: ${node.error ?? ''}`).toBe(true);
    nodeWarmups[version.key].push(node);
  }

  const cold: Record<VersionKey, ColdSample[]> = { a: [], b: [] };
  for (let round = 1; round <= ROUNDS; round += 1) {
    for (const version of order(round)) cold[version.key].push(await coldRound(browser, version, round));
  }
  const nodeTransfer: Record<VersionKey, NodeSample[]> = { a: [], b: [] };
  for (let round = 1; round <= NODE_ROUNDS; round += 1) {
    for (const version of order(round)) nodeTransfer[version.key].push(await nodeRound(browser, version, round));
  }

  const windows = await Promise.all(versions.map(async version => {
    const [fleet, node] = await Promise.all([
      measureWindow(browser, version, 'fleet'), measureWindow(browser, version, 'node'),
    ]);
    return { fleet, node };
  }));
  const hidden = await Promise.all(versions.map(version => hiddenCheck(browser, version)));
  const metrics = (key: VersionKey) => {
    const fleet = cold[key].filter(sample => sample.ok);
    const node = nodeTransfer[key].filter(sample => sample.ok);
    const metric = (samples: (number | undefined)[]) =>
      summary(samples.filter((value): value is number => typeof value === 'number'));
    return {
      coldStartMs: metric(fleet.map(sample => sample.coldStartMs)),
      responseToCommitMs: metric(fleet.map(sample => sample.responseToCommitMs)),
      jsBytesFleet: metric(fleet.map(sample => sample.jsBytesFleet)),
      jsBytesNode: metric(node.map(sample => sample.jsBytesNode)),
      nodeColdStartMs: metric(node.map(sample => sample.coldStartMs)),
    };
  };
  const a = metrics('a');
  const b = INITIAL ? undefined : metrics('b');
  const ratios = b && {
    coldStartMedian: ratio(b.coldStartMs.median, a.coldStartMs.median),
    coldStartP95: ratio(b.coldStartMs.p95, a.coldStartMs.p95),
    responseToCommitMedian: ratio(b.responseToCommitMs.median, a.responseToCommitMs.median),
    responseToCommitP95: ratio(b.responseToCommitMs.p95, a.responseToCommitMs.p95),
    jsBytesFleetMedian: ratio(b.jsBytesFleet.median, a.jsBytesFleet.median),
    jsBytesNodeMedian: ratio(b.jsBytesNode.median, a.jsBytesNode.median),
  };
  const byVersion = <T>(read: (key: VersionKey, index: number) => T) =>
    Object.fromEntries(versions.map(({ key }, index) => [key, read(key, index)]));
  const report = {
    kind: INITIAL ? 'live-backend initial baseline' : 'live-backend A/B benchmark',
    initial: INITIAL, startedAt, generatedAt: new Date().toISOString(),
    browser: browser.version(), node: process.version,
    ...(LOCAL && { fixture: 'private-postgresql-offline-node' }),
    config: { rounds: ROUNDS, warmups: WARMUPS, nodeRounds: NODE_ROUNDS, windowMs: WINDOW_MS, hiddenMs: HIDDEN_MS },
    coldStartSamples: byVersion(key => cold[key]),
    ...(LOCAL && { nodeWarmups: byVersion(key => nodeWarmups[key].map(({ round, ok }) => ({ round, ok }))) }),
    nodeTransferSamples: byVersion(key => nodeTransfer[key]),
    metrics: { a, b }, ratios,
    windows: {
      fleet: byVersion((_, i) => windows[i].fleet),
      node: byVersion((_, i) => windows[i].node),
    },
    hidden: byVersion((_, i) => hidden[i]),
  };
  mkdirSync(OUT, { recursive: true });
  const reportPath = join(OUT, 'ops-zeus-benchmark.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log('[bench] metrics:', JSON.stringify({ metrics: report.metrics, ratios, windows: report.windows, hidden: report.hidden }));

  // No missing observation, truncated window or reduced sample size can count as V8.
  expect(ROUNDS).toBeGreaterThanOrEqual(20);
  expect(NODE_ROUNDS).toBeGreaterThanOrEqual(20);
  expect(WINDOW_MS).toBe(60_000);
  expect(HIDDEN_MS).toBeGreaterThanOrEqual(12_000);
  for (const { key } of versions) {
    expect(cold[key]).toHaveLength(ROUNDS);
    expect(nodeTransfer[key]).toHaveLength(NODE_ROUNDS);
    for (const sample of cold[key]) {
      expect(sample.ok).toBe(true);
      expect(sample.jsBytesFleet).toBeGreaterThan(0);
      expect(Number.isFinite(sample.responseToCommitMs)).toBe(true);
    }
    for (const sample of nodeTransfer[key]) {
      expect(sample.ok).toBe(true);
      expect(sample.jsBytesNode).toBeGreaterThan(0);
    }
  }
  if (b) {
    for (const key of ['coldStartMs', 'nodeColdStartMs', 'responseToCommitMs', 'jsBytesFleet', 'jsBytesNode'] as const) {
      const prior = a[key].p95;
      const current = b[key].p95;
      if (prior === null || current === null) throw Error('MISSING_METRIC ' + key);
      expect.soft(current, key + ' p95 vs previous Zeus').toBeLessThanOrEqual(prior * 1.1);
    }
  }

  // Apply the absolute request budget to the measured release, including the first baseline.
  const index = INITIAL ? 0 : 1;
  const { fleet, node } = windows[index];
  expect(fleet.fleet, 'fleet requests in 60s foreground window').toBeLessThanOrEqual(13);
  expect(node.node, 'node requests in 60s foreground window').toBeLessThanOrEqual(7);
  expect(node.instances, 'instance requests in 60s foreground window').toBeLessThanOrEqual(7);
  expect(node.history, 'history requests in 60s foreground window').toBeLessThanOrEqual(1);
  expect(node.audit, 'audit requests in 60s foreground window').toBeLessThanOrEqual(1);
  expect(hidden[index].hiddenNewRequests, 'hidden tab issues zero new Ops requests').toBe(0);
  for (const check of hidden) expect(check.resumedRequests).toBeGreaterThan(0);
});
