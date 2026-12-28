// Offline replay for one candidate. Input is an external directory containing
// bundle-{a,b}.json, six unmodified lifetime JSONLs, two unmodified private V8
// exports per suite, and runs.json with the recorded hashes and process exits.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySoak } from '../ci/check-zeus-development.mjs';
import { historicalC5, verifyExtended } from '../ci/check-zeus-p345.mjs';
import { performanceFailures } from '../ci/zeus-p012-perf.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const median = rows => rows.map(row => row.usedSize).sort((a, b) => a - b)[2];
const suites = ['ops-perf', 'console-perf', 'history-perf'];
const diagnostics = ['idle', 'node', 'plugin', 'mixed'];

export function replayLifetime(lines, mode, trial) {
  const [warmup, base, measure, ...rest] = lines;
  const extended = mode === 'extended';
  const full = mode === 'full' || extended;
  const rounds = extended ? 80 : 20;
  const plugins = full || mode === 'mixed' || mode === 'plugin';
  const nodes = full || mode === 'mixed' || mode === 'node';
  const result = rest.pop();
  const trend = extended ? rest.pop() : undefined;
  assert(full || diagnostics.includes(mode));
  for (const row of lines) assert.equal(new Date(row.utc).toISOString(), row.utc);
  assert.equal(warmup.stage, 'warmup');
  assert(typeof warmup.version === 'string' && warmup.version.length > 0);
  assert.equal(measure.stage, 'measure');
  assert.equal(measure.duration, rounds * 90000);
  assert.equal(measure.rounds, rounds);
  assert.equal(rest.length, rounds);
  assert.equal(result.stage, 'result');
  for (const row of [warmup, result]) {
    assert.equal(row.full, full);
    assert.equal(row.diagnostic, full ? undefined : mode);
  }
  assert.equal(result.switches, nodes ? rounds * 5 : 0);
  assert.equal(result.extensions, plugins ? rounds : 0);
  assert(Number.isFinite(result.elapsed) && result.elapsed >= measure.duration);
  assert(Date.parse(measure.utc) >= Date.parse(base.utc));
  assert(Date.parse(result.utc) >= Date.parse(rest.at(-1).utc));
  const samples = [base, ...rest];
  for (const [index, sample] of samples.entries()) {
    const mounts = 3 + (plugins ? index : 0);
    for (const key of ['mounted', 'blocked', 'aborted', 'detached']) assert.equal(sample[key], mounts, key);
    for (const key of ['roots', 'activeViews', 'late', 'pending', 'timers']) assert.equal(sample[key], 0, key);
    if (index > 0) {
      const lag = Date.parse(sample.utc) - Date.parse(measure.utc) - index * 90000;
      assert(lag >= 0 && lag < 90000, 'checkpoint cadence');
    }
    assert.equal(sample.reads, 2 * mounts);
    assert.equal(sample.documentsLoaded, 1);
    for (const key of ['jsEventListeners', 'documents', 'nodes', 'intervals']) {
      assert(Number.isSafeInteger(sample[key]) && sample[key] >= 0, key);
    }
    assert(sample.nodes > 0 && sample.documents > 0);
    assert.equal(sample.documents, base.documents);
    assert.equal(sample.intervals, base.intervals);
    assert(sample.jsEventListeners <= base.jsEventListeners);
    assert(Number.isSafeInteger(sample.usedSize) && sample.usedSize > 0);
    assert(Date.parse(sample.utc) > Date.parse(index ? samples[index - 1].utc : warmup.utc));
  }
  assert(Date.parse(rest.at(-1).utc) - Date.parse(base.utc) >= measure.duration);
  const first = median(rest.slice(0, 5)), last = median(rest.slice(-5));
  assert.equal(result.growth, last / first - 1);
  if (extended) {
    assert.equal(trend.stage, 'trend');
    assert(trend.utc >= rest.at(-1).utc && trend.utc <= result.utc);
    verifyExtended({ base, samples: rest, trend, result });
  } else if (full) verifySoak(result, base, rest);
  if (trial) {
    assert.equal(trial.started, warmup.utc);
    assert.equal(trial.ended, result.utc);
    assert.equal(trial.samples, rounds);
    assert.deepEqual(trial.segments, extended ? trend.segments : [result.growth]);
  }
  return { browser: warmup.version, start: measure.utc, end: result.utc, checkpoints: rounds,
    switches: result.switches, extensions: result.extensions, first, last, growth: result.growth,
    segments: trend?.segments, maxListeners: Math.max(...rest.map(row => row.jsEventListeners)),
    maxNodes: Math.max(...rest.map(row => row.nodes)) };
}

function tree(bundle, consoleOnly) {
  const app = bundle.apps[consoleOnly ? 'platform-console' : 'ops-web'];
  const prefix = consoleOnly ? '/admin/' : '/app/';
  const files = { [prefix + 'index.html']: app.html.sha256 };
  for (const file of app.files) files[prefix + file.name] = file.sha256;
  return sha(JSON.stringify(files, Object.keys(files).sort()));
}

function chartSegments(data, side) {
  const rows = data.samples.filter(row => !row.warmup && row.side === side);
  const p95 = read => rows.map(read).sort((a, b) => a - b)[18];
  return { clickToRequestMs: p95(r => r.requestMs - r.clickMs),
    requestToResponseMs: p95(r => r.responseEndMs - r.requestMs),
    clickToCommitMs: p95(r => r.chartCommitMs - r.clickMs) };
}

// Keep failures before collection separate from completed samples whose
// browser failed to close. Neither is a passing performance measurement.
export function replayAttempts(raw, ledger) {
  const memory = {};
  const { attempts, scope } = JSON.parse(raw('attempts.json', ledger.attemptsSha256));
  assert.equal(scope, 'LIFETIME_ATTEMPTS');
  const retries = [];
  const groups = new Set([...diagnostics.map(mode => 'diagnostic-' + mode), 'full', 'extended']);
  for (const record of attempts) assert(groups.has(record.mode));
  for (const group of groups) {
    const mode = group.replace(/^diagnostic-/, '');
    const trials = attempts.filter(record => record.mode === group);
    assert(trials.length);
    let ended = '';
    for (const [i, trial] of trials.entries()) {
      assert.equal(trial.trial, i + 1);
      assert.equal(trial.name, group + '-attempt-' + (i + 1));
      assert.equal(trial.state, trial.exit === 0 ? 'PASSED' : 'FAILED');
      assert.match(trial.logSha256, /^[a-f0-9]{64}$/);
      assert.match(trial.sourceLog, /^[a-z-]+\.[a-zA-Z0-9]+\/test\.log$/);
      assert(trial.sourceLog.startsWith(group + '.'));
      function replay() {
        assert.equal(trial.opsHtml, ledger[mode].opsHtml);
        assert.equal(dirname(dirname(trial.source)), dirname(trial.sourceLog));
        const lines = raw(trial.file, trial.sha256).trim().split('\n').map(line => JSON.parse(line));
        const summary = replayLifetime(lines, mode, trial);
        assert(trial.started > ended, 'overlapping retry');
        ended = trial.ended;
        return summary;
      }
      if (i === trials.length - 1) {
        assert.equal(trial.exit, 0);
        assert.equal(trial.sha256, ledger[mode].sha256);
        assert.equal(trial.file, mode + '.jsonl');
        assert.deepEqual(trial.issues, []);
        assert.equal(trial.retry, undefined);
        memory[mode] = replay();
        continue;
      }
      const attempt = { group, trial: i + 1, exit: trial.exit, retry: trial.retry, issues: trial.issues };
      if (trial.retry === 'USE_INSTALLED_VITE_OFFLINE') {
        assert.equal(trial.exit, 1);
        assert.deepEqual(trial.issues, ['VITE_RUNNER_ABORTED_BEFORE_BROWSER']);
        assert(!trial.file && !trial.samples);
      } else {
        if (trial.retry === 'REPEAT_FULL_COHORT') {
          assert(diagnostics.includes(mode) && trial.exit === 0 && trial.issues.length === 0);
        } else {
          assert.equal(trial.retry, 'RESTORE_TEMP_SPACE_SAME_CADENCE');
          assert.equal(trial.exit, 1);
          assert.deepEqual(trial.issues, ['ENOSPC_ON_BROWSER_CLOSE']);
        }
        assert.equal(trial.file, group + '-attempt-' + (i + 1) + '.jsonl');
        attempt.observationOnly = replay();
      }
      retries.push(attempt);
    }
  }
  return { history: { retries }, memory };
}

export function replayPerformance(directory, runtime) {
  const baseline = historicalC5();
  const pins = { a: baseline.artifacts.runtime, b: runtime };
  assert.match(runtime, /^[a-f0-9]{64}$/);
  assert.notEqual(pins.a, pins.b);
  const observed = new Set();
  function raw(name, hash) {
    const path = join(directory, name), stat = lstatSync(path);
    assert(stat.isFile() && stat.size > 0 && stat.size < 1024 * 1024);
    const bytes = readFileSync(path);
    assert.equal(sha(bytes), hash, name);
    assert(!observed.has(hash), 'duplicate input ' + name);
    observed.add(hash);
    return bytes.toString();
  }
  const a = JSON.parse(raw('bundle-a.json', pins.a)), b = JSON.parse(raw('bundle-b.json', pins.b));
  for (const bundle of [a, b]) {
    assert.equal(bundle.target, 'runtime');
    assert.equal(bundle.lockSha256, baseline.artifacts.frozenLock);
  }
  const manifest = join(directory, 'runs.json');
  assert(lstatSync(manifest).isFile() && lstatSync(manifest).size < 65536);
  const receipts = readFileSync(manifest);
  const ledger = JSON.parse(receipts);
  for (const mode of [...diagnostics, 'full', 'extended']) {
    const record = ledger[mode];
    assert.equal(record.exit, 0);
    assert.equal(record.opsHtml, (diagnostics.includes(mode) ? a : b).apps['ops-web'].html.sha256);
  }
  const { history, memory } = replayAttempts(raw, ledger);
  const browser = memory.full.browser;
  assert(Object.values(memory).every(run => run.browser === browser));
  const input = { kernel: baseline.kernel, previous: pins.a, artifacts: { runtime, frozenLock: a.lockSha256 } };
  const measurements = {};
  for (const id of suites) {
    const consoleOnly = id === 'console-perf';
    assert.equal(ledger[id].length, 2, id);
    let end = '';
    measurements[id] = ledger[id].map(({ sha256, exit }, i) => {
      const data = JSON.parse(raw(id + '-' + (i + 1) + '.json', sha256));
      assert.equal(data.browser, browser);
      assert.equal(data.node, b.node);
      assert.deepEqual(data.trees, { a: tree(a, consoleOnly), b: tree(b, consoleOnly) });
      assert(data.startedAt > end && data.generatedAt > data.startedAt);
      end = data.generatedAt;
      if (id === 'ops-perf') {
        for (const side of ['a', 'b']) assert.equal(data.nodeWarmups[side].length, 3);
      }
      const failures = performanceFailures(input, id, { ...data, pins, rawSha256: sha256 });
      assert.equal(exit, Number(failures.length > 0));
      const p95 = Object.fromEntries(Object.keys(data.metrics.a)
        .map(key => [key, [data.metrics.a[key].p95, data.metrics.b[key].p95]]));
      const chart = id === 'history-perf' ? ['a', 'b'].map(side => chartSegments(data, side)) : undefined;
      return { at: end, sha256, failures, p95, chart };
    });
  }
  const regressionPassed = Object.values(measurements).flat().every(run => !run.failures.length);
  const heapTargetMet = memory.full.last * 100 <= memory.full.first * 105;
  const chartTargetMet = measurements['history-perf'].every(run => run.p95.responseToChartCommitMs[1] <= 80);
  return { scope: 'local-development', pins, receiptsSha256: sha(receipts),
    regressionPassed, heapTargetMet, chartTargetMet, memory, measurements, history };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 4, 'node tests/acceptance/zeus-p678-performance.mjs RAW_DIR CANDIDATE_SHA256');
  const report = replayPerformance(process.argv[2], process.argv[3]);
  console.log(JSON.stringify(report, null, 2));
  if (!report.regressionPassed) process.exitCode = 1;
}
