// Offline packaging checks. No Docker daemon, signing keys or registry access.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../scripts/build-http-probe-plugin.sh', import.meta.url));
const output = execFileSync('mktemp', ['-d', join(tmpdir(), 'probe-build.XXXXXXXX')], { encoding: 'utf8' }).trim();

function prepare(overrides = {}, expectedFailure) {
  const { status, stdout, stderr } = spawnSync('bash', [script, 'prepare'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, TMPDIR: output,
      OPSWEAVE_REGISTRY: 'registry.example.invalid', OPSWEAVE_HTTP_PROBE_OUT: output,
      ...overrides,
    },
  });
  if (expectedFailure) {
    assert.notEqual(status, 0);
    assert.match(stderr, expectedFailure);
    return;
  }
  assert.equal(status, 0, stderr);
  return Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=')));
}

test('manifest and minimal offline build context match the contract', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.template.json', import.meta.url)));
  const example = JSON.parse(readFileSync(new URL('../../../contracts/examples/cluster-observation-v1.json', import.meta.url)));
  assert.deepEqual(manifest, example.manifest);
  const initial = prepare();
  assert.deepEqual(readdirSync(initial.context).sort(), [
    'Dockerfile', 'identity.mjs', 'package-lock.json', 'package.json', 'probe-ca.pem', 'probe.mjs', 'server.mjs',
  ]);
  assert.equal(readFileSync(join(initial.context, 'probe-ca.pem')).length, 0);
  assert.equal(initial.capabilityDigest, 'sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
  assert.match(initial.buildDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(prepare().buildDigest, initial.buildDigest);
  assert.notEqual(prepare({ OPSWEAVE_HTTP_PROBE_VERSION: '0.0.2' }).buildDigest, initial.buildDigest);
  assert.notEqual(prepare({ OPSWEAVE_IMAGE_PLATFORM: 'linux/arm64' }).buildDigest, initial.buildDigest);

  const root = rootCertificates.map(pem => new X509Certificate(pem)).find(cert => cert.ca);
  const path = join(output, 'test-root.pem');
  writeFileSync(path, root.toString());
  const isolated = prepare({ OPSWEAVE_HTTP_PROBE_CA_FILE: path });
  assert.notEqual(isolated.buildDigest, initial.buildDigest);
  assert.equal(readFileSync(join(isolated.context, 'probe-ca.pem'), 'utf8'), root.toString());
  writeFileSync(path, root.toString() + root.toString());
  prepare({ OPSWEAVE_HTTP_PROBE_CA_FILE: path }, /exactly one public CA/);
});

test('prepare refuses unpinned images, implicit registries and non-private outputs', () => {
  prepare({ OPSWEAVE_HTTP_PROBE_BASE_IMAGE: 'node:22' }, /pinned by digest/);
  prepare({ OPSWEAVE_REGISTRY: 'implicit' }, /explicit registry/);
  prepare({ OPSWEAVE_MANIFEST_PREFIX: 'https://registry.example.invalid' }, /invalid registry/);
  prepare({ OPSWEAVE_HTTP_PROBE_OUT: fileURLToPath(new URL('../', import.meta.url)) }, /outside the repository/);
  prepare({ OPSWEAVE_HTTP_PROBE_VERSION: '../other' }, /invalid plugin version/);
});
