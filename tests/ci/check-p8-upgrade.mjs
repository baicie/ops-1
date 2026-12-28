// Recompute the DEV_ONLY catalog rehearsal. No service, Docker, registry or DB calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPublicReceipt, readSignedSet, verifySignedSet } from './check-p6-signed-set.mjs';
import { isEntryPoint } from './lib/is-entry-point.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const upgradeSha256 = '7991ca726246598d71498d2d5c24af90f42ae7aa7cd207a2c9a9b4a540dbb242';
const sha = blob => createHash('sha256').update(blob).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const acceptance = ['p8-local-upgrade', 'p6-plugin-build', 'p6-plugin-build.test', 'zeus-baseline-plugins-runtime',
  'cluster-observation-local', 'zeus-signed-plugins'].map(s => 'tests/acceptance/' + s + '.py');

function read(path) {
  const info = lstatSync(path);
  assert(info.isFile() && info.size <= 1024 * 1024, 'bounded regular input required');
  return readFileSync(path);
}

// Python's event writer preserves key order and uses separators ", " and ": ".
// Keeping its exact bytes ties this public timeline to the original JSONL.
function line(v) {
  if (Array.isArray(v)) return '[' + v.map(line).join(', ') + ']';
  if (!v || typeof v !== 'object') return JSON.stringify(v);
  return '{' + Object.entries(v).map(([key, value]) => JSON.stringify(key) + ': ' + line(value)).join(', ') + '}';
}

function ms(at) {
  const n = Date.parse(at);
  assert.equal(new Date(n).toISOString(), at);
  return n;
}

function checkCleanup(event) {
  assert.equal(event.event, 'closed');
  assert(event.kernelExited === true && event.privateDatabaseRemoved === true, 'cleanup not confirmed');
}

export function verifyUpgrade(d) {
  assertPublicReceipt(d);
  const signed = readSignedSet();
  verifySignedSet(signed);
  assert.equal(d.scope, 'P8.1-local-dev-only');
  assert.equal(d.owner, 'Codex');
  assert.equal(d.exitCode, 0);
  assert.equal(d.releaseApproval, false);
  assert.deepEqual(d.scripts, Object.fromEntries(acceptance.map(name => [name, sha(read(join(root, name)))])));
  assert.equal(d.limits.length, 3);
  assert.match(d.limits[0], /No Docker or OCI claim/);
  assert.match(d.limits[1], /No plugin storage rollback/);
  assert.match(d.limits[2], /production Node monitor was not used/);
  assert.equal(d.failedAttempts.length, 2);
  let last = 0;
  for (const f of d.failedAttempts) {
    checkCleanup(f.cleanup);
    assert.equal(f.exitCode, 1);
    assert.match(f.rawSha256, hex);
    assert(ms(f.at) > last && ms(f.at) < ms(f.cleanup.at) && ms(f.cleanup.at) < ms(f.failure));
    last = ms(f.failure);
  }
  const events = d.events;
  assert.equal(events.length, 27);
  for (const e of events) {
    const at = ms(e.at);
    assert(at > last && Number.isSafeInteger(e.elapsedMs) && e.elapsedMs > 0);
    assert(Math.abs(at - ms(events[0].at) - (e.elapsedMs - events[0].elapsedMs)) < 100, 'clock disagreement');
    last = at;
  }
  let pos = 0;
  function next(event, expected = {}) {
    const { at, elapsedMs, ...record } = events[pos++];
    assert.deepEqual(record, { event, ...expected }, event + ' event mismatch');
    return elapsedMs;
  }
  const initial = events[0];
  assert.match(initial.kernel, hex);
  assert.match(initial.opsctl, hex);
  next('DEV_ONLY', { adapter: 'dev-only-protocol-fixture-no-oci', kernel: initial.kernel,
    opsctl: initial.opsctl, oci: false, releasePin: signed.releasePin });
  const catalog = join(root, 'plugins/data-catalog/backend');
  const source = read(join(catalog, 'server.mjs')).toString();
  const local = source.replace("server.listen(PORT, '0.0.0.0'", "server.listen(PORT, '127.0.0.1'");
  assert.notEqual(source, local);
  next('plugin-source', { name: 'data-catalog', sourceSha256: sha(source), loopbackSha256: sha(local),
    lock: sha(read(join(catalog, 'package-lock.json'))) });
  next('database-ready', { transport: 'private-unix-socket', version: '170010' });
  next('starting', { mode: 'off', invalidPolicy: false });
  next('ready', { mode: 'off' });
  const { publisherFingerprint, zips } = events[pos];
  assert.match(publisherFingerprint, digest);
  assert.notEqual(publisherFingerprint, signed.signed.release.publisherFingerprint);
  assert.deepEqual(Object.keys(zips), ['0.0.1', '0.0.2', '0.0.3']);
  for (const zip of Object.values(zips)) assert.match(zip, digest);
  next('private-bundles', { publisherFingerprint, zips, imageReference: signed.signed.release.images['data-catalog'].ref });
  next('active', { name: 'data-catalog', version: '0.0.1', generation: 1, resumed: false });

  const { revisionDigest, instanceDigest, recordDigest, sqlDigest } = events[pos];
  const facts = { revisionDigest, instanceDigest, recordDigest, sqlDigest };
  for (const value of Object.values(facts)) assert.match(value, digest);
  assert.equal(new Set(Object.values(facts)).size, 4);
  const retained = after => next('retained', { after, generation: 1, version: '0.0.1', ...facts, gateway: 200, forwards: 1 });
  const refused = (version, reason) => next('activation-refused', { version, reason, status: 409, code: 'DEPLOYMENT_NOT_READY' });
  retained('baseline');
  const { zip } = events[pos];
  assert.match(zip, digest);
  assert.equal(new Set([...Object.values(zips), zip]).size, 4, 'distinct versions and tampered ZIP required');
  next('signature-refused', { status: 400, code: 'SIGNATURE_OR_BUNDLE_INVALID', zip });
  retained('signature');
  next('schema-downgrade-refused', { status: 409, code: 'SCHEMA_INCOMPATIBLE', current: 2, requestedShape: 1 });
  retained('schema-downgrade');
  next('runtime-mismatch', { expected: '0.0.2', actual: '0.0.1', status: 200 });
  refused('0.0.2', 'RUNTIME_VERSION_MISMATCH');
  retained('RUNTIME_VERSION_MISMATCH');
  next('cleanup-unconfirmed', { devProcessIdRetained: true, oci: false });
  const previousStop = next('candidate-stopped', { version: '0.0.2', processExited: true });
  const pending = retained('startup-pending');
  const { probes, elapsedSeconds } = events[pos];
  const timedOut = next('startup-timeout', { probes, status: 401, elapsedSeconds });
  assert(Number.isSafeInteger(probes) && probes > 2 && probes <= elapsedSeconds + 1);
  assert(Number.isSafeInteger(elapsedSeconds) && elapsedSeconds >= 90
    && timedOut - previousStop >= elapsedSeconds * 1000 && timedOut - pending < elapsedSeconds * 1000,
  'startup timeout was not observed in the stated interval');
  refused('0.0.3', 'STARTUP_PROBE_TIMEOUT');
  retained('STARTUP_PROBE_TIMEOUT');
  next('candidate-stopped', { version: '0.0.3', processExited: true });
  next('heartbeat-lost', { node: 'UNREACHABLE', state: 'UNREACHABLE', desiredAction: 'STOP',
    gateway: 503, forwards: 0, devProcessIdRetained: true, processReady: true });
  next('heartbeat-restored', { nodeInstanceIntent: [['READY', 'READY', 'STOP'], ['READY', 'READY', 'START']] });
  retained('heartbeat-restored');
  checkCleanup(events[pos++]);
  const durationMs = next('P8.1-local-passed', { releaseApproval: false });
  assert.equal(pos, events.length);
  assert.equal(sha(events.map(line).join('\n') + '\n'), d.rawSha256, 'event stream digest');
  assert.equal(sha(JSON.stringify(d, null, 2) + '\n'), upgradeSha256, 'upgrade receipt changed');
  return { scope: d.scope, adapter: initial.adapter, events: pos, priorFailures: d.failedAttempts.length,
    readbacks: events.filter(e => e.event === 'retained').length, durationMs, releaseApproval: false };
}

export function readUpgrade() {
  const raw = read(join(root, 'docs/design/ops-web-zeus/p8-upgrade-acceptance.json'));
  assert.equal(sha(raw), upgradeSha256);
  return JSON.parse(raw);
}

export function auditUpgrade(d, dir) {
  verifyUpgrade(d);
  const attempts = [...d.failedAttempts, d];
  attempts.forEach((record, index) => {
    const raw = read(join(dir, 'run' + (index + 1) + '.jsonl'));
    assert.equal(sha(raw), record.rawSha256);
    const rows = raw.toString().trimEnd().split('\n').map(s => JSON.parse(s));
    if (record.exitCode === 0) assert.deepEqual(rows, d.events);
    else {
      assert.equal(rows[0].at, record.at);
      assert.deepEqual(rows.at(-2), record.cleanup);
      assert.equal(rows.at(-1).event, 'failed');
      assert.equal(rows.at(-1).at, record.failure);
      assert(index === 0 ? rows.at(-1).reason === 'JSONDecodeError' : rows.at(-1).reason.endsWith('HTTP 503, expected 200'));
    }
  });
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  assert(!args.length || args.length === 2 && args[0] === '--evidence-dir');
  const data = readUpgrade();
  const result = verifyUpgrade(data);
  if (args.length) auditUpgrade(data, resolve(args[1]));
  console.log(JSON.stringify({ ...result, privateFilesChecked: !!args.length }));
}
