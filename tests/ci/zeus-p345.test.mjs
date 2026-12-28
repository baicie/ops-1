import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { c5Sha256, historicalC5, verifyExtended, verifyHeapLog, verifyLocal, verifyLocalFaults, verifyNodeTimings,
  verifyPerformanceTrees, verifyPreview, verifyReplay } from './check-zeus-p345.mjs';
import { inspect } from './check-zeus-routes.mjs';

const input = JSON.parse(readFileSync(new URL('../../docs/design/ops-web-zeus/p345-acceptance.json', import.meta.url)));
const inventory = inspect();
const check = data => verifyLocal(data, inventory, input.productSha256, input.sourceSha256);

test('development review preserves the full inventory and excludes live collection', () => {
  const result = check(input);
  assert.deepEqual([...result.failed].sort(), ['console-perf', 'ops-perf']);
  assert.deepEqual(result.reviewed, { ops: 17, console: 26, legacy: 19, plugins: 3 });
  assert.equal(result.site.status, 'BLOCKED');
  assert.equal(result.releaseApproval, false);
});
for (const [reason, change] of Object.entries({
  'claim field work': d => { d.site.collection = 'passed'; },
  'substitute old pilot': d => { d.runs['single-service'] = d.runs['history-preview']; },
  'hide a failed benchmark': d => { d.runs['ops-perf'].status = 'passed'; },
  'drop a failed attempt': d => { d.runs['console-perf'].attempts.pop(); },
  'invent historical warm-ups': d => { d.runs['ops-perf'].attempts[0].nodeWarmupsPerSide = 3; },
  'omit measured warm-ups': d => { delete d.runs['ops-perf'].attempts.at(-1).nodeWarmupsPerSide; },
  'omit node metric': d => { delete d.runs['ops-perf'].attempts[1].p95.nodeColdStartMs; },
  'ignore a threshold': d => { d.runs['ops-perf'].attempts[0].failedGates = []; },
  'omit offline faults': d => { delete d.runs['local-faults']; },
  'omit the new matrix': d => { delete d.runs['history-browser']; },
  'missing route': d => { d.reviews.pop(); },
  'failed local replay': d => { d.runs.replay.status = 'failed'; },
  'truncated soak': d => { d.extended.samples.pop(); },
  'invented heap trend': d => { d.extended.trend.segments[2] = 0.2; },
  'residual views': d => { d.extended.samples[50].activeViews = 1; },
  'outstanding requests': d => { d.extended.samples[24].pending = 1; },
  'late result': d => { d.extended.samples[63].late = 1; },
  'shorter calendar': d => { d.extended.result.elapsed = 7199999; },
  'old candidate': d => { d.artifacts.runtime = d.previous; },
  'source drift': d => { d.sourceSha256 = 'a'.repeat(64); },
})) {
  test('rejects ' + reason, () => {
    const value = structuredClone(input);
    change(value);
    assert.throws(() => check(value));
  });
}
test('a bad middle segment cannot disappear in the overall trend', () => {
  const copy = structuredClone(input.extended);
  for (const sample of copy.samples.slice(35, 40)) sample.usedSize *= 2;
  copy.trend.segments[1] = 2 * (1 + copy.trend.segments[1]) - 1;
  assert.throws(() => verifyExtended(copy));
});
test('weak substitutes for browser and offline records fail', () => {
  assert.throws(() => verifyPreview([{ event: 'passed' }, { event: 'cleanup' }]));
  assert.throws(() => verifyReplay({ scope: 'OFFLINE_REPLAY', passed: true, recorded: { passed: true } }));
});
test('a partial local run cannot substitute for the isolated fault checks', () => {
  assert.throws(() => verifyLocalFaults({ cycle: [] }, input.kernel));
});

test('paired node timings require successful warm-ups and ordered browser timestamps', () => {
  const rows = () => Array.from({ length: 20 }, () => ({
    coldStartMs: 30, phases: { entryEndMs: 8, authStartMs: 9, authEndMs: 10, requestStartMs: 11, responseEndMs: 24 },
  }));
  const warm = () => [1, 2, 3].map(round => ({ round, ok: true }));
  const raw = {
    startedAt: '2026-12-27T08:00:00.000Z', generatedAt: '2026-12-27T08:03:00.000Z',
    nodeWarmups: { a: warm(), b: warm() }, nodeTransferSamples: { a: rows(), b: rows() },
  };
  verifyNodeTimings(raw, 3);
  assert.throws(() => verifyNodeTimings(raw, 0));
  raw.nodeWarmups.b[0].ok = false;
  assert.throws(() => verifyNodeTimings(raw, 3));
  raw.nodeWarmups.b = warm();
  raw.nodeTransferSamples.a[4].phases.authEndMs = 18;
  assert.throws(() => verifyNodeTimings(raw, 3));
});

function performanceFixture() {
  const html = '1'.repeat(64), main = '2'.repeat(64), catalog = '3'.repeat(64), css = '4'.repeat(64);
  const app = { html: { sha256: html }, files: [
    { name: 'assets/main.js', sha256: main },
    { name: 'assets/catalog.js', sha256: catalog },
    { name: 'assets/main.css', sha256: css },
  ] };
  // Identical app bytes still produce different trees under the two public prefixes.
  const runtime = { format: 'opsweave-zeus-bundle-v1', target: 'runtime',
    apps: { 'ops-web': app, 'platform-console': structuredClone(app) } };
  const digest = prefix => createHash('sha256').update(JSON.stringify({
    [prefix + '/assets/catalog.js']: catalog, [prefix + '/assets/main.css']: css,
    [prefix + '/assets/main.js']: main, [prefix + '/index.html']: html,
  })).digest('hex');
  const ops = { trees: { a: '8e060f85a56a2efb130ce3b212841ef35d9a2c41bb664049003d1c3516059665', b: digest('/app') } };
  const admin = { page: '/admin/overview',
    trees: { a: '3430c92ed622d0fd669d6704798a3f26c536db4a1651cfb6aeb5255e48b226a2', b: digest('/admin') } };
  return { runtime, ops, admin, history: { ...ops, page: 'observability/node/history' } };
}

test('performance samples must match P012, the candidate and the measured page', () => {
  const { runtime, ops, admin, history } = performanceFixture();
  for (const [id, raw] of [['ops-perf', ops], ['history-perf', history], ['console-perf', admin]]) {
    verifyPerformanceTrees(id, raw, runtime);
    const other = raw === admin ? ops : admin;
    for (const side of ['a', 'b']) {
      const trees = { ...raw.trees, [side]: other.trees[side] };
      assert.throws(() => verifyPerformanceTrees(id, { ...raw, trees }, runtime));
    }
    const swapped = { a: raw.trees.b, b: raw.trees.a };
    assert.throws(() => verifyPerformanceTrees(id, { ...raw, trees: swapped }, runtime));
  }
  assert.throws(() => verifyPerformanceTrees('ops-perf', history, runtime));
  assert.throws(() => verifyPerformanceTrees('history-perf', ops, runtime));
  assert.throws(() => verifyPerformanceTrees('console-perf', { ...admin, page: '/admin/nodes' }, runtime));
});

test('the candidate tree includes the HTML, styles and all scripts exactly once', () => {
  const { runtime, ops } = performanceFixture();
  runtime.apps['ops-web'].files.reverse();
  verifyPerformanceTrees('ops-perf', ops, runtime);
  for (const change of [
    app => { app.html.sha256 = '5'.repeat(64); },
    app => { app.files[0].sha256 = '6'.repeat(64); },
    app => { app.files.splice(1, 1); },
    app => { app.files[2].name = 'assets/renamed.js'; },
    app => { app.files.push(app.files[1]); },
  ]) {
    const copy = structuredClone(runtime);
    change(copy.apps['ops-web']);
    assert.throws(() => verifyPerformanceTrees('ops-perf', ops, copy));
  }
});

const candidate = JSON.parse(readFileSync(new URL('../../docs/design/ops-web-zeus/p345-c5-acceptance.json', import.meta.url)));
const checkCandidate = data => verifyLocal(data, inventory, candidate.productSha256, candidate.sourceSha256, 'C5');
const cli = (...args) => spawnSync(process.execPath,
  [fileURLToPath(new URL('./check-zeus-p345.mjs', import.meta.url)), ...args], { encoding: 'utf8' });

test('historical C5 accepts only the pinned local review and makes no current-source or field claim', () => {
  assert.deepEqual(historicalC5(), candidate);
  const other = fileURLToPath(new URL('../../docs/design/ops-web-zeus/p345-acceptance.json', import.meta.url));
  assert.throws(() => historicalC5(other), { code: 'ERR_ASSERTION', expected: c5Sha256 });
  const run = cli('--historical-c5');
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.candidate, 'historical · C5 · c92e7e3a');
  assert.equal(report.receiptSha256, c5Sha256);
  assert.equal(report.currentSources, false);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.site, { status: 'BLOCKED', collection: 'NOT_RUN', faultInjection: 'NOT_RUN' });
  assert.equal(report.releaseApproval, false);
  const invalidDir = cli('--historical-c5', '--evidence-dir', other);
  assert.equal(invalidDir.status, 1);
  assert.equal(invalidDir.stdout, '');
  assert.match(invalidDir.stderr, /isDirectory/);
  for (const key of ['productSha256', 'sourceSha256']) {
    assert.throws(() => checkCandidate({ ...candidate, [key]: 'f'.repeat(64) }));
  }
});

test('historical still reports both failed gates and cannot be combined with historical C5', () => {
  const run = cli('--historical');
  assert.equal(run.status, 1, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.candidate, 'historical · 0dd1237f');
  assert.equal(report.currentSources, false);
  assert.deepEqual(report.failed.sort(), ['console-perf', 'ops-perf']);
  for (const args of [['--historical', '--historical-c5'], ['--historical-c5', '--historical'],
    ['--historical-c5', '--historical-c5'], ['--historical-c5', '--evidence-dir']]) {
    const rejected = cli(...args);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.match(rejected.stderr, /ERR_ASSERTION/);
  }
});

test('C5 has its own evidence and cannot supersede the earlier failed measurements', () => {
  const result = checkCandidate(candidate);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.reviewed, check(input).reviewed);
  assert.equal(result.site.status, 'BLOCKED');
  assert.equal(result.releaseApproval, false);
  assert.throws(() => checkCandidate(input));
  assert.throws(() => check(candidate));
  const failed = structuredClone(candidate);
  const ops = failed.runs['ops-perf'];
  ops.attempts[0].p95.coldStartMs = [100, 111];
  ops.attempts[0].failedGates = ['coldStartMs'];
  assert.throws(() => checkCandidate(failed));
  ops.status = 'failed';
  assert.deepEqual(checkCandidate(failed).failed, ['ops-perf']);
});

for (const [reason, change] of Object.entries({
  'hide parent failures': d => { d.parentSha256 = 'f'.repeat(64); },
  'substitute the parent bundle': d => { d.artifacts.runtime = input.artifacts.runtime; },
  'different Node': d => { d.nodeSha256 = '1'.repeat(64); },
  'relabel the earlier database run': d => { d.runs['history-database'].at = d.runs.node.at; },
  'omit a comparison': d => { d.runs['console-perf'].attempts.pop(); },
  'missing node warmups': d => { d.runs['ops-perf'].attempts[0].nodeWarmupsPerSide = 0; },
  'invalid platform diagnostic': d => { d.runs['console-perf'].attempts[1].p95.firstOverviewToReadyMs[0] = null; },
  'wrong soak bundle': d => { d.lifetime.opsHtml = 'f'.repeat(64); },
  'same log twice': d => { d.extended.rawSha256 = d.lifetime.rawSha256; },
  'claim live collection': d => { d.site.collection = 'passed'; },
})) {
  test('C5 rejects ' + reason, () => {
    const value = structuredClone(candidate);
    change(value);
    assert.throws(() => checkCandidate(value));
  });
}

test('heap logs bind the complete raw series and measurement length to the tested UI', () => {
  for (const id of ['lifetime', 'extended']) {
    const data = candidate[id];
    const rounds = data.samples.length;
    const start = { utc: data.base.utc, full: true, stage: 'warmup', version: 'browser' };
    const measurement = { utc: data.base.utc, stage: 'measure', rounds, duration: rounds * 90000 };
    const rows = [start, data.base, measurement, ...data.samples, ...(data.trend ? [data.trend] : []), data.result];
    const raw = () => Buffer.from(rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    verifyHeapLog(id, data, raw(), data.opsHtml);
    assert.throws(() => verifyHeapLog(id, data, raw(), 'e'.repeat(64)));
    measurement.duration--;
    assert.throws(() => verifyHeapLog(id, data, raw(), data.opsHtml));
    measurement.duration++;
    rows.splice(5, 1);
    assert.throws(() => verifyHeapLog(id, data, raw(), data.opsHtml));
  }
});
