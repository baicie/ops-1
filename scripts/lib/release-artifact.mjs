#!/usr/bin/env node
/**
 * TASK-60: source identity, build identity and artifact identity are three
 * different facts. A SHA tag is a name; it is not an artifact.
 *
 * Measured defect: commit ea4bbcd3 was published under the same tag twice with
 * index digests sha256:7596e464... and sha256:1c6059e0... because the nightly
 * workflow rebuilt the same commit and overwrote the tag. The registry adapter
 * could report MISMATCH, but nothing stopped a deployment from asking for the
 * tag and receiving whichever build had written it last.
 *
 * This module builds and verifies `opsweave.release-artifact/v1`. It does not
 * talk to a registry itself; callers pass readers so the check is against an
 * observed fact rather than a field the manifest wrote about itself.
 */
import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = '1';
export const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
export const COMMIT_RE = /^[a-f0-9]{40}$/;
export const CANDIDATE_RE = /^ra1:[a-f0-9]{64}$/;

export const SCOPE = Object.freeze({
  PLATFORM: 'PLATFORM_ARTIFACT',
  BUNDLE: 'PLUGIN_BUNDLE',
  FULL_DEPLOYMENT: 'FULL_DEPLOYMENT',
});

export const VERIFICATION_STATE = Object.freeze({
  VERIFIED: 'VERIFIED',
  MISMATCH: 'MISMATCH',
  UNAVAILABLE: 'UNAVAILABLE',
  UNKNOWN: 'UNKNOWN',
  REFUSED: 'REFUSED',
});

/** Stable JSON: object keys sorted recursively, so a hash cannot depend on key order. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

export function buildInputsFingerprint(inputs) {
  return sha256(canonicalJson(inputs));
}

/**
 * candidateId binds every identity field that decides which bytes a release
 * means. Two builds of the same commit therefore cannot share a candidate.
 */
export function computeCandidateId(manifest) {
  return `ra1:${sha256(canonicalJson({
    source: manifest.source,
    build: manifest.build,
    artifact: manifest.artifact,
  })).slice('sha256:'.length)}`;
}

export function immutableReference(artifact) {
  return `${artifact.registryRepository}@${artifact.imageIndexDigest}`;
}

/**
 * A deploy reference must name bytes. `repo:sha` is a tag lookup: it can be
 * moved by a later build, which is exactly the defect this contract closes.
 */
export function resolveDeploymentReference(reference) {
  if (typeof reference !== 'string' || reference.length === 0) {
    return { state: VERIFICATION_STATE.REFUSED, reason: 'empty reference' };
  }
  const at = reference.lastIndexOf('@');
  if (at <= 0 || !DIGEST_RE.test(reference.slice(at + 1))) {
    return {
      state: VERIFICATION_STATE.REFUSED,
      reason: `reference ${JSON.stringify(reference)} is not repository@sha256:<64 hex>; a tag is not an artifact identity`,
    };
  }
  return {
    state: VERIFICATION_STATE.VERIFIED,
    reference,
    repository: reference.slice(0, at),
    digest: reference.slice(at + 1),
  };
}

export function platformManifest(manifest, platform) {
  return (manifest.artifact?.platformManifests ?? []).find((entry) => entry.platform === platform) ?? null;
}

function isDigest(value) {
  return typeof value === 'string' && DIGEST_RE.test(value);
}

function requireString(value, field, problems) {
  if (typeof value !== 'string' || value.length === 0) problems.push(`${field} is missing`);
}

/**
 * Structural validation. This deliberately does NOT award any verification
 * state: a document that describes digests is not evidence that they exist.
 */
export function validateReleaseArtifact(manifest) {
  const problems = [];
  if (!manifest || typeof manifest !== 'object') return ['manifest is not an object'];
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    problems.push(`schemaVersion is ${JSON.stringify(manifest.schemaVersion)}, expected ${JSON.stringify(SCHEMA_VERSION)}`);
  }
  if (!CANDIDATE_RE.test(manifest.candidateId ?? '')) problems.push('candidateId is not ra1:<64 hex>');

  const source = manifest.source ?? {};
  requireString(source.repository, 'source.repository', problems);
  if (!COMMIT_RE.test(source.commitSha ?? '')) problems.push('source.commitSha is not 40-hex');
  if (!COMMIT_RE.test(source.gitTreeSha ?? '')) problems.push('source.gitTreeSha is not 40-hex');

  const build = manifest.build ?? {};
  requireString(build.workflowId, 'build.workflowId', problems);
  if (!/^[0-9]+$/.test(String(build.runId ?? ''))) problems.push('build.runId is not numeric');
  if (!Number.isInteger(build.runAttempt) || build.runAttempt < 1) problems.push('build.runAttempt is not a positive integer');
  requireString(build.buildConfiguration, 'build.buildConfiguration', problems);
  requireString(build.targetPlatform, 'build.targetPlatform', problems);
  if (!isDigest(build.buildInputsFingerprint)) problems.push('build.buildInputsFingerprint is not a sha256 digest');

  const artifact = manifest.artifact ?? {};
  requireString(artifact.registryRepository, 'artifact.registryRepository', problems);
  if (!isDigest(artifact.imageIndexDigest)) problems.push('artifact.imageIndexDigest is not a sha256 digest');
  if (!Array.isArray(artifact.platformManifests) || artifact.platformManifests.length === 0) {
    problems.push('artifact.platformManifests is empty');
  } else {
    const platforms = new Set();
    for (const [index, entry] of artifact.platformManifests.entries()) {
      if (!entry || typeof entry !== 'object') {
        problems.push(`artifact.platformManifests[${index}] is not an object`);
        continue;
      }
      requireString(entry.platform, `artifact.platformManifests[${index}].platform`, problems);
      if (!/^[a-z0-9]+\/[a-z0-9]+$/.test(entry.platform ?? '')) {
        problems.push(`artifact.platformManifests[${index}].platform is not os/architecture`);
      } else if (platforms.has(entry.platform)) {
        problems.push(`artifact.platformManifests repeats ${entry.platform}`);
      } else {
        platforms.add(entry.platform);
      }
      if (!isDigest(entry.manifestDigest)) problems.push(`artifact.platformManifests[${index}].manifestDigest is not a sha256 digest`);
      if (!isDigest(entry.configDigest)) problems.push(`artifact.platformManifests[${index}].configDigest is not a sha256 digest`);
    }
  }
  if (!Array.isArray(artifact.pluginBundleDigests)) {
    problems.push('artifact.pluginBundleDigests is not an array');
  } else {
    const seen = new Set();
    for (const [index, entry] of artifact.pluginBundleDigests.entries()) {
      if (!entry || typeof entry !== 'object') {
        problems.push(`artifact.pluginBundleDigests[${index}] is not an object`);
        continue;
      }
      requireString(entry.bundleId, `artifact.pluginBundleDigests[${index}].bundleId`, problems);
      if (!isDigest(entry.digest)) problems.push(`artifact.pluginBundleDigests[${index}].digest is not a sha256 digest`);
      if (entry.bundleId) {
        if (seen.has(entry.bundleId)) problems.push(`artifact.pluginBundleDigests repeats ${entry.bundleId}`);
        seen.add(entry.bundleId);
      }
    }
  }

  if (!Array.isArray(manifest.verificationEvidence)) {
    problems.push('verificationEvidence is not an array');
  }
  requireString(manifest.frozenAt, 'frozenAt', problems);

  const derived = computeCandidateId(manifest);
  if (manifest.candidateId !== derived) {
    problems.push(`candidateId does not match its identity fields (derived ${derived})`);
  }
  return problems;
}

/**
 * A candidate may only be attached to the build that produced it. This is the
 * check that stops a receipt for attempt 2 from elevating a candidate frozen by
 * attempt 1: both can exist, and only one of them is the run being certified.
 */
export function validateCandidateAgainstRun(manifest, { commitSha, runId, runAttempt }) {
  const problems = [];
  if (manifest?.source?.commitSha !== commitSha) {
    problems.push(`candidate source ${manifest?.source?.commitSha} is not the receipt subject ${commitSha}`);
  }
  if (String(manifest?.build?.runId) !== String(runId)) {
    problems.push(`candidate build.runId is ${manifest?.build?.runId}, but this receipt cites run ${runId}`);
  }
  if (String(manifest?.build?.runAttempt) !== String(runAttempt)) {
    problems.push(`candidate build.runAttempt is ${manifest?.build?.runAttempt}, but this run is attempt ${runAttempt}`);
  }
  return problems;
}

/**
 * Build a frozen candidate from observed facts.
 *
 * `inputs` is whatever the build pipeline considers its inputs (Dockerfile,
 * lockfiles, bundle set). Their canonical fingerprint is recorded so two builds
 * of the same source with different inputs are visibly different candidates.
 */
export function buildReleaseArtifact({
  source,
  build,
  artifact,
  buildInputs,
  verificationEvidence = [],
  frozenAt = new Date().toISOString(),
}) {
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    candidateId: '',
    source: {
      repository: source.repository,
      commitSha: source.commitSha,
      gitTreeSha: source.gitTreeSha,
    },
    build: {
      workflowId: build.workflowId,
      runId: String(build.runId),
      runAttempt: build.runAttempt,
      buildConfiguration: build.buildConfiguration,
      targetPlatform: build.targetPlatform,
      buildInputsFingerprint: buildInputsFingerprint(buildInputs),
    },
    artifact: {
      registryRepository: artifact.registryRepository,
      imageIndexDigest: artifact.imageIndexDigest,
      platformManifests: artifact.platformManifests.map((entry) => ({
        platform: entry.platform,
        manifestDigest: entry.manifestDigest,
        configDigest: entry.configDigest,
      })),
      pluginBundleDigests: (artifact.pluginBundleDigests ?? []).map((entry) => ({
        bundleId: entry.bundleId,
        digest: entry.digest,
      })),
    },
    verificationEvidence,
    frozenAt,
  };
  manifest.candidateId = computeCandidateId(manifest);
  return manifest;
}

function refusal(scope, state, reason) {
  return { scope, state, reason };
}

/**
 * Verify a candidate against observed readers.
 *
 * @param {object} manifest
 * @param {object} opts
 * @param {(artifact: object, target: object) => Promise<object>} opts.registryReader
 *        returns {state, indexDigest, manifestDigest, configDigest, platform}
 * @param {(bundle: object) => Promise<object>} [opts.bundleReader]
 *        returns {state, digest}
 * @returns {Promise<{state: string, scopes: object, problems: string[], refusals: object[]}>}
 */
export async function verifyReleaseArtifact(manifest, { registryReader, bundleReader = null } = {}) {
  const problems = validateReleaseArtifact(manifest);
  const refusals = [];
  const scopes = {
    PLATFORM_ARTIFACT: VERIFICATION_STATE.UNKNOWN,
    PLUGIN_BUNDLE: VERIFICATION_STATE.UNKNOWN,
    FULL_DEPLOYMENT: VERIFICATION_STATE.UNKNOWN,
  };
  if (problems.length) {
    refusals.push(refusal(SCOPE.PLATFORM, VERIFICATION_STATE.REFUSED, problems.join('; ')));
    return { state: VERIFICATION_STATE.REFUSED, scopes, problems, refusals };
  }

  if (typeof registryReader !== 'function') {
    refusals.push(refusal(SCOPE.PLATFORM, VERIFICATION_STATE.UNKNOWN,
      'no registry reader: a manifest cannot verify its own digests'));
    scopes.PLATFORM_ARTIFACT = VERIFICATION_STATE.UNKNOWN;
  } else {
    const target = platformManifest(manifest, manifest.build.targetPlatform);
    if (!target) {
      problems.push(`no platformManifests entry for target ${manifest.build.targetPlatform}`);
      refusals.push(refusal(SCOPE.PLATFORM, VERIFICATION_STATE.REFUSED, problems[problems.length - 1]));
      scopes.PLATFORM_ARTIFACT = VERIFICATION_STATE.REFUSED;
    } else {
      let readback;
      try {
        readback = await registryReader(manifest.artifact, target);
      } catch (error) {
        readback = { state: VERIFICATION_STATE.UNAVAILABLE, reason: String(error.message || error) };
      }
      if (!readback || readback.state !== VERIFICATION_STATE.VERIFIED) {
        const state = readback?.state ?? VERIFICATION_STATE.UNKNOWN;
        scopes.PLATFORM_ARTIFACT = state;
        refusals.push(refusal(SCOPE.PLATFORM, state,
          readback?.reason ?? `registry readback returned ${state}`));
      } else {
        const mismatches = [];
        if (readback.indexDigest !== manifest.artifact.imageIndexDigest) {
          mismatches.push(`index ${readback.indexDigest} != ${manifest.artifact.imageIndexDigest}`);
        }
        if (readback.manifestDigest !== target.manifestDigest) {
          mismatches.push(`manifest ${readback.manifestDigest} != ${target.manifestDigest}`);
        }
        if (readback.configDigest !== target.configDigest) {
          mismatches.push(`config ${readback.configDigest} != ${target.configDigest}`);
        }
        if (readback.platform && readback.platform !== manifest.build.targetPlatform) {
          mismatches.push(`platform ${readback.platform} != ${manifest.build.targetPlatform}`);
        }
        if (mismatches.length) {
          scopes.PLATFORM_ARTIFACT = VERIFICATION_STATE.MISMATCH;
          refusals.push(refusal(SCOPE.PLATFORM, VERIFICATION_STATE.MISMATCH, mismatches.join('; ')));
        } else {
          scopes.PLATFORM_ARTIFACT = VERIFICATION_STATE.VERIFIED;
        }
      }
    }
  }

  const bundles = manifest.artifact.pluginBundleDigests;
  if (scopes.PLATFORM_ARTIFACT !== VERIFICATION_STATE.VERIFIED) {
    scopes.PLUGIN_BUNDLE = VERIFICATION_STATE.REFUSED;
    refusals.push(refusal(SCOPE.BUNDLE, VERIFICATION_STATE.REFUSED,
      'bundle verification requires the platform artifact to be verified'));
  } else if (bundles.length === 0) {
    scopes.PLUGIN_BUNDLE = VERIFICATION_STATE.UNAVAILABLE;
    refusals.push(refusal(SCOPE.BUNDLE, VERIFICATION_STATE.UNAVAILABLE,
      'no pluginBundleDigests: a platform-only image cannot prove plugin bundles'));
  } else if (typeof bundleReader !== 'function') {
    scopes.PLUGIN_BUNDLE = VERIFICATION_STATE.UNKNOWN;
    refusals.push(refusal(SCOPE.BUNDLE, VERIFICATION_STATE.UNKNOWN,
      'no bundle reader: bundle digests were not independently read'));
  } else {
    let allVerified = true;
    let sawMismatch = false;
    let sawUnavailable = false;
    for (const bundle of bundles) {
      let readback;
      try {
        readback = await bundleReader(bundle);
      } catch (error) {
        readback = { state: VERIFICATION_STATE.UNAVAILABLE, reason: String(error.message || error) };
      }
      if (!readback || readback.state !== VERIFICATION_STATE.VERIFIED) {
        allVerified = false;
        const state = readback?.state ?? VERIFICATION_STATE.UNKNOWN;
        if (state === VERIFICATION_STATE.MISMATCH) sawMismatch = true;
        else sawUnavailable = true;
        refusals.push(refusal(SCOPE.BUNDLE, state,
          `${bundle.bundleId}: ${readback?.reason ?? `readback returned ${state}`}`));
      } else if (readback.digest !== bundle.digest) {
        allVerified = false;
        sawMismatch = true;
        refusals.push(refusal(SCOPE.BUNDLE, VERIFICATION_STATE.MISMATCH,
          `${bundle.bundleId}: observed ${readback.digest}, manifest records ${bundle.digest}`));
      }
    }
    scopes.PLUGIN_BUNDLE = allVerified
      ? VERIFICATION_STATE.VERIFIED
      : sawMismatch ? VERIFICATION_STATE.MISMATCH
        : sawUnavailable ? VERIFICATION_STATE.UNAVAILABLE : VERIFICATION_STATE.UNKNOWN;
  }

  scopes.FULL_DEPLOYMENT = scopes.PLATFORM_ARTIFACT === VERIFICATION_STATE.VERIFIED
    && scopes.PLUGIN_BUNDLE === VERIFICATION_STATE.VERIFIED
    ? VERIFICATION_STATE.VERIFIED
    : VERIFICATION_STATE.REFUSED;

  let state = VERIFICATION_STATE.REFUSED;
  if (scopes.FULL_DEPLOYMENT === VERIFICATION_STATE.VERIFIED) state = VERIFICATION_STATE.VERIFIED;
  else if (scopes.PLATFORM_ARTIFACT === VERIFICATION_STATE.VERIFIED) state = 'PLATFORM_ARTIFACT_VERIFIED';
  else if (scopes.PLATFORM_ARTIFACT !== VERIFICATION_STATE.UNKNOWN) state = scopes.PLATFORM_ARTIFACT;

  return { state, scopes, problems, refusals };
}
