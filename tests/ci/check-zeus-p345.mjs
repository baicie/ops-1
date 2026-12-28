// Verifies this local iteration only. Never accepts a site or release claim.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from './check-zeus-routes.mjs';
import { productDigest, verifyReceipt, verifyReviews, verifySoak } from './check-zeus-development.mjs';
import { performanceFailures } from './zeus-p012-perf.mjs';

const file = fileURLToPath(import.meta.url);
const root = resolve(dirname(file), '../..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const load = name => JSON.parse(readFileSync(join(root, 'docs/design/ops-web-zeus', name + '-acceptance.json')));
const previous = load('p012');
// Keep the failed first candidate and its larger measurement set reproducible.
// Each new bundle needs its own independent attempt history.
const parentSha256 = 'bdc74d96e7e53896052c5ad69b4e29590d4042350fa164e1ee7a2e708221e91c';
function parentReview() {
  return JSON.parse(artifact(join(root, 'docs/design/ops-web-zeus/p345-acceptance.json'), parentSha256));
}
// Historical C5 is a frozen local review. A later field run must bind its own
// source and runtime digests, even when it uses this same browser bundle.
export const c5Sha256 = '468d1cc5dbb0cc601359258460ac921bc9807175a1e7da1117374dc8f8712b1d';
export function historicalC5(path = join(root, 'docs/design/ops-web-zeus/p345-c5-acceptance.json')) {
  return JSON.parse(artifact(path, c5Sha256));
}
const excluded = new Set(['single-service', 'single-node', 'pilot-images']);
const local = [...Object.keys(previous.runs).filter(k => !excluded.has(k)),
  'history-preview', 'history-database', 'history-browser', 'extended', 'replay', 'local-faults'];
const localEvents = {
  session: 'passed', bookmarks: 'passed', actions: 'admin-actions-passed', cluster: 'passed',
  incidents: 'U2-local-accepted', handover: 'U2-handover-accepted', studio: 'passed', submit: 'passed',
  cancel: 'passed', plugins: 'U5-staged-accepted', workspace: 'passed', console: 'passed',
};
const median = rows => rows.map(row => row.usedSize).sort((a, b) => a - b)[2];
const growth = samples => median(samples.slice(-5)) / median(samples.slice(0, 5)) - 1;

export function sourceDigest() {
  const paths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
    'Cargo.lock', 'apps/kernel/src/ops_clusters', 'apps/node/src', 'contracts/cluster-observation-v1.md',
    'contracts/examples/cluster-observation-v1.json', 'contracts/schema/cluster-observation.v1.schema.json',
    'contracts/openapi/ops-clusters-v1.yaml', 'contracts/package-layout.md', 'contracts/http-incident-replay-v1.md',
    'tests/acceptance/cluster-observation-faults.py', 'tests/acceptance/cluster-observation-cycle.py',
    'tests/acceptance/http-incident-replay.*', 'tests/acceptance/cluster-observation-session.*',
    'tests/contract/check_cluster_observation.py', 'tests/contract/test_cluster_observation_check.py',
    'tests/ui/playwright.ops-zeus-fixtures.config.ts', 'tests/acceptance/zeus-local.py',
    'tests/acceptance/zeus-benchmark.py', 'tests/acceptance/zeus-baseline-benchmark.test.py',
    'tests/ui/ops-zeus-benchmark.spec.ts', 'tests/ui/console-zeus-benchmark.spec.ts',
    'tests/ui/ops-zeus-history-benchmark.spec.ts', 'tests/ui/console-zeus-management.spec.ts', 'tests/ui/console-zeus-studio.spec.ts',
    'tests/ui/ops-zeus-fixtures.spec.ts', 'tests/ui/cluster-observation.spec.ts', 'tests/ui/support/cluster-screen.ts',
    'tests/ui/support/cluster-first-results.mjs', 'tests/ui/cluster-history-preview.spec.ts', 'tests/ui/support/zeus-lifetime.ts'],
  { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean).sort();
  assert(paths.includes('apps/kernel/src/ops_clusters/history.rs'));
  return sha(JSON.stringify(paths.map(path => [path, sha(readFileSync(join(root, path)))])));
}

export function verifyExtended({ base, samples, trend, result }) {
  assert(result.full && result.switches === 400 && result.extensions === 80 && result.elapsed >= 7200000);
  assert.equal(samples.length, 80);
  let last = Date.parse(base.utc);
  for (const [i, row] of samples.entries()) {
    assert(Date.parse(row.utc) > last);
    last = Date.parse(row.utc);
    assert(Number.isSafeInteger(row.usedSize) && row.usedSize > 0);
    for (const key of ['roots', 'activeViews', 'late', 'pending', 'timers']) assert.equal(row[key], 0, key);
    for (const key of ['mounted', 'blocked', 'aborted', 'detached']) assert.equal(row[key], i + 4, key);
    assert.equal(row.documentsLoaded, 1);
    assert.equal(row.documents, base.documents);
    assert.equal(row.intervals, base.intervals);
    assert(row.jsEventListeners <= base.jsEventListeners);
  }
  assert(last - Date.parse(base.utc) >= 7200000);
  const segments = [0, 20, 40, 60].map(i => growth(samples.slice(i, i + 20)));
  assert.deepEqual(trend.segments, segments);
  assert(segments.every(v => v <= 0.10), 'half-hour heap growth');
  assert.equal(trend.cumulative, growth(samples));
  assert.equal(result.growth, trend.cumulative);
  return { segments, cumulative: trend.cumulative };
}

export function verifyReplay(data) {
  assert.equal(data.scope, 'OFFLINE_REPLAY');
  assert.equal(data.passed, true);
  const { recorded, simulated } = data;
  assert(recorded.passed && recorded.receiptVerified);
  assert.equal(recorded.receiptSha256, previous.runs['single-service'].sha256);
  assert.deepEqual(recorded.incidents, []);
  assert.deepEqual(recorded.steps.map(s => [s.seq, s.observedAt, s.occurredAt, s.code, s.actual]),
    previous.service.settled.map((row, i) => [row.seq, row.observedAt, row.occurredAt, row.code, previous.service.ui[i].alert]));
  assert.equal(Object.keys(simulated).length, 12);
  let count = 0;
  for (const group of Object.values(simulated)) {
    assert(group.passed && group.steps.length);
    assert.deepEqual(group.actual, group.expected);
    for (const step of group.steps) {
      assert(step.passed);
      assert.deepEqual(step.actual, step.expected);
      count++;
    }
  }
  assert.equal(count, 105);
}

export function verifyPreview(events) {
  const event = name => events.find(e => e.event === name);
  assert.equal(events.at(-1).event, 'cleanup');
  assert.equal(events.at(-2).event, 'passed');
  assert.equal(event('local-session').liveProbe, false);
  assert.equal(event('history-replay').shifted, true);
  assert.equal(event('history-replay').source, sha(readFileSync(join(root, 'docs/design/ops-web-zeus/p012-acceptance.json'))));
  assert.equal(event('history-cards').count, 4);
  assert.equal(event('history-cards').hours, 24);
  assert.equal(event('history-disabled').samplesRetained, 4);
  assert.equal(event('history-disabled').originalDetail, true);
  const reads = events.filter(e => e.event === 'history-verified');
  assert(reads.length >= 6);
  for (const e of reads) {
    assert.deepEqual(e.windows, [1, 6, 24]);
    assert.deepEqual(e.newestFirst, ['HTTP_OK', 'TIMEOUT', 'HTTP_STATUS', 'HTTP_OK']);
  }
  for (const [name, status] of [['session-rejected', 401], ['access-denied', 403],
    ['membership-denied', 404], ['cross-workspace-denied', 404]]) assert.equal(event(name).status, status);
  const delayed = events.filter(e => e.event === 'late-response');
  assert.deepEqual(delayed.map(e => e.boundary), ['workspace-change', 'session-change', 'remove-member']);
  assert(delayed.every(e => e.originalStatus === 200 && e.resurfaced === false));
  assert.equal(event('browser-passed').replacedResponses, 0);
}

export function verifyLocalFaults(suites, kernel) {
  assert.deepEqual(Object.keys(suites).sort(), ['capacity', 'cycle', 'faults', 'restore']);
  for (const events of Object.values(suites)) {
    assert.equal(events[0].kernel, kernel);
    assert.equal(events[0].transport, 'loopback-fixture');
    assert.equal(events.at(-1).event, 'complete');
    assert.equal(events.at(-1).privateResourcesRemoved, true);
    assert(!events.some(e => e.event === 'failed'));
  }
  const event = (suite, id) => suites[suite].find(e => e.event === id);
  const db = event('faults', 'D1-database');
  assert(db.seconds >= 35 && db.outageRpc === 0 && db.recoveredRpc === 1 && db.newEpoch);
  const ledger = event('faults', 'reconciled');
  assert.equal(ledger.slots, ledger.settled + ledger.discarded);
  assert(ledger.settled > 0 && ledger.discarded > 0 && ledger.duplicateSlots === 0);
  assert.equal(event('faults', 'D2-revoke').previousHttpPreserved, true);
  assert(suites.capacity.some(e => e.event === 'storage-check' && e.paused && e.protected));
  assert.equal(event('capacity', 'storage-recovered').expiredRemoved, 5001);
  const restored = event('restore', 'restored-reconciled');
  assert(restored.sourceUnchanged && restored.newHttp === 2);
  const closed = event('cycle', 'without-browser');
  assert(closed.seconds >= 120);
  assert.deepEqual(closed.hits, [5, 5, 5]);
  assert.equal(closed.diagnostic.status, 'DIAGNOSTIC_ONLY');
  const scenario = event('cycle', 'restored');
  assert.equal(scenario.disconnected, 'UNKNOWN');
  assert.equal(scenario.reconnected, 'UNKNOWN');
  assert.equal(scenario.fresh, 'HEALTHY');
}

// Each performance section includes the complete attempt history. A retry
// cannot remove a slower run or make a failed gate green.
export function performanceStatus(id, attempts, candidate) {
  const counts = { 'ops-perf': 5, 'console-perf': 3, 'history-perf': 3 };
  const required = {
    'ops-perf': ['coldStartMs', 'responseToCommitMs', 'jsBytesFleet', 'nodeColdStartMs', 'jsBytesNode'],
    'history-perf': ['responseToChartCommitMs'],
    'console-perf': ['coldStartMs', 'jsBytesConsole', 'gzipBodyBytes', 'firstOverviewWaitMs', 'firstOverviewToReadyMs'],
  };
  assert(Object.hasOwn(counts, id));
  assert.equal(attempts.length, candidate === 'C5' ? 2 : counts[id]);
  assert.equal(new Set(attempts.map(a => a.sha256)).size, attempts.length);
  let last = 0;
  for (const [i, attempt] of attempts.entries()) {
    if (id === 'ops-perf') assert.equal(attempt.nodeWarmupsPerSide, candidate !== 'C5' && i < 3 ? 0 : 3);
    assert.deepEqual(new Set(Object.keys(attempt.p95)), new Set(required[id]));
    const keys = id === 'console-perf' ? ['coldStartMs', 'jsBytesConsole'] : required[id];
    assert(hex.test(attempt.sha256) && Date.parse(attempt.at) > last);
    last = Date.parse(attempt.at);
    assert(required[id].every(key => attempt.p95[key]?.length === 2
      && attempt.p95[key].every(v => Number.isFinite(v) && v > 0)));
    assert.deepEqual(attempt.failedGates, keys.filter(key => {
      const [before, after] = attempt.p95[key];
      return after > 1.1 * before;
    }));
  }
  return attempts.some(a => a.failedGates.length) ? 'failed' : 'passed';
}

export function verifyNodeTimings(raw, count, includeAuthStart = true) {
  if (count === 0) {
    assert.equal(raw.nodeWarmups, undefined);
    return;
  }
  assert.equal(count, 3);
  // The first corrected run recorded auth completion only. Later samples
  // must account for the request start and the entire measurement interval.
  const timestamps = ['entryEndMs', 'authEndMs', 'requestStartMs', 'responseEndMs'];
  if (includeAuthStart) {
    assert.equal(new Date(raw.startedAt).toISOString(), raw.startedAt);
    assert(raw.startedAt < raw.generatedAt);
    timestamps.splice(1, 0, 'authStartMs');
  }
  const warmups = [1, 2, 3].map(round => ({ round, ok: true }));
  assert.deepEqual(raw.nodeWarmups, { a: warmups, b: warmups });
  for (const side of ['a', 'b']) {
    const samples = raw.nodeTransferSamples[side];
    assert.equal(samples.length, 20);
    for (const { phases, coldStartMs } of samples) {
      let last = 0;
      for (const key of timestamps) {
        const t = phases[key];
        assert(Number.isFinite(t) && t > 0 && t >= last && t <= coldStartMs, key);
        last = t;
      }
    }
  }
}

export function verifyLocal(input, inventory, product, source, candidate) {
  assert.equal(input.candidate, candidate);
  if (candidate !== undefined) {
    assert.equal(candidate, 'C5');
    const parent = parentReview();
    assert.equal(input.parentSha256, parentSha256);
    assert.equal(input.parentCommit, '0dd1237fc09dcf0a2998797cc5fc3264dfeabbda');
    assert.equal(input.artifacts.runtime, '3d10bd7718d138840424bc7249b888a7c5e196e97a1a9155974bc86228a23610');
    assert.equal(input.artifacts.platform, 'e4e4941ae9add2bd8a1910274669ace59f4eae7c107e409134cc16533fac926e');
    assert.equal(input.nodeSha256, 'f8b62f2b5ca3cbdf8d63dd75fedae37ac38e12248740f1157bab96ba2927d5a4');
    assert.equal(input.kernel, parent.kernel);
    const database = input.runs['history-database'];
    assert.equal(database.sha256, parent.runs['history-database'].sha256);
    assert.equal(database.at, parent.runs['history-database'].at);
    for (const run of [input.lifetime, input.extended]) {
      assert.equal(run.opsHtml, '367fad4248d764c0671ba2de8fa8099a44a916c9d43a98fb15a3d082c356347b');
      assert.match(run.rawSha256, hex);
    }
    assert.notEqual(input.lifetime.rawSha256, input.extended.rawSha256);
  }
  assert.equal(input.scope, 'isolated-development');
  assert.deepEqual(input.site, { status: 'BLOCKED', collection: 'NOT_RUN', faultInjection: 'NOT_RUN' });
  assert.equal(input.baseline, '243fe378b175ba7548dca0934ac22d756ddd56c4');
  assert.equal(input.previous, previous.artifacts.runtime);
  assert.equal(input.productSha256, product);
  assert.equal(input.sourceSha256, source);
  assert.equal(input.artifacts.baseSha, input.baseline);
  assert.equal(input.artifacts.frozenLock, previous.artifacts.frozenLock);
  assert.equal(input.artifacts.exactMatch, true);
  assert.deepEqual(input.artifacts.entries, previous.artifacts.entries);
  const pins = [input.previous, input.artifacts.runtime, input.artifacts.platform, input.kernel];
  assert(pins.every(p => hex.test(p)) && new Set(pins).size === pins.length);
  assert.deepEqual(new Set(Object.keys(input.runs)), new Set(local));
  for (const [id, run] of Object.entries(input.runs)) {
    assert.equal(run.status, id.endsWith('-perf') ? performanceStatus(id, run.attempts, candidate) : 'passed', id);
    assert(run.observed?.trim(), id);
    assert(hex.test(run.sha256) && Date.parse(run.at) > 0 && run.at.endsWith('Z'), id);
  }
  for (const old of previous.reviews) {
    const row = input.reviews.find(r => r.area === old.area && r.path === old.path);
    for (const id of old.checks.filter(k => !excluded.has(k))) assert(row?.checks.includes(id), old.path + ' ' + id);
    if (old.path.includes('clusters/:')) {
      for (const id of ['history-preview', 'history-browser', 'history-database', 'local-faults']) assert(row.checks.includes(id));
    }
    if (old.checks.includes('lifetime')) assert(row.checks.includes('extended'));
  }
  const reviewed = verifyReviews(inventory, input.reviews, new Set(local));
  const { result, base, samples } = input.lifetime;
  const halfHour = verifySoak(result, base, samples);
  const twoHours = verifyExtended(input.extended);
  const failed = local.filter(id => input.runs[id].status !== 'passed');
  return { reviewed, failed, halfHour, twoHours, site: input.site, releaseApproval: false };
}

function artifact(path, digest) {
  assert(lstatSync(path).isFile());
  const bytes = readFileSync(path);
  assert.equal(sha(bytes), digest, path);
  return bytes;
}

// Recomputed from the P012 runtime manifest pinned by previous.artifacts.runtime.
// The Ops and history measurements both load /app/. Only history exports a page.
const p012Trees = {
  'ops-web': '8e060f85a56a2efb130ce3b212841ef35d9a2c41bb664049003d1c3516059665',
  'platform-console': '3430c92ed622d0fd669d6704798a3f26c536db4a1651cfb6aeb5255e48b226a2',
};

// runtime must be the digest-verified candidate manifest, never a sample field.
export function verifyPerformanceTrees(id, raw, runtime) {
  assert(['ops-perf', 'history-perf', 'console-perf'].includes(id));
  const admin = id === 'console-perf';
  const app = admin ? 'platform-console' : 'ops-web';
  const prefix = admin ? '/admin/' : '/app/';
  assert.equal(raw.page, admin ? '/admin/overview' : id === 'history-perf' ? 'observability/node/history' : undefined);
  assert.equal(runtime.format, 'opsweave-zeus-bundle-v1');
  assert.equal(runtime.target, 'runtime');
  const { html, files } = runtime.apps[app];
  assert.match(html.sha256, hex);
  assert(Array.isArray(files) && files.length > 0);
  const paths = { [prefix + 'index.html']: html.sha256 };
  for (const { name, sha256 } of files) {
    assert.match(name, /^assets\/[a-zA-Z0-9._-]+$/);
    assert.match(sha256, hex);
    assert(!Object.hasOwn(paths, prefix + name), 'duplicate asset ' + name);
    paths[prefix + name] = sha256;
  }
  // Match zeus-rollback.py snapshot_records: sorted URL keys and compact JSON.
  const b = sha(JSON.stringify(paths, Object.keys(paths).sort()));
  assert.notEqual(b, p012Trees[app], 'candidate must differ from P012');
  assert.deepEqual(raw.trees, { a: p012Trees[app], b }, id + ' benchmark does not match its bundles');
}

// Match every recorded sample, including the start of measurement and segment
// boundaries. The short run and long run must have distinct raw inputs.
export function verifyHeapLog(id, data, raw, html) {
  assert(['lifetime', 'extended'].includes(id));
  const extended = id === 'extended';
  const rounds = extended ? 80 : 20;
  assert.equal(data.opsHtml, html);
  const rows = raw.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const [warmup, base, measurement] = rows;
  assert(warmup.stage === 'warmup' && warmup.full === true && warmup.version);
  assert.equal(measurement.stage, 'measure');
  assert.equal(measurement.rounds, rounds);
  assert.equal(measurement.duration, rounds * 90000);
  assert(Date.parse(warmup.utc) <= Date.parse(base.utc) && Date.parse(base.utc) <= Date.parse(measurement.utc));
  assert.equal(data.samples.length, rounds);
  assert.deepEqual(base, data.base);
  assert.deepEqual(rows.slice(3), [...data.samples, ...(extended ? [data.trend] : []), data.result]);
  assert.equal(data.result.stage, 'result');
  if (extended) assert.equal(data.trend.stage, 'trend');
}

export function audit(input, dir) {
  assert(lstatSync(dir).isDirectory());
  const bundle = mode => JSON.parse(artifact(
    join(dirname(dir), 'baseline', mode, 'zeus-bundle.json'), input.artifacts[mode]));
  const runtime = bundle('runtime');
  const platform = bundle('platform');
  assert.deepEqual(runtime.issues, []);
  assert.deepEqual(platform.issues, []);
  assert.deepEqual(runtime.apps['platform-console'], platform.apps['platform-console']);
  const html = Object.fromEntries(Object.entries(runtime.apps).map(([name, app]) => [name, app.html.sha256]));
  for (const report of [runtime, platform]) {
    assert.equal(report.lockSha256, input.artifacts.frozenLock);
    for (const [app, descriptor] of Object.entries(report.apps)) {
      const base = join(dirname(dir), 'baseline', report.target, app);
      artifact(join(base, 'index.html'), descriptor.html.sha256);
      for (const entry of descriptor.files) {
        assert.match(entry.name, /^assets\/[a-zA-Z0-9._-]+$/);
        artifact(join(base, entry.name), entry.sha256);
      }
    }
  }
  for (const [id, row] of Object.entries(input.runs)) {
    const data = JSON.parse(artifact(join(dir, id + '.json'), row.sha256));
    if (input.candidate === 'C5' && (id === 'lifetime' || id === 'extended')) {
      const filename = id === 'extended' ? 'extended-heap.jsonl' : 'full-heap.jsonl';
      const raw = artifact(join(dirname(dir), 'observations', filename), data.rawSha256);
      verifyHeapLog(id, data, raw, html['ops-web']);
    }
    if (id in localEvents) {
      assert.equal(data.exitCode, 0);
      assert.equal(data.baseSha, input.baseline);
      assert.equal(data.kernelSha256, input.kernel);
      assert.equal(data.reportSha256, input.artifacts.runtime);
      assert.deepEqual(data.html, html);
      assert.equal(data.events.at(-1).event, localEvents[id]);
    }
    if (id.endsWith('-perf')) {
      assert.deepEqual(data.attempts, row.attempts);
      for (const [i, trial] of data.attempts.entries()) {
        const raw = JSON.parse(artifact(join(dir, id + '-' + (i + 1) + '.raw.json'), trial.sha256));
        verifyPerformanceTrees(id, raw, runtime);
        const pins = { a: input.previous, b: input.artifacts.runtime };
        assert.deepEqual(performanceFailures(input, id, { ...raw, rawSha256: trial.sha256, pins }),
          trial.failedGates);
        assert.equal(raw.generatedAt, trial.at);
        if (id === 'ops-perf') verifyNodeTimings(raw, trial.nodeWarmupsPerSide, input.candidate === 'C5' || i >= 4);
        const p95 = Object.fromEntries(Object.keys(raw.metrics.a).map(key =>
          [key, [raw.metrics.a[key].p95, raw.metrics.b[key].p95]]));
        assert.deepEqual(p95, trial.p95);
      }
    } else if (id === 'unit') {
      assert.equal(Object.keys(data).length, 7);
      assert(Object.values(data).every(r => r.passed > 0 && r.files > 0 && hex.test(r.reportSha256)));
      assert(Object.values(data).reduce((n, r) => n + r.passed, 0) === 1157);
    } else if (id === 'history-browser') {
      assert.equal(data.cases.length, 18);
      assert(data.cases.every(c => c.file === 'cluster-history-preview.spec.ts' && c.result === 'passed'));
      assert.equal(new Set(data.cases.map(c => c.test)).size, 18);
    } else if (id === 'history-preview') {
      assert.equal(data.events[0].kernel, input.kernel);
      assert.equal(data.events[0].opsHtml, html['ops-web']);
      assert.equal(data.events[0].consoleHtml, html['platform-console']);
      verifyPreview(data.events);
      for (let i = 1; i <= 4; i++) {
        const name = 'sample-' + i + '.png';
        const png = artifact(join(dirname(dir), 'cards', name), data.cards[name]);
        assert(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0);
      }
    } else if (id === 'history-database') {
      assert.deepEqual(data.eligiblePages, [100, 19]);
      assert.deepEqual(data.passedPerRun, [8, 8]);
      assert.deepEqual(data.environmentOptIn, [false, true]);
      assert(data.localCleanup);
    } else if (id === 'local-faults') {
      if (input.candidate === 'C5') {
        const outage = data.faults.find(e => e.event === 'database-down');
        assert(outage.plannedSeconds >= 35, 'do not count startup time toward the minimum outage');
      }
      verifyLocalFaults(data, input.kernel);
    } else if (id === 'replay') {
      verifyReplay(data);
      assert.equal(data.fixturesSha256, sha(readFileSync(join(root, 'tests/acceptance/http-incident-replay.json'))));
    } else if (id === 'extended') {
      assert.deepEqual(input.extended, data);
    } else if (id === 'visual') {
      const images = join(dirname(dir), 'shots');
      assert(lstatSync(images).isDirectory());
      for (const view of ['fleet', 'overview', 'history', 'node', 'access', 'editor', 'data-catalog',
        'data-integration', 'hello-ops']) for (const width of [390, 1024, 1440]) {
        for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
          const name = [view, width, theme, lang].join('-') + '.png';
          const png = artifact(join(images, name), data.images[name]);
          assert.equal(png.readUInt32BE(16), width);
        }
      }
    } else {
      verifyReceipt(input, id, data);
      if (id === 'plugin-lifecycle') {
        assert.equal(data.events[0].adapter, 'dev-only-protocol-fixture-no-oci');
        assert.equal(data.events[0].oci, false);
        assert.equal(data.events.at(-1).releaseApproval, false);
        assert.equal(data.events.at(-1).cleanup, true);
      }
      if (id === 'node' || id === 'worker') {
        assert.equal(data.part, id);
        if (input.candidate === 'C5') assert.equal(data.events[0].node, input.nodeSha256);
        assert.equal(data.events[0].baseline, input.artifacts.runtime);
        assert.equal(data.events.at(-1).oci, false);
      }
      if (['runtime-recovery', 'platform-recovery', 'node', 'worker', 'plugin-ui'].includes(id)) {
        const expected = id === 'platform-recovery' ? input.artifacts.platform : input.artifacts.runtime;
        const manifests = data.events.filter(e => e.event === 'baseline-snapshot');
        assert(manifests.length && manifests.every(e => e.reportSha256 === expected));
      }
      if (data.events) {
        assert(data.events.length > 0);
        for (const e of data.events) if (e.kernel && id !== 'platform-recovery') assert.equal(e.kernel, input.kernel);
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  const args = process.argv.slice(2);
  const parent = args[0] === '--historical';
  const archivedC5 = args[0] === '--historical-c5';
  const historical = parent || archivedC5;
  if (historical) args.shift();
  const [option, directory] = args;
  assert(!args.length || (args.length === 2 && option === '--evidence-dir' && directory));
  const input = parent ? parentReview() : archivedC5 ? historicalC5() : load('p345-c5');
  assert.equal(input.artifacts.frozenLock, sha(readFileSync(join(root, 'pnpm-lock.yaml'))));
  const report = historical
    ? verifyLocal(input, inspect(), input.productSha256, input.sourceSha256, parent ? undefined : 'C5')
    : verifyLocal(input, inspect(), productDigest(), sourceDigest(), 'C5');
  report.candidate = parent ? 'historical · 0dd1237f' : archivedC5 ? 'historical · C5 · c92e7e3a' : 'C5';
  report.currentSources = !historical;
  if (archivedC5) report.receiptSha256 = c5Sha256;
  if (directory) {
    audit(input, resolve(directory));
    report.privateReceipts = Object.keys(input.runs).length;
  }
  console.log(JSON.stringify(report, null, 2));
  // A successful integrity audit never overrides the outcome of the measurements.
  if (report.failed.length) process.exitCode = 1;
}
