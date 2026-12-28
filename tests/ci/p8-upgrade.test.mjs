import assert from 'node:assert/strict';
import test from 'node:test';
import { readUpgrade, verifyUpgrade } from './check-p8-upgrade.mjs';

const record = readUpgrade();
const event = (d, name, n = 0) => d.events.filter(e => e.event === name)[n];

test('P8.1 replays seven readbacks, both failed attempts and the complete final timeline', () => {
  assert.deepEqual(verifyUpgrade(record), {
    scope: 'P8.1-local-dev-only', adapter: 'dev-only-protocol-fixture-no-oci',
    events: 27, priorFailures: 2, readbacks: 7, durationMs: 132163, releaseApproval: false,
  });
});

for (const [label, mutate] of [
  ['a missing failed attempt', d => d.failedAttempts.pop()],
  ['a prior database left running', d => d.failedAttempts[0].cleanup.privateDatabaseRemoved = false],
  ['a private endpoint', d => d.debug = '127.0.0.1'],
  ['a local adapter presented as OCI', d => d.events[0].oci = true],
  ['a different signed set', d => d.events[0].releasePin = d.rawSha256],
  ['plugin listening outside loopback', d => event(d, 'plugin-source').loopbackSha256 = event(d, 'plugin-source').sourceSha256],
  ['same ZIP relabeled as another version', d => event(d, 'private-bundles').zips['0.0.2'] = event(d, 'private-bundles').zips['0.0.1']],
  ['bad signature accepted', d => event(d, 'signature-refused').status = 202],
  ['schema refusal presented as plugin downgrade', d => event(d, 'schema-downgrade-refused').code = 'PLUGIN_DOWNGRADE'],
  ['no runtime mismatch', d => event(d, 'runtime-mismatch').actual = '0.0.2'],
  ['timeout without a full 90 seconds', d => event(d, 'startup-timeout').elapsedSeconds = 89],
  ['expired candidate activated', d => event(d, 'activation-refused', 1).status = 200],
  ['unconfirmed cleanup that discarded identity', d => event(d, 'cleanup-unconfirmed').devProcessIdRetained = false],
  ['process still running', d => event(d, 'candidate-stopped', 1).processExited = false],
  ['stopped inferred from silence', d => event(d, 'heartbeat-lost').state = 'STOPPED'],
  ['forward while unreachable', d => event(d, 'heartbeat-lost').forwards = 1],
  ['ready before desired START', d => event(d, 'heartbeat-restored').nodeInstanceIntent.pop()],
  ...['generation', 'instanceDigest', 'revisionDigest', 'sqlDigest', 'recordDigest'].map(key => [
    'changed ' + key + ' after recovery', d => event(d, 'retained', 6)[key] = d.rawSha256]),
  ['missing final cleanup', d => event(d, 'closed').kernelExited = false],
  ['a changed event log', d => d.rawSha256 = d.failedAttempts[0].rawSha256],
  ['an unapproved release', d => d.releaseApproval = true],
]) {
  test('P8.1 rejects ' + label, () => {
    const copy = structuredClone(record);
    mutate(copy);
    assert.throws(() => verifyUpgrade(copy), error => error instanceof assert.AssertionError && !error.message.includes('upgrade receipt changed'));
  });
}
