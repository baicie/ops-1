import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyPerformance } from './zeus-p012-perf.mjs';

const input = { kernel: '1'.repeat(64), previous: '2'.repeat(64),
  artifacts: { runtime: '3'.repeat(64), frozenLock: '4'.repeat(64) } };
const sides = ['a', 'b'];
const both = make => ({ a: make('a'), b: make('b') });
const constant = v => ({ min: v, max: v, n: 20, median: v, p95: v });
// Descending measurements 200..10 distinguish the nearest-rank p95 from the maximum.
const series = offset => ({ min: 10 + offset, max: 200 + offset, median: 105 + offset, n: 20, p95: 190 + offset });
const roundValue = (round, offset) => 210 - round * 10 + offset;

function fixture(id, shift = 0) {
  const delta = side => side === 'a' ? 0 : shift;
  const data = { pins: { a: input.previous, b: input.artifacts.runtime }, rawSha256: '5'.repeat(64),
    fixture: 'private-kernel-synthetic-node', browser: '156.0.1.0', node: 'v22.1.0', pinnedPnpm: '10.34.3',
    trees: both(side => side.repeat(64)), releaseLocks: both(() => input.artifacts.frozenLock),
    lockedVite: both(() => '8.3.8'), kernel: input.kernel, lock: input.artifacts.frozenLock, passed: true,
    failedGates: [], generatedAt: '2026-12-27T05:45:00.000Z', config: { warmups: 3, rounds: 20 } };
  if (id === 'ops-perf') {
    Object.assign(data.config, { windowMs: 60000, hiddenMs: 12000, nodeRounds: 20 });
    data.windows = { fleet: both(() => ({ fleet: 13 })),
      node: both(() => ({ node: 7, instances: 7, history: 1, audit: 1 })) };
    data.hidden = both(() => ({ hiddenNewRequests: 0, resumedRequests: 4 }));
    const rows = make => both(side => Array.from({ length: 20 }, (_, i) =>
      ({ round: i + 1, ok: true, ...make(roundValue(i + 1, delta(side))) })));
    data.coldStartSamples = rows(v => ({ coldStartMs: v, responseToCommitMs: 2, jsBytesFleet: 500 }));
    data.nodeTransferSamples = rows(v => ({ coldStartMs: 120, jsBytesNode: v }));
    data.metrics = both(s => ({ coldStartMs: series(delta(s)), jsBytesFleet: constant(500),
      responseToCommitMs: constant(2), jsBytesNode: series(delta(s)), nodeColdStartMs: constant(120) }));
    return data;
  }
  const history = id === 'history-perf';
  data.startedAt = '2026-12-27T05:44:00.000Z';
  data.page = history ? 'observability/node/history' : '/admin/overview';
  Object.assign(data.config, history ? { fromHours: 1, toHours: 6, resolution: 'raw', points: 6 }
    : { compression: 'gzip', viewport: [1440, 900], maxP95Ratio: 1.1 });
  data.samples = [];
  for (const warmup of [true, false]) for (let round = 1; round <= (warmup ? 3 : 20); round++) {
    for (const side of round % 2 ? sides : ['b', 'a']) {
      const v = warmup ? 900 : roundValue(round, delta(side));
      const row = history ? { clickMs: 1, requestMs: 2, responseEndMs: 3, chartCommitMs: v + 3,
        responseToChartCommitMs: v } : { firstOverviewStartMs: 1, firstOverviewEndMs: 3, coldStartMs: v,
        firstOverviewWaitMs: 2, firstOverviewToReadyMs: v - 3, jsBytesConsole: 1000, gzipBodyBytes: 900,
        scripts: 1, overviewReads: 1, compatibilityRequests: 0 };
      data.samples.push({ side, warmup, round, ok: true, ...row });
    }
  }
  data.metrics = both(s => history ? { responseToChartCommitMs: series(delta(s)) }
    : { coldStartMs: series(delta(s)), jsBytesConsole: constant(1000), gzipBodyBytes: constant(900),
      firstOverviewWaitMs: constant(2), firstOverviewToReadyMs: series(delta(s) - 3) });
  const ratio = (190 + shift) / 190;
  data.p95Ratio = history ? ratio : { coldStartMs: ratio, jsBytesConsole: 1 };
  return data;
}

function rejects(id, change) {
  const data = fixture(id);
  change(data);
  assert.throws(() => verifyPerformance(input, id, data));
}

for (const id of ['ops-perf', 'console-perf', 'history-perf']) {
  test(id + ' recomputes p95 and enforces +10% including the boundary', () => {
    verifyPerformance(input, id, fixture(id, 19));
    assert.throws(() => verifyPerformance(input, id, fixture(id, 20)));
    rejects(id, d => { Object.values(d.metrics.a)[0].p95++; });
    rejects(id, d => { Object.values(d.metrics.b)[0].median = 0; });
    rejects(id, d => { d.metrics.a = d.metrics.b = { fake: constant(1) }; });
    rejects(id, d => { d.passed = 'true'; });
    rejects(id, d => { d.releaseLocks.a = d.kernel; });
    rejects(id, d => { d.pins.a = d.pins.b; });
    rejects(id, d => { d.rawSha256 = 'invalid'; });
    if (id === 'ops-perf') return;
    rejects(id, d => { d.samples[0].ok = false; });
    rejects(id, d => { d.samples[6].side = 'b'; });
    rejects(id, d => { d.samples.pop(); });
    rejects(id, d => { d.p95Ratio = 0; });
  });
}

test('ops rejects insufficient refreshes, polling leaks and incomplete or invalid readings', () => {
  const fail = f => rejects('ops-perf', f);
  fail(d => { d.windows.fleet.a.fleet = 1; });
  fail(d => { d.windows.node.b.instances++; });
  fail(d => { d.config.windowMs--; });
  fail(d => { d.hidden.a.hiddenNewRequests = 1; });
  fail(d => { d.hidden.b.resumedRequests = 0; });
  fail(d => { d.nodeTransferSamples.a[0].round = 2; });
  fail(d => { d.coldStartSamples.b[10].responseToCommitMs = '2'; });
  fail(d => {
    for (const row of d.nodeTransferSamples.b) row.jsBytesNode += 20;
    d.metrics.b.jsBytesNode = series(20);
  });
});

test('console and history reject impossible timings, incorrect deltas and duplicate reads', () => {
  rejects('console-perf', d => {
    for (const row of d.samples) if (row.side === 'b') row.jsBytesConsole = 1101;
    d.metrics.b.jsBytesConsole = constant(1101);
    d.p95Ratio.jsBytesConsole = 1.101;
  });
  rejects('console-perf', d => { d.samples[0].overviewReads++; });
  rejects('console-perf', d => { d.samples[1].firstOverviewToReadyMs++; });
  rejects('console-perf', d => { d.samples[0].compatibilityRequests = false; });
  rejects('history-perf', d => { d.samples[0].requestMs = 4; });
  rejects('history-perf', d => { d.samples[11].chartCommitMs++; });
  rejects('history-perf', d => { d.samples[0].clickMs = '1'; });
});
