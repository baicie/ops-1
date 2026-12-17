#!/usr/bin/env node
/**
 * TASK-60 counterfactuals. Each test is one of the eight acceptance cases from
 * the brief, driven through the real verifier rather than a copy of it.
 *
 * Run: node --test scripts/lib/release-artifact.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReleaseArtifact,
  verifyReleaseArtifact,
  validateReleaseArtifact,
  resolveDeploymentReference,
  computeCandidateId,
  platformManifest,
  immutableReference,
  VERIFICATION_STATE,
  SCOPE,
} from './release-artifact.mjs';

const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const D = (n) => `sha256:${String(n).padStart(64, '0')}`;
const REPO = 'ghcr.io/baicie/opsweave';

function manifest(over = {}) {
  return buildReleaseArtifact({
    source: { repository: 'baicie/ops-1', commitSha: SHA, gitTreeSha: TREE },
    build: {
      workflowId: '.github/workflows/staging-preview.yml',
      runId: '100',
      runAttempt: 1,
      buildConfiguration: 'staging-runtime',
      targetPlatform: 'linux/amd64',
    },
    artifact: {
      registryRepository: REPO,
      imageIndexDigest: D(1),
      platformManifests: [
        { platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) },
      ],
      pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(4) }],
    },
    buildInputs: { dockerfile: 'deployments/staging/Dockerfile', lockfile: 'pnpm-lock.yaml', rev: 1 },
    frozenAt: '2026-12-04T00:00:00Z',
    ...over,
  });
}

const platformReader = (target, over = {}) => async () => ({
  state: VERIFICATION_STATE.VERIFIED,
  indexDigest: target.imageIndexDigest,
  manifestDigest: target.platformManifests[0].manifestDigest,
  configDigest: target.platformManifests[0].configDigest,
  platform: 'linux/amd64',
  ...over,
});

const bundleReader = (bundle) => async () => ({ state: VERIFICATION_STATE.VERIFIED, digest: bundle.digest });

test('TASK-60 1. the same commit built twice has different artifact identities', () => {
  const first = manifest();
  const second = manifest({
    build: {
      workflowId: '.github/workflows/staging-preview.yml',
      runId: '101',
      runAttempt: 1,
      buildConfiguration: 'staging-runtime',
      targetPlatform: 'linux/amd64',
    },
    artifact: {
      registryRepository: REPO,
      imageIndexDigest: D(9),
      platformManifests: [
        { platform: 'linux/amd64', manifestDigest: D(8), configDigest: D(7) },
      ],
      pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(6) }],
    },
  });
  assert.equal(first.source.commitSha, second.source.commitSha);
  assert.notEqual(first.artifact.imageIndexDigest, second.artifact.imageIndexDigest);
  assert.notEqual(first.candidateId, second.candidateId,
    'two builds of one commit must not share a candidate identity');
});

test('TASK-60 2. a frozen candidate keeps naming its original digest', async () => {
  const frozen = manifest();
  const later = manifest({
    build: {
      workflowId: '.github/workflows/staging-preview.yml',
      runId: '200',
      runAttempt: 1,
      buildConfiguration: 'staging-runtime',
      targetPlatform: 'linux/amd64',
    },
    artifact: {
      registryRepository: REPO,
      imageIndexDigest: D(9),
      platformManifests: [
        { platform: 'linux/amd64', manifestDigest: D(8), configDigest: D(7) },
      ],
      pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(6) }],
    },
  });
  assert.equal(immutableReference(frozen.artifact), `${REPO}@${D(1)}`);
  assert.equal(immutableReference(later.artifact), `${REPO}@${D(9)}`);
  const result = await verifyReleaseArtifact(frozen, {
    registryReader: platformReader(frozen.artifact),
    bundleReader: bundleReader(frozen.artifact.pluginBundleDigests[0]),
  });
  assert.equal(result.scopes.PLATFORM_ARTIFACT, VERIFICATION_STATE.VERIFIED);
});

test('TASK-60 3. an overwritten tag is not a deployable identity', () => {
  const tagged = `${REPO}:${SHA}`;
  const refused = resolveDeploymentReference(tagged);
  assert.equal(refused.state, VERIFICATION_STATE.REFUSED);
  assert.match(refused.reason, /tag is not an artifact identity/);

  const accepted = resolveDeploymentReference(`${REPO}@${D(1)}`);
  assert.equal(accepted.state, VERIFICATION_STATE.VERIFIED);
  assert.equal(accepted.digest, D(1));
});

test('TASK-60 4. the original digest still verifies when it exists', async () => {
  const frozen = manifest();
  const result = await verifyReleaseArtifact(frozen, {
    registryReader: platformReader(frozen.artifact),
    bundleReader: bundleReader(frozen.artifact.pluginBundleDigests[0]),
  });
  assert.equal(result.state, VERIFICATION_STATE.VERIFIED);
  assert.equal(result.scopes.FULL_DEPLOYMENT, VERIFICATION_STATE.VERIFIED);
});

test('TASK-60 5. a missing digest is UNAVAILABLE, never an empty pass', async () => {
  const frozen = manifest();
  const result = await verifyReleaseArtifact(frozen, {
    registryReader: async () => ({ state: VERIFICATION_STATE.UNAVAILABLE, reason: 'manifest unknown' }),
    bundleReader: bundleReader(frozen.artifact.pluginBundleDigests[0]),
  });
  assert.equal(result.state, VERIFICATION_STATE.UNAVAILABLE);
  assert.equal(result.scopes.PLATFORM_ARTIFACT, VERIFICATION_STATE.UNAVAILABLE);
  assert.equal(result.scopes.FULL_DEPLOYMENT, VERIFICATION_STATE.REFUSED);
});

test('TASK-60 6. a multi-platform index verifies the selected manifest and config', async () => {
  const multi = manifest({
    artifact: {
      registryRepository: REPO,
      imageIndexDigest: D(1),
      platformManifests: [
        { platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) },
        { platform: 'linux/arm64', manifestDigest: D(5), configDigest: D(6) },
      ],
      pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(4) }],
    },
  });
  const amd = platformManifest(multi, 'linux/amd64');
  assert.equal(amd.manifestDigest, D(2));
  const arm = platformManifest(multi, 'linux/arm64');
  assert.equal(arm.configDigest, D(6));

  const bad = await verifyReleaseArtifact(multi, {
    registryReader: async () => ({
      state: VERIFICATION_STATE.VERIFIED,
      indexDigest: D(1),
      manifestDigest: D(5),
      configDigest: D(6),
      platform: 'linux/arm64',
    }),
    bundleReader: bundleReader(multi.artifact.pluginBundleDigests[0]),
  });
  assert.equal(bad.scopes.PLATFORM_ARTIFACT, VERIFICATION_STATE.MISMATCH,
    'an arm64 manifest must not satisfy a linux/amd64 target');
});

test('TASK-60 7. editing build identity invalidates the candidate binding', () => {
  const frozen = manifest();
  const edited = { ...frozen, build: { ...frozen.build, runAttempt: 2 } };
  const problems = validateReleaseArtifact(edited);
  assert.ok(problems.some((p) => /candidateId does not match/.test(p)), JSON.stringify(problems));
  assert.notEqual(computeCandidateId(edited), frozen.candidateId);
});

test('TASK-60 8. a bundle digest mismatch blocks full deployment verification', async () => {
  const frozen = manifest();
  const result = await verifyReleaseArtifact(frozen, {
    registryReader: platformReader(frozen.artifact),
    bundleReader: async (bundle) => ({ state: VERIFICATION_STATE.VERIFIED, digest: D(99) }),
  });
  assert.equal(result.scopes.PLATFORM_ARTIFACT, VERIFICATION_STATE.VERIFIED);
  assert.equal(result.scopes.PLUGIN_BUNDLE, VERIFICATION_STATE.MISMATCH);
  assert.equal(result.scopes.FULL_DEPLOYMENT, VERIFICATION_STATE.REFUSED);
  assert.notEqual(result.state, VERIFICATION_STATE.VERIFIED);
  assert.ok(result.refusals.some((r) => r.scope === SCOPE.BUNDLE && r.state === VERIFICATION_STATE.MISMATCH));
});

test('TASK-60 a platform-only candidate cannot claim plugin bundle verification', async () => {
  const platformOnly = manifest({
    artifact: {
      registryRepository: REPO,
      imageIndexDigest: D(1),
      platformManifests: [
        { platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) },
      ],
      pluginBundleDigests: [],
    },
  });
  const result = await verifyReleaseArtifact(platformOnly, {
    registryReader: platformReader(platformOnly.artifact),
    bundleReader: async () => ({ state: VERIFICATION_STATE.VERIFIED, digest: D(1) }),
  });
  assert.equal(result.scopes.PLATFORM_ARTIFACT, VERIFICATION_STATE.VERIFIED);
  assert.equal(result.scopes.PLUGIN_BUNDLE, VERIFICATION_STATE.UNAVAILABLE);
  assert.equal(result.scopes.FULL_DEPLOYMENT, VERIFICATION_STATE.REFUSED);
});

test('TASK-60 duplicate platform entries refuse candidate validation', () => {
  const frozen = manifest();
  frozen.artifact.platformManifests.push({ ...frozen.artifact.platformManifests[0] });
  const problems = validateReleaseArtifact(frozen);
  assert.ok(problems.some((problem) => /repeats linux\/amd64/.test(problem)), JSON.stringify(problems));
});
