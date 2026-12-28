// Independently replay the gates from tests/acceptance/zeus-benchmark.py on exported samples.
import assert from 'node:assert/strict';

const sides = ['a', 'b'];
const limits = { fleet: { fleet: 13 }, node: { node: 7, instances: 7, audit: 1, history: 1 } };
const consoleGates = ['coldStartMs', 'jsBytesConsole'];
const chart = 'responseToChartCommitMs';
const common = { rounds: 20, warmups: 3 };
const maxBytes = 64 * 1024 * 1024;
const positiveInt = (n, max = Number.MAX_SAFE_INTEGER) => assert(Number.isSafeInteger(n) && n > 0 && n <= max);
const keys = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), [...names].sort());

function summarize(rows, fields) {
  assert.equal(rows.length, common.rounds);
  return Object.fromEntries(fields.map(field => {
    const values = rows.map(row => row[field]).sort((a, b) => a - b);
    return [field, { n: values.length, min: values[0], max: values[19],
      median: (values[9] + values[10]) / 2, p95: values[18] }];
  }));
}

function opsMetrics(data) {
  assert.deepEqual(data.config, { ...common, nodeRounds: 20, windowMs: 60000, hiddenMs: 12000 });
  keys(data.windows, Object.keys(limits));
  for (const pair of [data.coldStartSamples, data.nodeTransferSamples, data.hidden, ...Object.values(data.windows)]) {
    keys(pair, sides);
  }
  const metrics = {};
  for (const side of sides) {
    for (const [page, budget] of Object.entries(limits)) {
      const counts = data.windows[page][side];
      keys(counts, Object.keys(budget));
      for (const [key, max] of Object.entries(budget)) {
        positiveInt(counts[key], max);
        if (max > 1) assert(counts[key] > 1, key + ' never refreshed');
      }
    }
    assert.equal(data.hidden[side].hiddenNewRequests, 0);
    positiveInt(data.hidden[side].resumedRequests);
    function measured(rows, fields) {
      assert(Array.isArray(rows));
      for (const [i, row] of rows.entries()) {
        assert(row.round === i + 1 && row.ok === true);
        for (const field of fields) {
          const value = row[field];
          if (field.startsWith('jsBytes')) positiveInt(value, maxBytes);
          else assert(Number.isFinite(value) && value > 0 && value <= maxBytes);
        }
      }
      return summarize(rows, fields);
    }
    const fleet = measured(data.coldStartSamples[side], ['coldStartMs', 'responseToCommitMs', 'jsBytesFleet']);
    const node = measured(data.nodeTransferSamples[side], ['coldStartMs', 'jsBytesNode']);
    metrics[side] = { ...fleet, nodeColdStartMs: node.coldStartMs, jsBytesNode: node.jsBytesNode };
  }
  return metrics;
}

function checkSample(row, history) {
  const stages = history ? ['clickMs', 'requestMs', 'responseEndMs', 'chartCommitMs']
    : ['firstOverviewStartMs', 'firstOverviewEndMs', 'coldStartMs'];
  let last = 0;
  for (const key of stages) {
    const t = row[key];
    assert(Number.isFinite(t) && t > 0 && t <= 600000 && (history ? t >= last : t > last), key);
    last = t;
  }
  if (history) {
    assert.equal(row[chart], row.chartCommitMs - row.responseEndMs);
    assert(row[chart] > 0);
    return;
  }
  assert.equal(row.firstOverviewWaitMs, row.firstOverviewEndMs - row.firstOverviewStartMs);
  assert.equal(row.firstOverviewToReadyMs, row.coldStartMs - row.firstOverviewEndMs);
  positiveInt(row.jsBytesConsole, maxBytes);
  positiveInt(row.gzipBodyBytes, row.jsBytesConsole);
  positiveInt(row.scripts, 256);
  assert.equal(row.overviewReads, 1);
  assert.equal(row.compatibilityRequests, 0);
}

function interleavedMetrics(data, history) {
  assert.deepEqual(data.config, history ? { ...common, fromHours: 1, toHours: 6, points: 6, resolution: 'raw' }
    : { ...common, compression: 'gzip', viewport: [1440, 900], maxP95Ratio: 1.1 });
  assert.equal(data.page, history ? 'observability/node/history' : '/admin/overview');
  assert.equal(new Date(data.startedAt).toISOString(), data.startedAt);
  assert(data.startedAt <= data.generatedAt);
  const { samples } = data;
  assert(Array.isArray(samples) && samples.length === 2 * (common.warmups + common.rounds));
  const rows = { a: [], b: [] };
  for (const [index, row] of samples.entries()) {
    const warmup = index < 2 * common.warmups;
    const round = Math.floor(index / 2) + 1 - (warmup ? 0 : common.warmups);
    const side = (round % 2 ? 'ab' : 'ba')[index % 2];
    assert(row.ok === true && row.warmup === warmup && row.round === round && row.side === side);
    checkSample(row, history);
    if (!warmup) rows[side].push(row);
  }
  const fields = history ? [chart] : [...consoleGates, 'gzipBodyBytes', 'firstOverviewWaitMs', 'firstOverviewToReadyMs'];
  return { a: summarize(rows.a, fields), b: summarize(rows.b, fields) };
}

// Recompute the same thresholds for both successful and failed evidence.
// The acceptance entry point below still rejects every failed measurement.
export function performanceFailures(input, id, data) {
  assert(['ops-perf', 'console-perf', 'history-perf'].includes(id));
  const failed = [];
  assert.equal(data.fixture, 'private-kernel-synthetic-node');
  assert.equal(data.kernel, input.kernel);
  assert.equal(data.lock, input.artifacts.frozenLock);
  assert.deepEqual(data.releaseLocks, { a: data.lock, b: data.lock });
  assert.deepEqual(data.pins, { a: input.previous, b: input.artifacts.runtime });
  keys(data.trees, sides);
  keys(data.lockedVite, sides);
  for (const digest of [data.kernel, data.lock, data.rawSha256, ...Object.values(data.pins), ...Object.values(data.trees)]) {
    assert.match(digest, /^[a-f0-9]{64}$/);
  }
  for (const version of [data.browser, data.node, data.pinnedPnpm, ...Object.values(data.lockedVite)]) {
    assert.match(version, /^v?\d+\.\d+\.\d+(?:\.\d+)?$/);
  }
  assert.equal(new Date(data.generatedAt).toISOString(), data.generatedAt);
  const history = id === 'history-perf';
  const metrics = id === 'ops-perf' ? opsMetrics(data) : interleavedMetrics(data, history);
  assert.deepEqual(data.metrics, metrics);
  const gates = id === 'console-perf' ? consoleGates : Object.keys(metrics.a);
  const ratios = {};
  for (const key of gates) {
    const a = metrics.a[key].p95, b = metrics.b[key].p95;
    if (b > 1.1 * a) failed.push(key);
    ratios[key] = b / a;
  }
  if (id !== 'ops-perf') assert.deepEqual(data.p95Ratio, history ? ratios[chart] : ratios);
  assert.deepEqual(data.failedGates, failed);
  assert.equal(data.passed, failed.length === 0);
  return failed;
}

export function verifyPerformance(input, id, data) {
  assert.equal(data.passed, true);
  assert.deepEqual(data.failedGates, []);
  assert.deepEqual(performanceFailures(input, id, data), []);
}
