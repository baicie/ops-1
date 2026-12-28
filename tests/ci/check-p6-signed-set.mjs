// P6 offline audit. The public receipt contains both trust roots and signed
// descriptors. Raw ZIPs and layers are checked only with --evidence-dir.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeText } from './lib/evidence-sanitize.mjs';
import { isEntryPoint } from './lib/is-entry-point.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const design = join(root, 'docs/design/ops-web-zeus');
export const signedSetSha256 = 'db4215921116f21f894a0a1a440f3d970c61274ac39baa3022d22ecbb2ef188b';
const repos = { 'hello-ops': 'hello-ts', 'data-catalog': 'data-catalog', 'data-integration': 'data-integration' };
const registry = 'localhost:51479';
const platform = { architecture: 'amd64', os: 'linux' };
const media = 'application/vnd.oci.image.';
const entry = 'frontend/remoteEntry.zeus-v1.js';
const index = 'frontend/asset-index.json';
const sha = blob => createHash('sha256').update(blob).digest('hex');
const digest = blob => 'sha256:' + sha(blob);
const canonical = v => JSON.stringify(v, (_, obj) => obj && typeof obj === 'object' && !Array.isArray(obj)
  ? Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]])) : obj);
const descriptor = (blob, kind) => ({ digest: digest(blob), size: Buffer.byteLength(blob), mediaType: media + kind });
const keys = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), [...names].sort());

function read(path) {
  const info = lstatSync(path);
  assert(info.isFile() && info.size <= 4 * 1024 * 1024, 'expected a bounded regular file');
  return readFileSync(path);
}

export function assertPublicReceipt(data) {
  const text = JSON.stringify(data);
  // Never include the suspect bytes in an assertion message.
  assert(sanitizeText(text) === text && !/(?:\/Users\/|\/private\/|\/tmp\/|:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|private key|cookie|password|credential|bearer|secret|token)/i.test(text),
    'private information in receipt');
}

function bundleEvidence(bundle, name, ref, publisher, entryPin) {
  const { manifest, payloadIndex, assetIndex, signature } = bundle;
  const template = JSON.parse(read(join(root, 'plugins', name, 'manifest.template.json')));
  const asset = JSON.parse(assetIndex).assets[0];
  assert(Number.isInteger(asset.size) && asset.size > 0 && asset.size <= 1024 * 1024);
  assert.deepEqual(JSON.parse(assetIndex), { version: '1', assets: [{ path: entry, sha256: 'sha256:' + entryPin, size: asset.size }] });
  const files = [{ path: index, sha256: digest(assetIndex), size: Buffer.byteLength(assetIndex) }, asset];
  assert.deepEqual(payloadIndex, { version: '1', files });
  template.artifactDigest = digest(canonical(files));
  template.backend.imageRef = ref;
  template.frontend.assetIndexDigest = digest(assetIndex);
  template.frontend.remoteEntryDigest = asset.sha256;
  assert.deepEqual(manifest, template, 'plugin manifest, payload or repository differs');
  const message = Buffer.from(['opsweave.plugin.v1', manifest.artifactDigest, digest(canonical(manifest)), ''].join('\n'));
  assert.match(signature, /^[a-f0-9]{128}$/);
  assert(verify(null, message, publisher, Buffer.from(signature, 'hex')), 'invalid publisher signature');
}

export function verifySignedSet(data) {
  assertPublicReceipt(data);
  assert.equal(data.scope, 'offline-signature-verification');
  assert.deepEqual(data.notRun, ['base-layer-regeneration', 'docker-load', 'native-signature-check', 'node-scheduling']);
  assert.equal(data.builder, digest(read(join(root, 'tests/acceptance/p6-plugin-build.py'))));
  const { release, publicKey, publicPublisherKey, signatures, configs, manifests, indices } = data.signed;
  const { images, files, pluginZips, buildDigests } = release;
  const names = Object.keys(repos);
  for (const map of [images, pluginZips, buildDigests, configs, manifests, indices, data.bundles]) keys(map, names);
  const signer = createPublicKey(publicKey);
  assert.equal(signer.asymmetricKeyType, 'ed25519');
  assert.equal(sha(publicKey), 'f736a947173649f0f93cf07cf1c2484180bf8ba7c74478cd427ec3dd11bf7504');
  assert.match(publicPublisherKey, /^[a-f0-9]{64}$/);
  const raw = Buffer.from(publicPublisherKey, 'hex');
  const publisher = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') } });
  assert(!publisher.equals(signer), 'independent keys required');
  assert.equal(sha(raw), '652f43bc0b0bd8adebd79e68b75b1c09cacd3ab872e99f7191627ff3d255af2c');
  const checks = {};
  function check(label, value) {
    const sig = Buffer.from(signatures[label], 'base64');
    const message = Buffer.from(canonical(value));
    assert.equal(sig.toString('base64'), signatures[label]);
    assert(verify(null, message, signer, sig), 'invalid OCI signature');
    assert(!verify(null, Buffer.concat([message, Buffer.of(32)]), signer, sig));
    assert(!verify(null, message, publisher, sig));
    checks[label + '/altered'] = checks[label + '/wrong-signer'] = 'rejected';
    return digest(sig);
  }
  keys(signatures, ['release', ...names.flatMap(n => [n, n + '/index'])]);
  check('release', release);
  assert.equal(data.releasePin, digest(canonical(release)));
  assert.equal(release.registry, registry);
  assert.equal(release.productionAuthorized, false);
  assert.equal(release.scope, 'isolated-development-only');
  assert.equal(release.publisher, 'trusted-team');
  assert.equal(release.signatureAlgorithm, 'Ed25519');
  assert.equal(release.ociPublicKeyDigest, digest(publicKey));
  assert.equal(release.publisherFingerprint, digest(raw));
  const base = JSON.parse(read(join(design, 'p3-site-acceptance.json'))).signed.release.base;
  assert.deepEqual(release.base, base);
  const c5 = JSON.parse(read(join(design, 'p345-c5-acceptance.json'))).artifacts;
  assert.equal(sha(read(join(root, 'pnpm-lock.yaml'))), c5.frozenLock);
  const collected = {
    'oci.pub.pem': digest(publicKey), 'publisher.pub': digest(publicPublisherKey + '\n'),
    'publisher.fingerprint': digest(digest(raw) + '\n'),
  };
  for (const name of names) {
    const config = configs[name];
    const single = descriptor(canonical(manifests[name]), 'manifest.v1+json');
    const multiple = descriptor(canonical(indices[name]), 'index.v1+json');
    const layer = images[name].layer;
    const ref = registry + '/opsweave/' + repos[name] + '@';
    const cmd = ['/usr/local/bin/node', '/app/server.mjs'];
    assert.equal(layer.mediaType, media + 'layer.v1.tar');
    assert.match(layer.digest, /^sha256:[a-f0-9]{64}$/);
    assert(Number.isSafeInteger(layer.size) && layer.size > 0 && layer.size <= 4 * 1024 * 1024);
    assert.deepEqual(images[name], { ...single, ref: ref + single.digest, layer, cmd,
      index: { ...multiple, ref: ref + multiple.digest } });
    assert.deepEqual(indices[name], { schemaVersion: 2, mediaType: multiple.mediaType, manifests: [{ ...single, platform }] });
    assert.deepEqual(manifests[name], { schemaVersion: 2, mediaType: single.mediaType,
      config: descriptor(canonical(config), 'config.v1+json'), layers: [base, layer] });
    const modules = ['server.mjs'];
    if (name !== 'hello-ops') modules.push('identity.mjs');
    if (name === 'data-catalog') modules.push('quality.mjs');
    const backend = join(root, 'plugins', name, name === 'hello-ops' ? 'backend-ts' : 'backend');
    assert.equal(buildDigests[name], digest(Buffer.concat(modules.map(file => read(join(backend, file))))));
    const spec = data.bundles[name].manifest;
    assert.deepEqual(config.rootfs, { type: 'layers', diff_ids: [base.digest, layer.digest] });
    assert.deepEqual({ os: config.os, architecture: config.architecture }, platform);
    assert.deepEqual(config.config, { User: '65532:65532', Cmd: cmd, WorkingDir: '/app', ExposedPorts: { '8080/tcp': {} },
      Env: ['PATH=/usr/local/bin:/usr/bin:/bin', 'NODE_ENV=production', 'PORT=8080', 'OPSWEAVE_PLUGIN_ID=' + spec.id,
        'OPSWEAVE_PLUGIN_VERSION=0.0.1', 'OPSWEAVE_CAPABILITY_DIGEST=' + digest(canonical(spec.provides)),
        'OPSWEAVE_BUILD_DIGEST=' + buildDigests[name]] });
    collected[name + '/manifest.sig'] = check(name, manifests[name]);
    collected[name + '/index.sig'] = check(name + '/index', indices[name]);
    collected[name + '/manifest.json'] = single.digest;
    collected[name + '/index.json'] = multiple.digest;
    collected[name + '/config.json'] = digest(canonical(config));
    collected[name + '/layer.tar'] = layer.digest;
    assert.equal(pluginZips[name], name + '-0.0.1.plugin.zip');
    assert.match(files[pluginZips[name]], /^sha256:[a-f0-9]{64}$/);
    collected[pluginZips[name]] = files[pluginZips[name]];
    bundleEvidence(data.bundles[name], name, ref + single.digest, publisher, c5.entries[name]);
    for (const item of ['manifest.json', entry, index, 'signatures/publisher.sig']) checks[name + '/altered/' + item] = 'rejected';
    checks[name + '/wrong-repository'] = 'rejected';
  }
  assert.deepEqual(files, collected, 'transfer inventory');
  assert.deepEqual(data.tests, checks, 'offline rejection evidence');
  assert.equal(sha(JSON.stringify(data, null, 2) + '\n'), signedSetSha256, 'signed set receipt changed');
  return { releasePin: data.releasePin, manifests: names.length, indices: names.length,
    bundles: names.length, transferPins: Object.keys(collected).length, recordedRejections: Object.keys(checks).length };
}

export function readSignedSet() {
  const raw = read(join(design, 'p6-signed-set.json'));
  assert.equal(sha(raw), signedSetSha256);
  return JSON.parse(raw);
}

export function auditTransfer(data, dir) {
  verifySignedSet(data);
  const folder = join(dir, 'transfer');
  const actual = {};
  function walk(relative) {
    const path = join(folder, relative);
    assert(lstatSync(path).isDirectory());
    for (const item of readdirSync(path, { withFileTypes: true })) {
      const key = join(relative, item.name);
      if (item.isDirectory() && !relative && Object.hasOwn(repos, item.name)) walk(key);
      else {
        assert(item.isFile() && (Object.hasOwn(data.signed.release.files, key) || ['release.json', 'release.sig'].includes(key)),
          'unknown transfer entry');
        actual[key] = digest(read(join(folder, key)));
      }
    }
  }
  walk('');
  const { release, signatures } = data.signed;
  assert.deepEqual(actual, { ...release.files, 'release.json': data.releasePin,
    'release.sig': digest(Buffer.from(signatures.release, 'base64')) });
  for (const name of Object.keys(repos)) {
    assert.equal(lstatSync(join(folder, name, 'layer.tar')).size, release.images[name].layer.size);
  }
  const map = fn => Object.fromEntries(Object.keys(repos).map(name => [name, fn(name)]));
  const metadata = JSON.parse(read(join(dir, 'metadata.json')));
  assertPublicReceipt(metadata);
  assert.deepEqual(metadata, {
    base: release.base.digest, publicKeyPin: release.ociPublicKeyDigest, releasePin: data.releasePin,
    publisherFingerprint: release.publisherFingerprint, refs: map(n => release.images[n].ref),
    zipPins: map(n => release.files[release.pluginZips[n]]), scope: release.scope, alteredRejected: true, verified: true,
  });
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  assert(!args.length || args.length === 2 && args[0] === '--evidence-dir');
  const data = readSignedSet();
  const result = verifySignedSet(data);
  if (args.length) auditTransfer(data, resolve(args[1]));
  console.log(JSON.stringify({ ...result, privateFilesChecked: !!args.length }));
}
