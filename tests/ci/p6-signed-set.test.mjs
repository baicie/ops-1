import assert from 'node:assert/strict';
import test from 'node:test';
import { readSignedSet, verifySignedSet } from './check-p6-signed-set.mjs';

const record = readSignedSet();
test('P6 independently verifies the signed release, descriptors and publisher statements', () => {
  assert.deepEqual(verifySignedSet(record), {
    releasePin: record.releasePin, manifests: 3, indices: 3, bundles: 3, transferPins: 24, recordedRejections: 29,
  });
});

const flip = s => (s[0] === '0' ? '1' : '0') + s.slice(1);
const name = 'data-integration';
for (const [label, mutate] of [
  ['altered public publisher key', d => d.signed.publicPublisherKey = flip(d.signed.publicPublisherKey)],
  ['release signed with a manifest signature', d => d.signed.signatures.release = d.signed.signatures[name]],
  ['index signed with a manifest signature', d => d.signed.signatures[name + '/index'] = d.signed.signatures[name]],
  ['manifest signed with an index signature', d => d.signed.signatures[name] = d.signed.signatures[name + '/index']],
  ['publisher signature substitution', d => d.bundles[name].signature = d.bundles['hello-ops'].signature],
  ['modified runtime user', d => d.signed.configs[name].config.User = '0:0'],
  ['wrong architecture in the signed index', d => d.signed.indices[name].manifests[0].platform.architecture = 'arm64'],
  ['layer order reversed', d => d.signed.manifests[name].layers.reverse()],
  ['same digest in another repository', d => d.bundles[name].manifest.backend.imageRef =
    d.bundles[name].manifest.backend.imageRef.replace(name, 'other')],
  ['index promoted instead of tested manifest', d => d.bundles[name].manifest.backend.imageRef = d.signed.release.images[name].index.ref],
  ['asset index altered by one byte', d => d.bundles[name].assetIndex += ' '],
  ['wrong payload size', d => d.bundles[name].payloadIndex.files[0].size++],
  ['ZIP omitted from transfer', d => delete d.signed.release.files[d.signed.release.pluginZips[name]]],
  ['traversal name injected', d => d.signed.release.files['../file'] = d.releasePin],
  ['claiming production approval', d => d.signed.release.productionAuthorized = true],
  ['dropping a negative control', d => delete d.tests['release/altered']],
  ['claiming Docker validation', d => d.notRun = []],
  ['private identifier leaked', d => d.debug = '00000000-0000-4000-8000-000000000000'],
]) {
  test('P6 rejects ' + label, () => {
    const copy = structuredClone(record);
    mutate(copy);
    // A catch-all file pin alone would not exercise the independent checks.
    assert.throws(() => verifySignedSet(copy), error => error instanceof assert.AssertionError && !error.message.includes('signed set receipt changed'));
  });
}
