#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidateFromEvidence } from './build-candidate-manifest.mjs';
import { validateReleaseArtifact } from '../lib/release-artifact.mjs';

const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const D = (n) => `sha256:${String(n).padStart(64, '0')}`;

const validReadback = (over = {}) => ({
  registry: 'ghcr.io',
  repository: 'baicie/opsweave',
  targetPlatform: 'linux/amd64',
  observedIndexDigest: D(1),
  observedManifestDigest: D(2),
  observedConfigDigest: D(3),
  observedPlatform: 'linux/amd64',
  verificationState: 'VERIFIED',
  reasonCode: 'MATCHES_PLATFORM_MANIFEST',
  checkedAt: '2026-12-15T00:00:00Z',
  ...over,
});

const validBundleEvidence = (over = {}) => ({
  state: 'VERIFIED',
  bundles: [
    { bundleId: 'opsweave.data-catalog@0.0.1', digest: D(4), observedDigest: D(4) },
    { bundleId: 'opsweave.data-integration@0.0.1', digest: D(5), observedDigest: D(5) },
  ],
  ...over,
});

test('builds a schema-valid candidate manifest with registry and bundle evidence', () => {
  const candidate = candidateFromEvidence({
    repository: 'baicie/ops-1',
    commitSha: SHA,
    gitTreeSha: TREE,
    workflowId: '.github/workflows/staging-preview.yml',
    runId: '12345',
    runAttempt: 1,
    registryRepository: 'ghcr.io/baicie/opsweave',
    readback: validReadback(),
    bundleEvidence: validBundleEvidence(),
    buildInputs: { lockfile: D(9) },
    frozenAt: '2026-12-15T00:00:00Z',
  });
  assert.deepEqual(validateReleaseArtifact(candidate), []);
  assert.equal(candidate.artifact.pluginBundleDigests.length, 2);
  assert.equal(candidate.artifact.platformManifests[0].configDigest, D(3));
});

test('refuses to freeze a candidate when registry config digest is missing', () => {
  assert.throws(
    () => candidateFromEvidence({
      repository: 'baicie/ops-1',
      commitSha: SHA,
      gitTreeSha: TREE,
      workflowId: '.github/workflows/staging-preview.yml',
      runId: '12345',
      runAttempt: 1,
      registryRepository: 'ghcr.io/baicie/opsweave',
      readback: validReadback({ observedConfigDigest: null }),
    }),
    /observedConfigDigest is missing or invalid/,
  );
});

test('refuses to freeze a candidate when registry state is not VERIFIED', () => {
  assert.throws(
    () => candidateFromEvidence({
      repository: 'baicie/ops-1',
      commitSha: SHA,
      gitTreeSha: TREE,
      workflowId: '.github/workflows/staging-preview.yml',
      runId: '12345',
      runAttempt: 1,
      registryRepository: 'ghcr.io/baicie/opsweave',
      readback: validReadback({ verificationState: 'ACCESS_DENIED', reasonCode: 'HTTP_403' }),
    }),
    /ACCESS_DENIED/,
  );
});

test('refuses to freeze a candidate when bundle evidence has a mismatched digest', () => {
  assert.throws(
    () => candidateFromEvidence({
      repository: 'baicie/ops-1',
      commitSha: SHA,
      gitTreeSha: TREE,
      workflowId: '.github/workflows/staging-preview.yml',
      runId: '12345',
      runAttempt: 1,
      registryRepository: 'ghcr.io/baicie/opsweave',
      readback: validReadback(),
      bundleEvidence: validBundleEvidence({
        bundles: [{ bundleId: 'opsweave.data-catalog@0.0.1', digest: D(4), observedDigest: D(9) }],
      }),
    }),
    /unverified or invalid/,
  );
});

test('CLI generates a valid candidate manifest file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-candidate-test-'));
  try {
    const readbackPath = join(dir, 'readback.json');
    const bundlePath = join(dir, 'bundle.json');
    const inputPath = join(dir, 'Dockerfile');
    const outPath = join(dir, 'candidate.json');
    writeFileSync(readbackPath, JSON.stringify(validReadback()));
    writeFileSync(bundlePath, JSON.stringify(validBundleEvidence()));
    writeFileSync(inputPath, 'FROM scratch\n');
    execFileSync(process.execPath, [
      'scripts/ci/build-candidate-manifest.mjs',
      '--repository', 'baicie/ops-1',
      '--commit-sha', SHA,
      '--git-tree-sha', TREE,
      '--workflow-id', '.github/workflows/staging-preview.yml',
      '--run-id', '12345',
      '--run-attempt', '1',
      '--registry-repository', 'ghcr.io/baicie/opsweave',
      '--registry-readback', readbackPath,
      '--bundle-evidence', bundlePath,
      '--build-input-file', inputPath,
      '--out', outPath,
    ]);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.deepEqual(validateReleaseArtifact(written), []);
    assert.equal(written.artifact.pluginBundleDigests.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
