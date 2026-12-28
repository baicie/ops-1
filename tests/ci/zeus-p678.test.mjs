// Mutate only in-memory copies. No browser, server or deployment is started.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspect } from './check-zeus-routes.mjs';
import { historicalC5 } from './check-zeus-p345.mjs';
import { readReview, sourcePins, verifyReview } from './check-zeus-p678.mjs';

const receipt = readReview();
const inventory = inspect();
const pins = sourcePins();
const verify = r => verifyReview(r, inventory, pins, { historical: true });

test('a historical review cannot attest to the current product, Node or arbitrary new inputs', () => {
  assert.throws(() => verifyReview(receipt, inventory, pins), /historical-c9/);
  for (const key of ['coverage', 'product', 'acceptance']) {
    const changed = { ...pins, [key]: '0'.repeat(64) };
    assert.throws(() => verifyReview(receipt, inventory, changed, { historical: true }), { name: 'AssertionError' });
  }
});
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const event = (r, name) => r.localWrites.events.find(e => e.event === name);

function reject(name, change) {
  test(name, () => {
    const r = structuredClone(receipt);
    change(r);
    assert.throws(() => verify(r), { name: 'AssertionError' });
  });
}

test('all original 65 routes and 32 evidence groups belong to this development review', () => {
  const counts = verify(receipt);
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), 65);
  assert.equal(Object.keys(receipt.runs).length, 32);
});

reject('release approval cannot be inferred', r => { r.releaseApproval = true; });
reject('source changes require a new run', r => { r.sources.coverage = '0'.repeat(64); });
reject('an old route receipt cannot stand in for a new one', r => {
  r.runs.browser.sha256 = historicalC5().runs.browser.sha256;
});
reject('a missing route fails coverage', r => { r.reviews.pop(); });
reject('a duplicate route fails coverage', r => { r.reviews.push(r.reviews[0]); });
reject('a listed route must point to the correct fresh assertions', r => { r.reviews[0].checks = []; });
reject('history assertions must be present', r => { delete r.runs['history-browser']; });
reject('no partial credit for missing unit coverage', r => { r.unitCount--; });
reject('no platform bundle substitution', r => { r.artifacts.platform = r.artifacts.runtime; });
reject('no substitution of P7 browser assets', r => { event(r, 'browser').scripts[0].hash = 'f'.repeat(64); });
reject('no extra event after success', r => { r.localWrites.events.push({ event: 'failed' }); });
reject('no missing signature verification', r => {
  r.localWrites.events = r.localWrites.events.filter(e => e.event !== 'signed-active');
});
reject('the publisher must match the one that signed the set', r => { event(r, 'fresh-kernel').trust = null; });
reject('the named ZIP must carry the pinned bytes', r => { event(r, 'signed-active').zip = 'sha256:' + 'a'.repeat(64); });
reject('the developer adapter cannot claim OCI', r => { event(r, 'DEV_ONLY').oci = true; });
reject('the local source must differ only in its bind address', r => { event(r, 'private-source').localSource = ''; });
reject('foreign database access must have failed', r => { event(r, 'restricted').foreignRead = true; });
reject('cross-workspace identifiers must remain invisible', r => { event(r, 'commits').crossWorkspace = 200; });
reject('an unauthorized write cannot count as recovery', r => { event(r, 'replay').membershipRemoved = 202; });
reject('after losing a response the operator must see the readback', r => { event(r, 'browser').readBeforeRetry = false; });
reject('repeated writes are not idempotent', r => { event(r, 'replay').additionalCatalogPosts++; });
reject('wrong record count cannot pass', r => { event(r, 'commits').records = 5; });
reject('synthetic data still requires disposal', r => { event(r, 'closed').databaseRemoved = false; });
reject('unconfirmed isolated engine termination', r => { r.engine.closed = false; });
reject('the wrong host is out of scope', r => { r.engine.hostOrdinal = 1; });
reject('a non-empty list does not count as empty', r => { r.engine.events[5].sha256 = sha([1]); });
reject('scoped container reads must have the same owner', r => { r.engine.events[9].owner = '1'.repeat(64); });
reject('no operation besides the expected reads is permitted', r => { r.engine.events[2].kind = 'start'; });
reject('cleanup booleans cannot be strings', r => { r.engine.postflight.scopesGone = 'false'; });
reject('static recovery cannot resubmit', r => { r.transitions.runtime.terminal.automaticResubmissions = 1; });
reject('both static bundles must have been restored', r => { delete r.transitions.platform; });
reject('retain failed C6 comparisons', r => { r.c6.measurements['history-perf'][1].failures = []; });
reject('retain rejected C7 memory samples', r => { r.c7.extended.segments[0] = 0.05; });
reject('old inputs cannot be silently measured as this build', r => { r.performance.pins.b = r.previous; });
reject('every comparison must have two complete rounds', r => { r.performance.measurements['ops-perf'].pop(); });
reject('a slow second round cannot be averaged away', r => {
  const rows = r.performance.measurements['history-perf'];
  const pair = rows[1].p95.responseToChartCommitMs;
  pair[1] = pair[0] * 1.11;
  rows[1].failures = ['responseToChartCommitMs'];
  r.runs['history-perf'].sha256 = sha(rows);
});
reject('pass status cannot hide excess script transfer', r => {
  const rows = r.performance.measurements['console-perf'];
  rows[0].p95.jsBytesConsole[1] *= 2;
  r.runs['console-perf'].sha256 = sha(rows);
});
reject('a truncated two-hour log does not pass', r => {
  const record = r.performance.memory.extended;
  record.checkpoints--;
  r.runs.extended.sha256 = sha(record);
});
reject('any half hour over the ceiling fails even if cumulative growth is small', r => {
  const record = r.performance.memory.extended;
  record.segments[2] = 0.1001;
  r.runs.extended.sha256 = sha(record);
});
reject('short and extended runs must be independent', r => {
  const { full, extended } = r.performance.memory;
  extended.start = full.start;
  r.runs.extended.sha256 = sha(extended);
});
reject('the short run ceiling still applies when the improvement target is missed', r => {
  const full = r.performance.memory.full;
  full.last = Math.ceil(full.first * 1.101);
  full.growth = full.last / full.first - 1;
  r.performance.heapTargetMet = false;
  r.runs.lifetime.sha256 = sha(full);
});
reject('the 5% improvement is calculated separately', r => { r.performance.heapTargetMet = !r.performance.heapTargetMet; });
reject('the 80 ms improvement is calculated separately', r => { r.performance.chartTargetMet = !r.performance.chartTargetMet; });
reject('a failed C8 round cannot be converted into an accepted control', r => { r.c8.performance.regressionPassed = true; });
reject('a skipped C8 session cannot be marked as exercised', r => { r.c8.notRun.sessions.pop(); });
reject('the run bound to C8 cannot attest to different admin bytes', r => { r.c8.artifacts.platform = 'a'.repeat(64); });
reject('runtime admin checks cannot be claimed for the operations surface', r => {
  r.componentCheck.runtimeBrowserSurface = 'ops-web';
});
reject('the C8/C9 manifest comparison is required', r => { r.componentCheck.platformAndPluginsIdentical = false; });
reject('database tests must run with both feature switch settings', r => { r.kernelTests.runs[1].optIn = false; });
reject('a filtered or skipped database test cannot be called a pass', r => { r.kernelTests.runs[1].passed--; });
reject('the first C9 cold-start failure stays in the record', r => { r.concurrent.regressionPassed = true; });
reject('the failed round cannot be replaced by another isolated run', r => {
  r.concurrent.measurements['ops-perf'][1].failures = [];
});
reject('no overlapping soak or experiments', r => { r.isolation.soak.ended = r.isolation.runs[0].started; });
reject('no change to the measurements plan', r => { r.isolation.planSha256 = '0'.repeat(64); });
reject('first suite must be followed by the full cooldown', r => { r.isolation.runs[1].started = r.isolation.runs[0].ended; });
reject('no cross-round substitution', r => { r.isolation.runs[4] = structuredClone(r.isolation.runs[1]); });
reject('missing isolated trials disqualify the result', r => { r.isolation.runs.pop(); });
reject('failed browser exit is not a passing performance result', r => { r.isolation.runs[3].exit = 1; });
reject('a prior partial lifetime must not be upgraded to a pass', r => { r.c8.performance.memory.extended.completed = true; });
reject('do not omit earlier shell mismatch failures', r => { r.sessionDriver.prior.pop(); });
