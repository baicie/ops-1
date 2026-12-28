// An exclusive rerun never changes the result of the earlier concurrent run.
// Compare original starts, unmodified raw data, exit files and the fixed plan.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const planPin = '01370fbaf74aa48192545c366bb4d950d92dd9fd6c20bbbe130f0cb86995264e';
export const rejectedPin = 'a429b66e5fa9ffec5b50604a5c85b4269b9845fdd0cde2c35e38ea1b8fe4bc31';
const priorFiles = 'd3f1788e7e75b631120378cddd729b6137eafe944547afb751c0c2da291db131';
const isolatedFiles = 'ffbd88951541e452928bc4c3c10186a79595e6adef617e97e3ef85f36235042c';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const suites = ['history-perf', 'console-perf', 'ops-perf'];
const kinds = ['history-benchmark', 'console-benchmark', 'benchmark'];
const earliest = '2026-12-27T18:19:30.000Z';

function utc(value) {
  assert.equal(new Date(value).toISOString(), value);
  return Date.parse(value);
}

function read(path, pin) {
  const file = lstatSync(path);
  assert(file.isFile() && file.size > 0 && file.size < 32 * 1024 * 1024);
  const data = readFileSync(path);
  assert.equal(digest(data), pin);
  return data;
}

export function checkWindow({ isolation, concurrent, performance }) {
  assert.equal(isolation.scope, 'isolated-c9-repeat');
  assert.equal(isolation.planSha256, planPin);
  assert.equal(concurrent.scope, 'rejected-performance');
  assert.equal(concurrent.regressionPassed, false);
  assert.equal(concurrent.memory, 'SEPARATE_LIFETIME_LEDGER');
  assert.deepEqual(concurrent.pins, performance.pins);
  assert.deepEqual(isolation.pins, performance.pins);
  assert.equal(isolation.soak.exit, 0);
  assert(utc(isolation.soak.ended) >= utc(performance.memory.extended.end));
  assert.equal(isolation.runs.length, 6);
  const all = new Set();
  for (const suite of suites) for (const run of concurrent.measurements[suite]) {
    assert(!all.has(run.sha256));
    all.add(run.sha256);
    assert(utc(run.at) < utc(performance.memory.extended.end));
  }
  assert.equal(all.size, 6);
  let next = Math.max(utc(earliest), utc(isolation.soak.ended) + 120000);
  for (const [i, run] of isolation.runs.entries()) {
    const round = i < 3 ? 1 : 2;
    const suite = suites[i % 3];
    assert.deepEqual([run.round, run.suite, run.kind, run.exit], [round, suite, kinds[i % 3], 0]);
    const tag = suite + '-' + round;
    assert.deepEqual([run.file, run.log, run.rc], [tag + '.json', tag + '.log', tag + '.rc']);
    const measured = performance.measurements[suite][round - 1];
    assert.equal(measured.sha256, run.sha256);
    assert(!all.has(run.sha256), 'previous or duplicate sample');
    all.add(run.sha256);
    assert(utc(run.started) >= next, 'insufficient time between measurements');
    assert(utc(run.started) < utc(measured.at) && utc(measured.at) <= utc(run.ended));
    next = utc(run.ended) + (i === 2 ? 120000 : 60000);
  }
}

function checkArchive(directory, manifestHash) {
  const manifest = JSON.parse(read(join(directory, 'manifest.json'), manifestHash));
  for (const [file, pin] of Object.entries(manifest)) {
    assert(/^[a-z0-9.-]+$/.test(file) && !file.includes('..'));
    read(join(directory, file), pin);
  }
  return manifest;
}

export function auditWindow(review, dir, root) {
  checkWindow(review);
  const { isolation, concurrent } = review;
  const previous = join(dir, 'concurrent');
  const local = join(dir, 'performance');
  checkArchive(previous, priorFiles);
  const manifest = checkArchive(local, isolatedFiles);
  assert.equal(manifest['runs.json'], review.performance.receiptsSha256);
  assert.deepEqual(JSON.parse(read(join(local, 'isolation.json'), manifest['isolation.json'])), isolation);
  assert.deepEqual(JSON.parse(read(join(local, 'summary.json'), manifest['summary.json'])), review.performance);
  for (const key of [...Object.keys(review.performance.memory), 'summary']) {
    assert.equal(manifest[key + '.rc'], digest('0\n'));
  }
  assert.deepEqual(JSON.parse(read(join(previous, 'rejected.json'), rejectedPin)), concurrent);
  const plan = JSON.parse(read(join(local, 'isolation-plan.json'), planPin));
  assert.equal(plan.scope, isolation.scope);
  assert.equal(plan.earliestStart, earliest);
  assert(utc(plan.frozenAt) < utc(review.performance.memory.extended.end));
  assert.equal(plan.priorRejectedSha256, rejectedPin);
  assert.deepEqual(plan.pins, isolation.pins);
  assert.equal(plan.kernel, review.kernel);
  assert.deepEqual(plan.order, kinds);
  assert.deepEqual([plan.rounds, plan.warmupsPerSide, plan.measuredPerSide, plan.repeatLimit, plan.concurrency],
    [2, 3, 20, 1, 1]);
  assert.deepEqual([plan.requiredSoakExit, plan.minimumAfterSoakSeconds, plan.minimumBetweenSuitesSeconds,
    plan.minimumBetweenRoundsSeconds, plan.loadIntervalSeconds], [0, 120, 60, 120, 10]);
  for (const [file, pin] of Object.entries(plan.inputs)) read(join(root, file), pin);
  read(join(local, 'extended.jsonl'), isolation.soak.sha256);
  const loads = read(join(local, 'load.jsonl'), isolation.loadSha256).toString().trim().split('\n').map(JSON.parse);
  const start = utc(isolation.runs[0].started), end = utc(isolation.runs.at(-1).ended);
  const interval = plan.loadIntervalSeconds * 1000;
  assert.equal(loads.length, Math.ceil((end - start) / interval));
  for (const [i, sample] of loads.entries()) {
    const time = utc(sample.utc);
    const active = isolation.runs.find(r => utc(r.started) <= time && time <= utc(r.ended));
    assert.equal(sample.suite, active?.suite ?? 'rest');
    assert.equal(sample.round, time <= utc(isolation.runs[2].ended) ? 1 : 2);
    assert(time >= start && time <= end);
    assert(Number.isFinite(sample.load1m) && sample.load1m >= 0 && Number.isInteger(sample.freeMiB));
    if (i) assert(time > utc(loads[i - 1].utc));
  }
  for (const item of isolation.runs) {
    assert(loads.some(s => s.round === item.round && s.suite === item.suite && s.utc >= item.started && s.utc <= item.ended));
    const raw = JSON.parse(read(join(local, item.file), item.sha256));
    assert(utc(raw.startedAt) >= utc(item.started) && utc(raw.generatedAt) <= utc(item.ended));
    read(join(local, item.log), item.logSha256);
    read(join(local, item.rc), digest('0\n'));
  }
}
