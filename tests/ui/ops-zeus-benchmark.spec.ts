import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Z16 / V8 A-vs-B benchmark on the same machine, browser, Kernel and database.
 *
 *   A = React Ops Web bundle      (OPSWEAVE_BENCH_A_URL, e.g. 127.0.0.1:18299)
 *   B = Zeus candidate bundle     (OPSWEAVE_BENCH_B_URL, e.g. 127.0.0.1:18300)
 *
 * Warm-up: 3 runs per version (not counted). Measured: 20 cold loads per version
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
const OUT = process.env.OPSWEAVE_ZEUS_OUT ?? '';
const LIVE = Boolean(OUT && process.env.OPSWEAVE_TEST_EMAIL && process.env.OPSWEAVE_TEST_PASSWORD && (process.env.OPSWEAVE_BENCH_B_URL || (process.env.OPSWEAVE_BENCH_A_URL && process.env.OPSWEAVE_URL)));
test.skip(!LIVE, 'requires playwright.ops-live.config.ts plus OPSWEAVE_BENCH_A_URL/OPSWEAVE_BENCH_B_URL');

const EMAIL = process.env.OPSWEAVE_TEST_EMAIL ?? '';
const PASSWORD = process.env.OPSWEAVE_TEST_PASSWORD ?? '';
const A_URL = process.env.OPSWEAVE_BENCH_A_URL || process.env.OPSWEAVE_URL || '';
const B_URL = process.env.OPSWEAVE_BENCH_B_URL || '';
const NODE_ID = process.env.OPSWEAVE_ZEUS_NODE_ID || '00000000-0000-4000-8000-0000000000b1';
const NODE_NAME = process.env.OPSWEAVE_ZEUS_NODE_NAME || 'ow-zeus-live-node';
const OPS_PREFIX = '/api/v1/apps/opsweave.ops/';
const AUDIT_PREFIX = '/api/v1/audit';

const ROUNDS = Number(process.env.OPSWEAVE_BENCH_ROUNDS || 20);
const NODE_ROUNDS = Number(process.env.OPSWEAVE_BENCH_NODE_ROUNDS || 5);
const WARMUPS = 3;
const WINDOW_MS = Number(process.env.OPSWEAVE_BENCH_WINDOW_MS || 60_000);
const HIDDEN_MS = Number(process.env.OPSWEAVE_BENCH_HIDDEN_MS || 12_000);

const VERSIONS = [
  { key: 'a', label: 'React A', url: A_URL },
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
  const login = await context.request.post(baseURL + '/api/v1/auth/login', {
    data: { email: EMAIL, password: PASSWORD },
    headers: { 'content-type': 'application/json' },
  });
  if (!login.ok()) throw new Error(`login -> ${login.status()}`);
}

async function waitFleetReady(page: Page): Promise<void> {
  await expect(page.getByTestId('observability-page')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
}

async function waitNodeReady(page: Page): Promise<void> {
  await expect(page.getByTestId('observability-entity')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
}

async function installFirstDataObserver(context: BrowserContext, nodeName: string): Promise<void> {
  await context.addInitScript(({ targetName }) => {
    const state = window as unknown as { __owFirstDataAt?: number | null };
    state.__owFirstDataAt = null;
    const ready = () => {
      const pageEl = document.querySelector('[data-testid="observability-page"]');
      const empty = document.querySelector('[data-testid="observability-empty-fleet"]');
      const body = document.body;
      if (pageEl && (empty || (body && body.innerText.includes(targetName)))) {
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
  }, { targetName: nodeName });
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
    context = await browser.newContext({ baseURL: version.url });
    await apiLogin(context, version.url);
    await installFirstDataObserver(context, NODE_NAME);
    const page = await context.newPage();
    const scriptBytes = await attachScriptMeter(context, page);
    const startedAt = Date.now();
    await page.goto(version.url + '/app/observability', { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await waitFleetReady(page);
    const coldStartMs = Date.now() - startedAt;
    const timing = await page.evaluate((nodeName) => {
      const state = window as unknown as { __owFirstDataAt?: number | null };
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const fleet = resources
        .filter((entry) => entry.name.includes('/observability/fleet'))
        .sort((x, y) => x.startTime - y.startTime)[0];
      const body = document.body;
      return {
        firstDataAt: typeof state.__owFirstDataAt === 'number' ? state.__owFirstDataAt : (body && body.innerText.includes(nodeName) ? performance.now() : null),
        fleetResponseEnd: fleet ? fleet.responseEnd : null,
      };
    }, NODE_NAME);
    const responseToCommitMs = timing.firstDataAt !== null && timing.fleetResponseEnd !== null
      ? Math.max(0, Math.round((timing.firstDataAt - timing.fleetResponseEnd) * 10) / 10)
      : undefined;
    return {
      round,
      ok: true,
      coldStartMs,
      ...(responseToCommitMs === undefined ? {} : { responseToCommitMs }),
      jsBytesFleet: scriptBytes(),
    };
  } catch (error) {
    return { round, ok: false, error: String((error as Error).message ?? error).slice(0, 240) };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

async function nodeRound(browser: Browser, version: (typeof VERSIONS)[number], round: number): Promise<NodeSample> {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ baseURL: version.url });
    await apiLogin(context, version.url);
    const page = await context.newPage();
    const scriptBytes = await attachScriptMeter(context, page);
    const startedAt = Date.now();
    await page.goto(version.url + `/app/observability/nodes/${NODE_ID}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await waitNodeReady(page);
    return { round, ok: true, coldStartMs: Date.now() - startedAt, jsBytesNode: scriptBytes() };
  } catch (error) {
    return { round, ok: false, error: String((error as Error).message ?? error).slice(0, 240) };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

async function measureWindow(browser: Browser, version: (typeof VERSIONS)[number], route: 'fleet' | 'node'): Promise<Counts> {
  const context = await browser.newContext({ baseURL: version.url });
  try {
    await apiLogin(context, version.url);
    const page = await context.newPage();
    const counts = emptyCounts();
    page.on('request', (request) => classify(request.url(), counts));
    const startedAt = Date.now();
    await page.goto(version.url + (route === 'fleet' ? '/app/observability' : `/app/observability/nodes/${NODE_ID}`), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (route === 'fleet') await waitFleetReady(page);
    else await waitNodeReady(page);
    const remaining = WINDOW_MS - (Date.now() - startedAt);
    if (remaining > 0) await page.waitForTimeout(remaining);
    expect(await page.evaluate(() => document.visibilityState), 'foreground window must run visible').toBe('visible');
    return { ...counts };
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
  const context = await browser.newContext({ baseURL: version.url });
  try {
    await apiLogin(context, version.url);
    const page = await context.newPage();
    let count = 0;
    page.on('request', (request) => {
      const url = request.url();
      if (url.includes(OPS_PREFIX) || url.includes(AUDIT_PREFIX)) count += 1;
    });
    await page.goto(version.url + `/app/observability/nodes/${NODE_ID}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await waitNodeReady(page);
    await setVisibility(page, 'hidden');
    const baseline = count;
    await page.waitForTimeout(HIDDEN_MS);
    const hiddenNewRequests = count - baseline;
    await setVisibility(page, 'visible');
    const beforeResume = count;
    const deadline = Date.now() + 10_000;
    while (count === beforeResume && Date.now() < deadline) await page.waitForTimeout(200);
    return { hiddenNewRequests, resumedRequests: count - beforeResume };
  } finally {
    await context.close().catch(() => undefined);
  }
}

test('A vs B benchmark: 20 interleaved cold starts, script transfer, 60s windows, hidden tab', async ({ browser }) => {
  test.setTimeout(540_000);
  expect(A_URL, 'OPSWEAVE_BENCH_A_URL (or OPSWEAVE_URL)').toBeTruthy();
  expect(B_URL, 'OPSWEAVE_BENCH_B_URL').toBeTruthy();
  console.log(`[bench] A=${A_URL} B=${B_URL} rounds=${ROUNDS} warmups=${WARMUPS} nodeRounds=${NODE_ROUNDS} windowMs=${WINDOW_MS} hiddenMs=${HIDDEN_MS}`);

  const versions = VERSIONS;
  for (const version of versions) {
    for (let warm = 1; warm <= WARMUPS; warm += 1) {
      const sample = await coldRound(browser, version, warm);
      expect(sample.ok, `${version.label} warm-up ${warm}: ${sample.error ?? ''}`).toBeTruthy();
    }
  }
  console.log('[bench] warm-ups complete (3 per version, not counted)');

  const cold: Record<VersionKey, ColdSample[]> = { a: [], b: [] };
  for (let round = 1; round <= ROUNDS; round += 1) {
    const order: VersionKey[] = round % 2 === 0 ? ['b', 'a'] : ['a', 'b'];
    for (const key of order) {
      const version = versions.find((item) => item.key === key)!;
      cold[key].push(await coldRound(browser, version, round));
    }
  }
  for (const key of ['a', 'b'] as const) {
    const items = cold[key];
    expect(items).toHaveLength(ROUNDS);
    expect(items.filter((item) => !item.ok), `${key} failed rounds must be counted, not dropped`).toEqual([]);
  }
  console.log('[bench] cold starts complete');

  const nodeTransfer: Record<VersionKey, NodeSample[]> = { a: [], b: [] };
  for (let round = 1; round <= NODE_ROUNDS; round += 1) {
    for (const version of versions) nodeTransfer[version.key].push(await nodeRound(browser, version, round));
  }
  for (const key of ['a', 'b'] as const) {
    expect(nodeTransfer[key]).toHaveLength(NODE_ROUNDS);
    expect(nodeTransfer[key].filter((item) => !item.ok), `${key} node transfer failed rounds`).toEqual([]);
  }
  console.log('[bench] node-route script transfer complete');

  const [fleetA, fleetB, nodeA, nodeB] = await Promise.all([
    measureWindow(browser, versions[0], 'fleet'),
    measureWindow(browser, versions[1], 'fleet'),
    measureWindow(browser, versions[0], 'node'),
    measureWindow(browser, versions[1], 'node'),
  ]);
  console.log('[bench] 60s foreground windows complete');
  const [hiddenA, hiddenB] = await Promise.all([
    hiddenCheck(browser, versions[0]),
    hiddenCheck(browser, versions[1]),
  ]);
  console.log('[bench] hidden-tab checks complete');

  const aCold = cold.a.filter((s) => s.ok);
  const bCold = cold.b.filter((s) => s.ok);
  const metric = (samples: ColdSample[], pick: (s: ColdSample) => number | undefined) => {
    const values = samples.map(pick).filter((value): value is number => typeof value === 'number');
    return summary(values);
  };
  const table = {
    a: {
      coldStartMs: metric(aCold, (s) => s.coldStartMs),
      responseToCommitMs: metric(aCold, (s) => s.responseToCommitMs),
      jsBytesFleet: metric(aCold, (s) => s.jsBytesFleet),
      jsBytesNode: summary(nodeTransfer.a.filter((s) => s.ok).map((s) => s.jsBytesNode!).filter((v) => typeof v === 'number')),
      nodeColdStartMs: summary(nodeTransfer.a.filter((s) => s.ok).map((s) => s.coldStartMs!).filter((v) => typeof v === 'number')),
    },
    b: {
      coldStartMs: metric(bCold, (s) => s.coldStartMs),
      responseToCommitMs: metric(bCold, (s) => s.responseToCommitMs),
      jsBytesFleet: metric(bCold, (s) => s.jsBytesFleet),
      jsBytesNode: summary(nodeTransfer.b.filter((s) => s.ok).map((s) => s.jsBytesNode!).filter((v) => typeof v === 'number')),
      nodeColdStartMs: summary(nodeTransfer.b.filter((s) => s.ok).map((s) => s.coldStartMs!).filter((v) => typeof v === 'number')),
    },
  };
  const ratios = {
    coldStartMedian: ratio(table.b.coldStartMs.median, table.a.coldStartMs.median),
    coldStartP95: ratio(table.b.coldStartMs.p95, table.a.coldStartMs.p95),
    responseToCommitMedian: ratio(table.b.responseToCommitMs.median, table.a.responseToCommitMs.median),
    responseToCommitP95: ratio(table.b.responseToCommitMs.p95, table.a.responseToCommitMs.p95),
    jsBytesFleetMedian: ratio(table.b.jsBytesFleet.median, table.a.jsBytesFleet.median),
    jsBytesNodeMedian: ratio(table.b.jsBytesNode.median, table.a.jsBytesNode.median),
  };

  const report = {
    kind: 'live-backend A/B benchmark',
    generatedAt: new Date().toISOString(),
    config: { rounds: ROUNDS, warmups: WARMUPS, nodeRounds: NODE_ROUNDS, windowMs: WINDOW_MS, hiddenMs: HIDDEN_MS, nodeId: NODE_ID },
    urls: { a: A_URL, b: B_URL },
    coldStartSamples: cold,
    nodeTransferSamples: nodeTransfer,
    metrics: table,
    ratios,
    windows: {
      fleet: { a: fleetA, b: fleetB },
      node: { a: nodeA, b: nodeB },
    },
    hidden: { a: hiddenA, b: hiddenB },
  };
  mkdirSync(OUT, { recursive: true });
  const reportPath = join(OUT, 'ops-zeus-benchmark.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log('[bench] report:', reportPath);
  console.log('[bench] metrics:', JSON.stringify({ metrics: table, ratios, windows: report.windows, hidden: report.hidden }));

  // Candidate B bounds (V8). A's counts are reported for comparison.
  expect(fleetB.fleet, 'B fleet requests in 60s foreground window').toBeLessThanOrEqual(13);
  expect(nodeB.node, 'B node requests in 60s foreground window').toBeLessThanOrEqual(7);
  expect(nodeB.instances, 'B instance requests in 60s foreground window').toBeLessThanOrEqual(7);
  expect(nodeB.history, 'B history requests in 60s foreground window').toBeLessThanOrEqual(1);
  expect(nodeB.audit, 'B audit requests in 60s foreground window').toBeLessThanOrEqual(1);
  expect(hiddenB.hiddenNewRequests, 'B hidden tab issues zero new Ops requests').toBe(0);
  expect(hiddenB.resumedRequests, 'B resumes with a read after returning visible').toBeGreaterThan(0);
  expect(hiddenA.resumedRequests, 'A resumes with a read after returning visible').toBeGreaterThan(0);
});
