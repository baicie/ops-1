// Local evidence only. Never starts a server, deploys a bundle or approves a release.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayLifetime, replayPerformance } from '../acceptance/zeus-p678-performance.mjs';
import { readSignedSet, signedSetSha256 } from './check-p6-signed-set.mjs';
import { siteFile, siteSha256, verifySite } from './check-p678-site.mjs';
import { readUpgrade, upgradeSha256, verifyUpgrade } from './check-p8-upgrade.mjs';
import { productDigest, verifyReviews } from './check-zeus-development.mjs';
import { audit, c5Sha256, historicalC5, sourceDigest, verifyNodeTimings } from './check-zeus-p345.mjs';
import { inspect } from './check-zeus-routes.mjs';
import { isEntryPoint } from './lib/is-entry-point.mjs';
import { auditWindow, checkWindow } from './zeus-p678-window.mjs';
import { performanceFailures } from './zeus-p012-perf.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const design = join(root, 'docs/design/ops-web-zeus');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const c5 = historicalC5();
const rejected = 'add43bf6eba783de30b722e88cc9315aa729f788a06a38985c8685ac7cce98bf';
const suites = ['ops-perf', 'console-perf', 'history-perf'];
const previous = c5.artifacts.runtime;
const performanceRuns = ['lifetime', 'extended', ...suites];
const receiptSha256 = '2ca5d0a438594f743b740443ebabf9e548b501ac624afb64d67dfaa0e2dec7c7';
const base = '677ebfba4e490c5d103f874518268edcb3c0c25a';

function checked(path, pin) {
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.size > 0 && stat.size < 32 * 1024 * 1024);
  const bytes = readFileSync(path);
  assert.equal(digest(bytes), pin, path);
  return bytes;
}

export function readReview() {
  return JSON.parse(checked(join(design, 'p678-acceptance.json'), receiptSha256));
}

export function sourcePins() {
  const sources = ['zeus-p678-performance.mjs', 'zeus-baseline-runtime.py', 'zeus-baseline-runtime.cjs', 'zeus-baseline-plugins.py',
    'zeus-rollback.py', 'zeus-baseline-plugin-ui.py', 'zeus-baseline-recovery.py', 'p3-history-audit.py',
    'p3-history-preview.mjs', 'p3-history-replay.py', 'p3-history-preview.py',
    'p6-site.py', 'p7-data.py', 'p7-browser.cjs', 'p8-history-database.py'];
  return { product: productDigest(), coverage: sourceDigest(),
    acceptance: digest(JSON.stringify(sources.map(name =>
      [name, digest(readFileSync(join(root, 'tests/acceptance', name)))]))) };
}

function verifyMeasurements(measurements, candidate) {
  assert.deepEqual(Object.keys(measurements).sort(), [...suites].sort());
  const seen = new Set();
  const failureList = [];
  for (const id of suites) {
    const rounds = measurements[id];
    assert.equal(rounds.length, 2);
    assert(rounds[0].at < rounds[1].at);
    for (const [i, trial] of rounds.entries()) {
      assert.equal(new Date(trial.at).toISOString(), trial.at);
      assert.match(trial.sha256, hex);
      assert(!seen.has(trial.sha256));
      seen.add(trial.sha256);
      const fields = id === 'ops-perf'
        ? ['coldStartMs', 'responseToCommitMs', 'jsBytesFleet', 'nodeColdStartMs', 'jsBytesNode']
        : id === 'console-perf' ? ['coldStartMs', 'jsBytesConsole'] : ['responseToChartCommitMs'];
      const failures = fields.filter(field => {
        const pair = trial.p95[field];
        assert(pair.length === 2 && pair.every(n => Number.isFinite(n) && n > 0));
        return pair[1] > 1.1 * pair[0];
      });
      assert.deepEqual(trial.failures, failures);
      if (candidate !== 'C9') assert.equal(trial.exit, Number(failures.length > 0));
      if (failures.length) failureList.push([id, i, failures]);
    }
  }
  const expected = {
    C6: [['history-perf', 1, ['responseToChartCommitMs']]],
    C8: [['ops-perf', 0, ['nodeColdStartMs']], ['ops-perf', 1, ['responseToCommitMs']], ['console-perf', 1, ['coldStartMs']]],
    concurrent: [['ops-perf', 1, ['coldStartMs']]],
    C9: [],
  };
  assert.deepEqual(failureList, expected[candidate]);
}

export function verifyPerformanceReport(review) {
  const { performance: report, c6, artifacts, runs } = review;
  assert.equal(c6.runtime, rejected);
  assert.equal(c6.scope, 'rejected-development-candidate');
  assert.equal(c6.preflight.length, 6);
  assert(c6.preflight.every(row => row.exit === 1 && hex.test(row.sha256)));
  assert.equal(c6.soaks.length, 3);
  assert.deepEqual(c6.soaks.map(r => r.exit), [1, 1, 1]);
  assert.deepEqual(c6.soaks.map(r => r.issues), [['ENOSPC'], ['ENOSPC'], ['ENOSPC', 'HALF_HOUR_LIMIT']]);
  assert.deepEqual(c6.soaks.map(r => r.samples), [20, 80, 80]);
  assert(c6.soaks[2].segments[0] > 0.10 && c6.soaks[2].stage === 'trend');
  assert.deepEqual(c6.soaks.map(row => row.mode), ['full', 'extended', 'extended']);
  verifyMeasurements(c6.measurements, 'C6');
  const { c7 } = review;
  assert.equal(c7.scope, 'rejected-development-candidate');
  assert.equal(c7.runtime, 'e624a76fddbab9c72d191500079ea6b2debdb26e850394375633539bda326f10');
  assert.equal(c7.measurements, 'NOT_RUN');
  for (const [run, n] of [[c7.full, 20], [c7.extended, 80]]) {
    assert.equal(run.exit, 1);
    assert.equal(run.expected, n);
    assert.equal(run.state, n === 20 ? 'HEAP_CEILING_FAILED' : 'INCOMPLETE_TIMEOUT');
    assert.equal(run.samples, n === 20 ? 20 : 58);
    assert.equal(run.segments.length, Math.floor(run.samples / 20));
    assert(run.segments[0] > 0.10);
  }
  assert.equal(report.scope, 'local-development');
  assert.deepEqual(report.pins, { a: previous, b: artifacts.runtime });
  const { c8, componentCheck } = review;
  assert.equal(c8.scope, 'rejected-development-candidate');
  assert.equal(c8.candidate, 'C8');
  assert.equal(c8.artifacts.runtime, '245e3efe3608fd925aaef0f2b8fbebd2cf7df27e0afe98fd21ae8a58c1e97b66');
  assert.equal(c8.artifacts.platform, artifacts.platform);
  assert.deepEqual(c8.artifacts.entries, artifacts.entries);
  assert.equal(c8.statusSha256, '40e203424aefbf307bf868396b0d4203541c9d503b15776a896189f437ed7730');
  assert.equal(c8.notRun.sessions.length, 12);
  assert.deepEqual(c8.notRun.beforePlatformRecovery, ['cross-platform', 'recovery', 'slim', 'preview']);
  assert.equal(c8.performance.scope, 'rejected-performance');
  assert.equal(c8.performance.regressionPassed, false);
  const partial = c8.performance.memory;
  assert.deepEqual([partial.full.exit, partial.full.completed, partial.full.samples], [0, true, 20]);
  assert.deepEqual([partial.extended.exit, partial.extended.completed, partial.extended.samples, partial.extended.growth],
    [1, false, 42, null]);
  assert.deepEqual(c8.performance.pins, { a: previous, b: c8.artifacts.runtime });
  verifyMeasurements(c8.performance.measurements, 'C8');
  assert.deepEqual([componentCheck.from, componentCheck.to, componentCheck.platformAndPluginsIdentical,
    componentCheck.runtimeBrowserSurface], ['C8', 'C9', true, 'platform-console']);
  for (const pin of ['comparisonSha256', 'beforeSha256', 'afterSha256', 'overlapBefore', 'overlapAfter']) assert.match(componentCheck[pin], hex);
  assert.equal(new Set([previous, rejected, c7.runtime, c8.artifacts.runtime, artifacts.runtime]).size, 5);
  verifyMeasurements(review.concurrent.measurements, 'concurrent');
  verifyMeasurements(report.measurements, 'C9');
  checkWindow(review);
  assert.equal(report.regressionPassed, true);
  for (const id of suites) assert.equal(runs[id].sha256, digest(JSON.stringify(report.measurements[id])));
  const { full, extended } = report.memory;
  const modes = ['idle', 'node', 'plugin', 'mixed', 'full', 'extended'];
  assert.deepEqual(Object.keys(report.memory).sort(), modes.sort());
  for (const [mode, result] of Object.entries(report.memory)) {
    const count = mode === 'extended' ? 80 : 20;
    assert.equal(result.checkpoints, count);
    assert(Date.parse(result.end) - Date.parse(result.start) >= count * 90000);
    assert.equal(result.switches, ['idle', 'plugin'].includes(mode) ? 0 : 5 * count);
    assert.equal(result.extensions, ['idle', 'node'].includes(mode) ? 0 : count);
    assert.equal(result.browser, full.browser);
    assert(result.first > 0 && result.last > 0);
    assert.equal(result.growth, result.last / result.first - 1);
  }
  assert(full.start !== extended.start && full.end !== extended.end);
  assert(full.last * 10 <= full.first * 11);
  assert.equal(extended.segments.length, 4);
  assert(extended.segments.every(v => Number.isFinite(v) && v > -1 && v <= 0.10));
  assert.equal(report.heapTargetMet, full.last * 100 <= full.first * 105);
  assert.equal(report.chartTargetMet, report.measurements['history-perf']
    .every(row => row.p95.responseToChartCommitMs[1] <= 80));
  assert.equal(runs.lifetime.sha256, digest(JSON.stringify(full)));
  assert.equal(runs.extended.sha256, digest(JSON.stringify(extended)));
}

// The integration branch changed the cgroup CPU parser, the fleet's empty
// state, incident creation, timeline, node return link and Studio sizing. Measurements
// belong to the original product and Node. Pin both ends of this transition.
const c9Product = '3fa5e4ded7dc131cc79f8f3d02c4a74bb392c76b523a255164d54b905f31ab68';
const integrationProduct = '732e83868f078024aca0dae443822c33b57585f8dab2605a6962c11f3125c2bf';
const c9Coverage = '3dcdecbd0d888722a62f0d11faf083c227f069556e80159077b49c1ba6c52f45';
const integrationCoverage = '3cd05d98c95c76f59312e1e849be2bfab42ae7abe7605c87837fe10e9ad5c4e0';

export function verifyReview(review, inventory, sources, { historical = false } = {}) {
  assert.equal(review.baseline, base);
  assert.equal(review.scope, 'isolated-development');
  assert.equal(review.releaseApproval, false);
  assert.equal(review.parentSha256, c5Sha256);
  assert.equal(review.previous, previous);
  assert.equal(review.kernel, c5.kernel);
  assert.equal(review.platformKernel, '7274cf6f6291eaed49220e9bec220eebe3bb0add06c28c3767de2bc01dd1d454');
  assert.equal(review.siteSha256, siteSha256);
  assert.equal(review.upgradeSha256, upgradeSha256);
  if (historical) {
    assert.equal(sources.coverage, integrationCoverage, 'unreviewed change after C9');
    assert.equal(sources.product, integrationProduct, 'unreviewed UI change after C9');
    assert.deepEqual(review.sources, { ...sources, product: c9Product, coverage: c9Coverage });
  } else {
    assert.deepEqual(review.sources, sources, 'use --historical-c9 for the original isolated review');
  }
  const { runs, artifacts, reviews } = review;
  assert.equal(artifacts.baseSha, base);
  assert.equal(artifacts.exactMatch, true);
  assert.equal(artifacts.frozenLock, digest(readFileSync(join(root, 'pnpm-lock.yaml'))));
  assert.match(artifacts.platform, hex);
  assert.notEqual(artifacts.platform, c5.artifacts.platform);
  assert.deepEqual(Object.keys(review.transitions).sort(), ['platform', 'runtime']);
  for (const [mode, row] of Object.entries(review.transitions)) {
    assert.match(row.sha256, hex);
    assert.equal(row.exitCode, 0);
    assert.equal(row.at, row.terminal.at);
    assert.equal(row.terminal.event, 'passed');
    assert.equal(row.terminal.oldTabs, mode === 'runtime' ? 4 : 2);
  }
  const { businessWrites, droppedReplies, automaticResubmissions } = review.transitions.runtime.terminal;
  assert.deepEqual([businessWrites, droppedReplies, automaticResubmissions], [2, 1, 0]);
  assert.equal(review.sessionDriver.worktreeModified, false);
  assert.deepEqual(review.sessionDriver.prior.map(r => [r.exitCode, r.passed]), [[1, 7], [1, 7]]);
  assert(review.sessionDriver.prior[1].at < runs.session.at);
  assert.equal(review.sessionDriver.specSha256, digest(readFileSync(join(root, 'tests/ui/ops-zeus-session.spec.ts'))));
  const { firstBuild, binary, runs: kernelRuns } = review.kernelTests;
  assert.match(binary, hex);
  assert.match(firstBuild.logSha256, hex);
  assert.equal(firstBuild.status, 'ABORTED_BEFORE_TESTS');
  assert.deepEqual(kernelRuns.map(e => [e.optIn, e.transport, e.passed, e.exit, e.removed]), [
    [false, 'private-unix-socket', 8, 0, true], [true, 'private-unix-socket', 8, 0, true],
  ]);
  assert(kernelRuns[0].at < kernelRuns[1].at);
  assert.match(review.diagnostics.profilesSha256, hex);
  assert.match(review.diagnostics.phasesSha256, hex);
  verifyEngine(review.engine);
  verifyWrites(review);
  assert.deepEqual(artifacts.entries, c5.artifacts.entries);
  assert.equal(review.unitCount, 1162);
  assert.equal(review.candidate, 'C9');
  assert.match(artifacts.runtime, hex);
  assert.match(review.nodeSha256, hex);
  const history = JSON.parse(checked(join(design, 'p678-history-acceptance.json'), review.historySha256));
  assert.equal(history.candidate, review.candidate);
  assert.equal(history.bundleSha256, artifacts.runtime);
  assert.equal(history.releaseApproval, false);
  assert.equal(history.liveProbe, false);
  assert.equal(history.inputs.kernel, review.kernel);
  assert.deepEqual(Object.keys(runs).sort(), Object.keys(c5.runs).sort());
  for (const [id, row] of Object.entries(runs)) {
    assert.match(row.sha256, hex);
    assert.equal(row.status, 'passed', id);
    assert(row.observed.trim());
    assert(row.at.endsWith('Z') && Date.parse(row.at) > 0);
    assert.notEqual(row.sha256, c5.runs[id].sha256, 'reused C5 receipt ' + id);
  }
  verifyPerformanceReport(review);
  // Reuse the coverage requirements, never the old observations or pass flags.
  for (const old of c5.reviews) {
    const match = reviews.find(r => r.path === old.path && r.area === old.area);
    assert.deepEqual(match?.checks, old.checks, old.path);
  }
  return verifyReviews(inventory, reviews, new Set(Object.keys(runs)));
}

const json = value => JSON.parse(value);
const same = value => JSON.parse(JSON.stringify(value));

const asLines = bytes => bytes.toString().trim().split('\n').map(row => JSON.parse(row));
function rejectedMemory(review, dir) {
  const median = samples => samples.map(s => s.usedSize).sort((a, b) => a - b)[2];
  for (const mode of ['full', 'extended']) {
    const entry = review[mode];
    const lines = asLines(checked(join(dir, mode + '.jsonl'), entry.sha256));
    const log = checked(join(dir, mode + '.log'), entry.logSha256).toString();
    assert.equal(entry.stage, lines.at(-1).stage ?? null);
    if (mode === 'extended') {
      assert.match(log, /Timeout: 15000ms/);
      assert(log.includes("getByTestId('observability-entity')"));
      assert.equal(entry.stage, null);
    } else assert.equal(entry.stage, 'result');
    assert.equal(entry.start, lines[2].utc);
    assert.equal(entry.end, lines.at(-1).utc);
    const rows = lines.filter(r => 'usedSize' in r).slice(1);
    assert.equal(rows.length, entry.samples);
    const segments = [];
    for (let i = 0; i + 20 <= rows.length; i += 20)
      segments.push(median(rows.slice(i + 15, i + 20)) / median(rows.slice(i, i + 5)) - 1);
    assert.deepEqual(segments, entry.segments);
  }
}

export function verifyEngine(engine) {
  assert.deepEqual([engine.scope, engine.hostOrdinal, engine.productionTraffic, engine.releaseApproval, engine.closed],
    ['development-read-only', 3, false, false, true]);
  assert.deepEqual(engine.priorC7Failures.map(row => row.exitCode), [1, 1, 1]);
  const events = engine.events;
  assert.deepEqual(events.map(r => r.event),
    ['fresh', 'private-ready', ...Array(8).fill('read'), 'verified-empty', 'prepared', 'engine-stopped']);
  assert.deepEqual([events[0].rootless, events[0].v, events[0].driver], [true, '2', 'systemd']);
  for (const [index, row] of events.entries()) {
    assert.equal(new Date(row.utc).toISOString(), row.utc);
    if (index) assert(row.utc >= events[index - 1].utc);
  }
  const sequence = ['ping', 'version', 'ping', 'owned-list'];
  const reads = events.filter(e => e.event === 'read');
  assert.deepEqual(reads.map(e => e.kind), [...sequence, ...sequence]);
  assert(reads.every(r => r.status === 200 && hex.test(r.sha256)));
  assert.match(reads[3].owner, hex);
  for (const r of reads) {
    assert.equal(r.owner, r.kind === 'owned-list' ? reads[3].owner : null);
    if (r.kind === 'owned-list') assert.equal(r.sha256, digest('[]\n'));
    if (r.kind === 'ping') assert.equal(r.sha256, digest(''));
  }
  assert.equal(reads[1].sha256, reads[5].sha256);
  assert.deepEqual([events.at(-3).images, events.at(-3).containers, events.at(-1).code], [0, 0, 0]);
  const post = engine.postflight;
  for (const key of ['unitsGone', 'scopesGone', 'profilesGone', 'transientPathsGone', 'defaultEnforced'])
    assert.equal(post[key], true, key);
  assert.deepEqual(post.checks.map(r => [r.containers, r.exitCode]), [[0, 0]]);
  assert(engine.startedAt < events[0].utc && events.at(-1).utc <= engine.endedAt && engine.endedAt <= post.at);
}

export function verifyRuntime(events) {
  const states = events.filter(r => r.event === 'node-state');
  assert.deepEqual(states.map(r => [r.status, r.generation, r.stale, r.revoked]), [
    ['READY', 1, false, false], ['UNREACHABLE', 1, true, false],
    ['READY', 2, false, false], ['UNREACHABLE', 2, false, true],
  ]);
  assert(!events.some(e => e.event === 'runtime-failed' || e.event === 'failed'));
  function expect(event, fields) {
    const found = events.filter(r => r.event === event);
    assert.equal(found.length, 1, event);
    for (const [key, value] of Object.entries(fields)) assert.equal(found[0][key], value, event + '/' + key);
  }
  expect('node-lifecycle', { realNode: true, operatorIssue: 403, operatorRevoke: 403, missingCsrf: 403,
    revokedHeartbeat: 403, restoredIdentity: true, deployments: 0, oci: false });
  expect('worker-success', { realWorker: true, nodeProtocolFixture: true, unboundClaim: 403, duplicateRejected: true,
    sourceReads: 1, records: 2, receipts: 1 });
  expect('worker-cancelled', { status: 'CANCELLED', error: 'STALE_FENCE', records: 2, receipts: 1 });
  expect('worker-timeout', { status: 'FAILED', error: 'JOB_DEADLINE_EXCEEDED', sourceHttp: 503, records: 2, receipts: 1 });
  expect('worker-recovered', { status: 'SUCCEEDED', records: 4, receipts: 2 });
  expect('catalog-reinstalled', { disabledRoute: 503, forwardedWhileDisabled: 0, preservedRecords: 4, receipts: 2 });
  expect('runtime-verified', { checks: 99 });
  expect('passed', { nodeLifecycle: true, worker: true, pluginNodeAdapter: 'local-protocol-fixture', oci: false, release: false });
}

export function verifyWrites(review) {
  const { localWrites, artifacts } = review;
  assert.deepEqual([localWrites.scope, localWrites.exitCode, localWrites.attempts], ['C9-P7-browser-DEV_ONLY', 0, 1]);
  const event = name => {
    const rows = localWrites.events.filter(e => e.event === name);
    assert.equal(rows.length, 1, name);
    return rows[0];
  };
  const rows = localWrites.events;
  assert.equal(localWrites.failedAttempts, 0);
  assert.deepEqual(rows.map(row => row.event), [
    'candidate', 'DEV_ONLY', 'private-source', 'private-source', 'fresh-kernel',
    'active', 'signed-active', 'active', 'signed-active', 'restricted', 'restricted',
    'browser', 'commits', 'replay', 'grant-revoked', 'adapter-closed', 'teardown', 'closed', 'passed',
  ]);
  const proof = readSignedSet();
  const release = proof.signed.release;
  const dev = event('DEV_ONLY');
  assert.deepEqual([dev.signedSet, dev.releasePin, dev.oci, dev.releaseApproval, dev.adapter, dev.localOnly, dev.refusals],
    [signedSetSha256, proof.releasePin, false, false, 'dev-only-protocol-fixture-no-oci', true, 29]);
  const fresh = event('fresh-kernel');
  assert.deepEqual([fresh.nodes, fresh.packages, fresh.trust], [0, 0, release.publisherFingerprint]);
  for (const [i, name] of ['data-catalog', 'data-integration'].entries()) {
    const source = rows[2 + i], active = rows[5 + 2 * i], signed = rows[6 + 2 * i], role = rows[9 + i];
    const pkg = proof.bundles[name].manifest;
    const backend = join(root, 'plugins', name, 'backend');
    const files = ['server.mjs', 'identity.mjs', ...(i ? [] : ['quality.mjs'])];
    const body = files.map(path => readFileSync(join(backend, path), 'utf8')).join('');
    const bind = "server.listen(PORT, '0.0.0.0'";
    assert.equal(body.split(bind).length, 2);
    assert.equal(source.signedSource, release.buildDigests[name]);
    assert.equal(source.signedSource, 'sha256:' + digest(body));
    assert.equal(source.localSource, 'sha256:' + digest(body.replace(bind, "server.listen(PORT, '127.0.0.1'")));
    assert.equal(source.npmLock, digest(readFileSync(join(backend, 'package-lock.json'))));
    assert.deepEqual([source.name, source.bindChangeOnly, source.signedLayer], [name, true, release.images[name].layer.digest]);
    assert.deepEqual([active.name, active.version, active.generation, active.resumed], [name, '0.0.1', 1, false]);
    assert.deepEqual([signed.name, signed.signature, signed.zip, signed.artifact, signed.remoteEntry],
      [name, 'VERIFIED', release.files[release.pluginZips[name]], pkg.artifactDigest, pkg.frontend.remoteEntryDigest]);
    assert.equal(signed.remoteEntry, 'sha256:' + artifacts.entries[name]);
    assert.deepEqual([role.key, role.scram, role.invalidPasswordRejected, role.foreignRead, role.foreignWrite, role.platformUsers],
      [name, true, true, false, false, false]);
  }
  const { bundle, platformBundle, lock, kernel, browser } = event('candidate');
  assert.deepEqual([bundle, platformBundle, lock, kernel], [artifacts.runtime, artifacts.platform, artifacts.frozenLock, review.kernel]);
  assert.equal(browser, digest(readFileSync(join(root, 'tests/acceptance/p7-browser.cjs'))));
  const ui = event('browser');
  assert.deepEqual([ui.errors, ui.blocked, ui.writes, ui.before, ui.after, ui.readBeforeRetry, ui.lostResponseAfter202],
    [0, 0, 3, 0, 4, true, true]);
  assert.deepEqual(ui.scripts.map(r => r.key), ['data-catalog', 'data-integration', 'data-catalog']);
  for (const { key, hash } of ui.scripts) assert.equal(hash, artifacts.entries[key]);
  assert.deepEqual(ui.shots.map(s => s.name), ['before', 'run', 'uncertain', 'after']);
  assert.equal(new Set(ui.shots.map(s => s.sha256)).size, 4);
  for (const shot of ui.shots) assert.match(shot.sha256, hex);
  const c = event('commits');
  assert.equal(c.sourceGets, 3);
  for (const sha of [c.binding, c.payload]) assert.match(sha, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual([c.catalogPosts, c.runs, c.accepted, c.records, c.receipts, c.crossWorkspace, c.workloadContext],
    [[201, 201], 2, [2, 2], 4, 2, 404, true]);
  const r = event('replay');
  assert.deepEqual([r.originalReplayed, r.otherSpec, r.viewerWrite, r.membershipRemoved, r.additionalCatalogPosts],
    [202, 409, 403, 403, 0]);
  const end = event('teardown');
  assert.deepEqual([end.revokedNodes, end.revokedPublisher, end.privateDatabase, event('adapter-closed').privateWorkersExited],
    [true, true, true, true]);
  assert.deepEqual([event('closed').kernelExited, event('closed').databaseRemoved, event('grant-revoked').status], [true, true, 204]);
  assert.deepEqual([event('passed').scope, event('passed').freshOCI, event('passed').releaseApproval],
    ['DEV_ONLY-P7-C9-browser', false, false]);
}

function rejectedAudit(review, dir) {
  const { c6 } = review;
  const old = json(checked(join(dir, 'zeus-bundle.json'), c6.runtime));
  for (const [i, row] of c6.preflight.entries()) {
    const log = checked(join(dir, 'preflight-' + (i + 1) + '.jsonl'), row.sha256);
    const end = json(log.toString().trim().split('\n').at(-1));
    assert.equal(end.event, 'failed');
    assert.equal(end.at, row.at);
  }
  auditRejectedRounds(review, c6, dir);
  for (const [i, trial] of c6.soaks.entries()) {
    const filename = i === 0 ? 'full-1.jsonl' : 'extended-' + i + '.jsonl';
    const raw = checked(join(dir, filename), trial.sha256);
    const log = checked(join(dir, filename.replace('.jsonl', '.log')), trial.logSha256).toString();
    assert(log.includes('ENOSPC'));
    assert.equal(log.includes('toBeLessThanOrEqual'), i === 2);
    const lines = asLines(raw);
    assert.equal(lines.filter(r => 'usedSize' in r).length - 1, trial.samples);
    if (i) {
      const trend = lines.find(row => row.stage === 'trend');
      assert.deepEqual(trial.segments, trend.segments);
      assert.equal(trial.cumulative, trend.cumulative);
    }
    const last = lines.at(-1);
    assert.equal(last.stage, trial.stage);
    assert.equal(last.utc, trial.at);
    assert.equal(last.growth, trial.growth);
  }
  return old.apps['platform-console'];
}

function auditRejectedRounds(review, { runtime, measurements }, dir) {
  const input = { ...review, artifacts: { ...review.artifacts, runtime } };
  for (const id of suites) for (const [i, run] of measurements[id].entries()) {
    const raw = json(checked(join(dir, id + '-' + (i + 1) + '.json'), run.sha256));
    const pins = { a: previous, b: runtime };
    assert.deepEqual(performanceFailures(input, id, { ...raw, pins, rawSha256: run.sha256 }), run.failures);
    assert.equal(raw.generatedAt, run.at);
    assert.deepEqual(Object.fromEntries(Object.keys(raw.metrics.a).map(key =>
      [key, [raw.metrics.a[key].p95, raw.metrics.b[key].p95]])), run.p95);
  }
}

// Partial runs stay partial. No extrapolation, missing checkpoints or
// substitutions from the independently completed 30-minute measurement.
export function auditC8(review, dir) {
  const { artifacts, performance } = review.c8;
  const { memory, measurements } = performance;
  checked(join(dir, 'bundle-a.json'), previous);
  checked(join(dir, 'bundle-b.json'), artifacts.runtime);
  auditRejectedRounds(review, { runtime: artifacts.runtime, measurements }, dir);
  for (const mode of ['full', 'extended']) {
    const row = memory[mode];
    const lines = asLines(checked(join(dir, mode + '.jsonl'), row.sha256));
    const log = checked(join(dir, mode + '.test.log'), row.logSha256).toString();
    const samples = lines.filter(r => r.usedSize !== undefined).slice(1);
    assert.equal(row.samples, samples.length);
    if (mode === 'full') {
      assert.equal(replayLifetime(lines, mode).growth, row.growth);
    } else {
      assert(log.includes('series-cpu') && log.includes('Timeout: 15000ms'));
      assert.equal(lines.at(-1).stage, undefined);
      assert.equal(lines[2].rounds, 80);
      assert.equal(lines[2].duration, 7200000);
      const median = part => part.map(s => s.usedSize).sort((a, b) => a - b)[2];
      const segments = [0, 20].map(i => median(samples.slice(i + 15, i + 20)) / median(samples.slice(i, i + 5)) - 1);
      assert.deepEqual(row.segments, segments);
    }
  }
}

export function verifyDatabase({ events, exitCode }, kernel) {
  assert.equal(exitCode, 0);
  const one = name => {
    const rows = events.filter(e => e.event === name);
    assert.equal(rows.length, 1, name);
    return rows[0];
  };
  assert.equal(events[0].kernel, kernel);
  assert.equal(events[0].liveProbe, false);
  assert.equal(one('database-ready').transport, 'private-unix-socket');
  const { eligiblePages, retained, ordered, disabled, invalidLimit, wrongWindow } = one('api-readback');
  assert.deepEqual([eligiblePages, retained, ordered, disabled, invalidLimit, wrongWindow],
    [[100, 19], 122, true, true, 400, 400]);
  const { plans, targets, temporaryRows, remainingRows } = one('query-plans');
  assert.deepEqual([targets, temporaryRows, remainingRows], [20, 57600, 0]);
  assert.deepEqual(plans.map(p => [p.hours, p.matched]), [[1, 120], [6, 720], [24, 2880]]);
  assert(plans.every(row => row.ms >= 0 && row.ms < 2000));
  assert.equal(events.at(-2).event, 'cleanup');
  assert.equal(events.at(-2).privateResourcesRemoved, true);
  assert.equal(events.at(-1).event, 'passed');
  assert(!events.some(e => e.event === 'failed'));
}

// Restore only the static Zeus bundles. The viewer and the private database
// remain in their latest state, including the disable with a lost reply.
export function verifyTransition(mode, { events, exitCode }, review) {
  const platform = mode === 'platform';
  const source = json(readFileSync(join(design, 'p012-acceptance.json'))).artifacts[mode];
  const select = name => events.filter(e => e.event === name);
  assert.equal(exitCode, 0);
  assert.equal(events[0].event, 'rollback-local');
  assert.equal(events[0].kernel, platform ? review.platformKernel : review.kernel);
  assert.equal(events[0].platformOnly, platform);
  assert.deepEqual(events.at(-1), review.transitions[mode].terminal);
  assert(!events.some(e => e.event === 'failed' || e.event.startsWith('rollback-abort')));
  const phases = [['initial', 'a'], ['upgrade', 'b'], ['restore', 'a']];
  for (const name of ['rollback-trigger', 'rollback-verified'])
    assert.deepEqual(select(name).map(e => [e.phase, e.build]), phases);
  const results = select('rollback-verified');
  assert.deepEqual(results.map(e => e.businessWrites), platform ? [0, 0, 0] : [1, 1, 0]);
  assert.deepEqual(results.map(e => e.oldTabs), platform ? [0, 1, 1] : [0, 2, 2]);
  const apps = platform ? ['admin'] : ['admin', 'app'];
  const snapshots = select('rollback-snapshot');
  assert.equal(snapshots.length, 2 * apps.length);
  for (const build of ['a', 'b']) {
    const rows = snapshots.filter(e => e.build === build);
    assert.deepEqual(rows.map(e => e.app).sort(), apps);
    for (const e of rows) {
      assert.equal(e.reportSha256, build === 'a' ? source : review.artifacts[mode]);
      assert.equal(e.tree, digest(JSON.stringify(e.files, Object.keys(e.files).sort())));
    }
  }
  const viewers = select('rollback-viewer').map(e =>
    [e.phase, e.disabled, e.originalSession, e.confirmedCreates, e.confirmedDisables, e.versionChanged]);
  assert.deepEqual(viewers, platform ? [] : [
    ['initial', false, 200, 1, 0, false],
    ['upgrade', true, 401, 1, 1, true],
    ['restore', true, 401, 1, 1, false],
  ]);
}

function checkRefresh(dir, pins) {
  const before = asLines(checked(join(dir, 'c8/refresh.jsonl'), pins.beforeSha256));
  const after = asLines(checked(join(dir, 'refresh.jsonl'), pins.afterSha256));
  const overlap = [asLines(checked(join(dir, 'c8/overlap.jsonl'), pins.overlapBefore)),
    asLines(checked(join(dir, 'overlap.jsonl'), pins.overlapAfter))];
  assert(overlap.every(list => list.length === 24));
  assert.equal(before.length, 24);
  assert.equal(after.length, 24);
  for (const route of ['fleet', 'node']) for (const width of [1440, 1024, 390]) {
    for (const theme of ['light', 'dark']) for (const locale of ['en', 'zh-CN']) {
      const select = list => {
        const rows = list.filter(r => r.route === route && r.viewport.w === width && r.theme === theme && r.locale === locale);
        assert.equal(rows.length, 1);
        const [row] = rows;
        assert.deepEqual([row.presses, row.focus, row.metrics.height], [2, true, width === 390 ? 44 : 40]);
        assert(row.metrics.overflow <= 0 && row.metrics.width >= 44);
        return row;
      };
      const a = select(before), b = select(after);
      assert.equal(a.label, b.label);
      assert.equal(a.metrics.width - b.metrics.width, 8);
      for (const [i, rows] of overlap.entries()) {
        const row = select(rows);
        const { keyboard, lines, clipped, onscreen, clickable, outline, overflow } = row.accessibility;
        assert.deepEqual([row.reads, keyboard, lines, clipped, onscreen, clickable, overflow], [1, true, 1, false, true, true, 0]);
        assert.deepEqual(outline.slice(0, 3), ['solid', '2px', '2px']);
        assert.deepEqual(row.metrics, [a, b][i].metrics);
      }
      for (const key of ['color', 'radius', 'background']) assert.equal(a.metrics[key], b.metrics[key]);
    }
  }
}

// Only the admin surface was used by the Node/Worker browser driver.
// Keep the source receipt bound to C8. Check both package trees against disk
// and compare every admin file before including these two observations.
export function verifyComponents(review, dir, bundle) {
  const { c8, componentCheck } = review;
  const prior = join(dir, 'c8');
  const status = json(checked(join(prior, 'status.json'), c8.statusSha256));
  assert.equal(status.complete, false);
  assert.equal(status.releaseApproved, false);
  assert.deepEqual(status.notRun, c8.notRun);
  assert.equal(status.bundleSha256, c8.artifacts.runtime);
  const previous = json(checked(join(prior, 'baseline/runtime/zeus-bundle.json'), c8.artifacts.runtime));
  assert.deepEqual(previous.apps['platform-console'], bundle.apps['platform-console']);
  assert.notDeepEqual(previous.apps['ops-web'], bundle.apps['ops-web']);
  const diff = json(checked(join(dir, 'candidate-comparison.json'), componentCheck.comparisonSha256));
  const appFiles = app => Object.fromEntries([['index.html', app.html.sha256], ...app.files.map(file => [file.name, file.sha256])]);
  for (const key of ['site/platform-console', 'platform/platform-console', 'site/ops-web']) {
    const app = key.split('/')[1];
    assert.equal(diff[key].identical, app === 'platform-console');
    assert.deepEqual(diff[key].previous, appFiles(previous.apps[app]));
    assert.deepEqual(diff[key].current, appFiles(bundle.apps[app]));
  }
  for (const [name, sha256] of Object.entries(review.artifacts.entries)) {
    assert.equal(diff[name].identical, true);
    assert.deepEqual(diff[name].previous, diff[name].current);
    assert.deepEqual(diff[name].current, { 'remoteEntry.zeus-v1.js': sha256 });
  }
  const runs = { node: review.runs.node, worker: review.runs.worker };
  audit({ ...review, candidate: 'C8', artifacts: c8.artifacts, runs }, join(prior, 'runs'));
  checkRefresh(dir, componentCheck);
}

function checkSessionMirror({ sessionDriver, artifacts }, dir, bundle) {
  const source = join(dir, 'session-driver');
  const mirror = json(checked(join(source, 'mirror-check.json'), sessionDriver.mirrorSha256));
  assert.equal(mirror.phase, 'before-and-after-equal');
  assert.equal(mirror.bundle, artifacts.runtime);
  assert.equal(mirror.candidate, 'C9');
  for (const [name, app] of Object.entries(bundle.apps)) {
    const files = { 'index.html': app.html.sha256 };
    for (const file of app.files) files[file.name] = file.sha256;
    assert.deepEqual(mirror.apps[name].fileShas, files);
  }
  assert.notEqual(mirror.apps['ops-web'].unmodifiedWorktreeHtml, bundle.apps['ops-web'].html.sha256);
  assert.equal(Object.keys(mirror.scripts).length, 6);
  for (const [name, row] of Object.entries(mirror.scripts)) {
    assert.match(name, /^tests\/(?:ci|ui)\/[a-z0-9./-]+$/);
    assert(!name.includes('..'));
    assert.equal(row.originalHash, row.copyHash);
    checked(join(root, name), row.copyHash);
  }
  for (const item of sessionDriver.prior) {
    assert.match(item.sha256, hex);
    const log = asLines(checked(join(source, item.sha256 + '.jsonl'), item.sha256));
    assert.equal(log.at(-1).at, item.at);
    assert.equal(log.at(-1).event, 'failed');
    const attempt = log.find(e => e.event === 'session');
    assert.equal(attempt.ok, false);
    assert.equal(attempt.passed, 7);
    assert.equal(attempt.opsHtml, bundle.apps['ops-web'].html.sha256);
    assert(attempt.errorLines.includes('159'));
  }
}

export function auditApplications(review, dir) {
  const runs = join(dir, 'runs');
  const data = id => json(checked(join(runs, id + '.json'), review.runs[id].sha256));
  const bundle = json(checked(join(dir, 'baseline/runtime/zeus-bundle.json'), review.artifacts.runtime));
  assert.notDeepEqual(bundle.apps['platform-console'], rejectedAudit(review, join(dir, 'c6')));
  rejectedMemory(review.c7, join(dir, 'c7'));
  const lines = asLines(checked(join(dir, 'engine.jsonl'), review.engine.rawSha256)).map(e => e.data);
  const [{ unit, profile, hostOrdinal, files }] = lines;
  assert.equal(lines.length, 27);
  assert.equal(hostOrdinal, review.engine.hostOrdinal);
  assert.equal(unit, review.engine.postflight.checks[0].unit);
  assert.match(profile, /^opsweave-p6-[a-f0-9]{24}$/);
  const uploaded = ['start.sh', 'entry.sh', 'inside.py', 'inspect_engine.py'];
  assert.deepEqual(files, Object.fromEntries(uploaded.map(name => [name, review.engine.scripts[name]])));
  assert.deepEqual(lines.slice(1, 10).map(e => e.event), [
    'pilot user 1000 1001', 'newuidmap 0o4755 0', 'newgidmap 0o4755 0', 'profile-enforced ' + profile,
    'UPLOAD', 'externalInterfaces=0', 'net.ipv4.ip_forward = 1', 'net.ipv6.conf.all.forwarding = 1', 'private namespace started',
  ]);
  assert.deepEqual(lines.slice(10, 23), review.engine.events);
  assert.deepEqual(lines.slice(23, 26).map(e => e.event), ['profile-clean ' + profile, 'unit-unloaded', 'baseline-enforced']);
  assert.deepEqual(lines.at(-1), { exitCode: 0 });
  assert.deepEqual(asLines(checked(join(dir, 'runtime.jsonl'), review.engine.runtimeSha256)), data('node').events);
  assert.deepEqual(data('node').events, data('worker').events);
  for (const part of ['node', 'worker']) assert.equal(data(part).sharedLogSha256, review.engine.runtimeSha256);
  verifyRuntime(data('node').events);
  const raw = asLines(checked(join(dir, 'p7-local.jsonl'), review.localWrites.rawSha256));
  assert.deepEqual(raw.map(({ attempt, ...row }) => row), review.localWrites.events);
  for (const shot of review.localWrites.events.find(e => e.event === 'browser').shots)
    checked(join(dir, 'local', shot.name + '.png'), shot.sha256);
  // The previous reader verifies bundle contents, screenshots and shared
  // receipt formats. This iteration has new unit and performance evidence.
  verifyComponents(review, dir, bundle);
  auditC8(review, join(dir, 'c8/performance'));
  const common = Object.fromEntries(Object.entries(review.runs).filter(
    ([id]) => !['history-database', 'unit', 'node', 'worker', ...performanceRuns].includes(id)));
  audit({ ...review, runs: common }, runs);
  for (const name of ['node', 'worker']) assert.equal(data(name).events[0].node, review.nodeSha256);
  for (const [mode, receipt] of Object.entries(review.transitions)) {
    const file = join(runs, mode + '-upgrade-restore.json');
    verifyTransition(mode, json(checked(file, receipt.sha256)), review);
  }
  const { rawSha256, at, ...replay } = data('replay');
  assert(at.endsWith('Z'));
  for (const n of [1, 2]) assert.deepEqual(json(checked(join(dir, 'replay-' + n + '.json'), rawSha256)), replay);
  const outage = data('local-faults').faults.find(s => s.event === 'database-down');
  assert(outage.plannedSeconds >= 35);
  assert.equal(data('platform-recovery').events[0].kernel, review.platformKernel);
  verifyDatabase(data('history-database'), review.kernel);
  for (const trial of review.kernelTests.runs) {
    const filename = trial.optIn ? 'enabled.log' : 'default.log';
    const text = checked(join(dir, 'database-tests', filename), trial.sha256).toString();
    assert.match(text, /test result: ok\. 8 passed; 0 failed; 0 ignored;/);
    const checks = text.split('\n').filter(line => /^test ops_clusters::.* \.\.\. ok$/.test(line));
    assert.equal(new Set(checks).size, 8);
    assert(!text.includes('skip:'));
  }
  const setup = new Set(['zeus-local', 'database-ready', 'starting', 'ready', 'cleanup']);
  const sessions = ['session', 'bookmarks', 'actions', 'cluster', 'incidents', 'handover',
    'studio', 'submit', 'cancel', 'plugins', 'workspace', 'console'];
  for (const key of sessions) {
    const result = data(key);
    const log = asLines(checked(join(dir, 'sessions', key + '.jsonl'), result.logSha256));
    assert.deepEqual(log.filter(e => !setup.has(e.event)), result.events);
    assert(log.some(e => e.event === 'database-ready') && log.some(e => e.event === 'ready'));
    for (const entry of log) if (entry.kernel) assert.equal(entry.kernel, review.kernel);
  }
  assert.equal(data('session').events.at(-1).tests, 8);
  checkSessionMirror(review, dir, bundle);
  const retry = json(checked(join(dir, 'z4-summary.json'), review.diagnostics.z4Sha256));
  assert.equal(retry.scope, 'INDEPENDENT_DIAGNOSTIC_ONLY');
  assert.equal(retry.changedPublicDecision, false);
  assert.equal(retry.publicationApproved, false);
  assert.equal(retry.bundleSha256, review.artifacts.runtime);
  assert.equal(retry.publicManifestSha256, review.historySha256);
  checked(join(dir, 'history.jsonl'), retry.first.historySha256);
  const repeat = asLines(checked(join(dir, 'z4-repeat.jsonl'), retry.second.historySha256));
  assert.equal(repeat.at(-1).event, 'passed');
  assert.equal(repeat.at(-1).apiChecks, 54);
  assert.equal(retry.second.cleanup.privateRootGone, true);
  assert.deepEqual([retry.first, retry.second].map(r => r.next24h.p95.totalMs), [139.5, 19.4]);
  const z1 = json(checked(join(dir, 'z1/manifest.json'), review.diagnostics.z1Sha256));
  for (const [filename, pin] of Object.entries(z1)) {
    assert.match(filename, /^[a-z0-9.-]+$/);
    assert(!filename.includes('..'));
    checked(join(dir, 'z1', filename), pin);
  }
  const profiles = json(checked(join(dir, 'candidate-profiles.json'), review.diagnostics.profilesSha256));
  assert.equal(profiles.scope, 'INDEPENDENT_DIAGNOSTIC_ONLY');
  for (const [name, artifact] of [['C7', review.c7], ['C8', review.c8.artifacts], ['C9', review.artifacts]]) {
    const sample = profiles.groups[name];
    assert.equal(sample.runtime, artifact.runtime);
    assert.equal(sample.exit, name === 'C7' ? 1 : 0);
    assert.deepEqual(sample.at, [3, 18]);
    assert.equal(sample.delta.closure.count, 0);
  }
  const phases = json(checked(join(dir, 'phases.json'), review.diagnostics.phasesSha256));
  const pair = json(checked(join(dir, 'phases-c9.json'), review.diagnostics.phaseComparison));
  for (const [data, name, n] of [[phases, 'c5', 24], [phases, 'c6', 6], [phases, 'c8', 0], [pair, 'c5', 24], [pair, 'c9', 0]]) {
    assert.equal(data[name].mode, 'DIAGNOSTIC_ONLY');
    assert.equal(data[name].samples.length, 8);
    for (const { templates } of data[name].samples)
      assert.equal(templates.span + templates.grid + templates.line + templates.plot, n);
  }
  const units = data('unit');
  assert.equal(Object.keys(units).length, 7);
  let total = 0;
  for (const [pkg, unit] of Object.entries(units)) {
    assert.match(pkg, /^[a-z-]+$/);
    const report = json(checked(join(dir, 'unit', pkg + '.json'), unit.reportSha256));
    assert(report.success && report.numPassedTests > 0 && unit.typecheckExit === 0);
    assert.equal(report.numPassedTests, report.numTotalTests);
    assert.equal(report.numPassedTests, unit.passed);
    assert.equal(report.testResults.length, unit.files);
    total += unit.passed;
  }
  assert.equal(total, review.unitCount);
  historyAudit(['--history', join(dir, 'history.jsonl'), '--offline', join(dir, 'offline.json'),
    '--plugin-ui', join(dir, 'plugin-ui.jsonl')]);
}

export function auditReview(review, dir) {
  auditApplications(review, dir);
  auditWindow(review, dir, root);
  auditRejectedRounds(review, { runtime: review.artifacts.runtime, measurements: review.concurrent.measurements },
    join(dir, 'concurrent'));
  const perf = join(dir, 'performance');
  const replayed = replayPerformance(perf, review.artifacts.runtime);
  assert.deepEqual(same(replayed), review.performance);
  for (const [i, run] of replayed.measurements['ops-perf'].entries()) {
    verifyNodeTimings(json(checked(join(perf, 'ops-perf-' + (i + 1) + '.json'), run.sha256)), 3);
  }
}

function historyAudit(args) {
  execFileSync('python3', ['-B', join(root, 'tests/acceptance/p3-history-audit.py'), ...args], { cwd: root });
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  const historical = args[0] === '--historical-c9';
  if (historical) args.shift();
  assert(!args.length || (args.length === 2 && args[0] === '--evidence-dir'));
  const review = readReview();
  const reviewed = verifyReview(review, inspect(), sourcePins(), { historical });
  const site = verifySite(json(checked(siteFile, review.siteSha256)));
  const upgrade = verifyUpgrade(readUpgrade());
  if (args.length) auditReview(review, resolve(args[1]));
  else historyAudit([]);
  const { regressionPassed, heapTargetMet, chartTargetMet } = review.performance;
  console.log(JSON.stringify({ candidate: review.candidate, reviewed, groups: Object.keys(review.runs).length,
    regressionPassed, heapTargetMet, chartTargetMet, site, upgrade,
    historical, currentSources: !historical, privateZeusFilesChecked: !!args.length, releaseApproval: false }));
}
