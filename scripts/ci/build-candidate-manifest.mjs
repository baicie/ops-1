#!/usr/bin/env node
/**
 * Build a validated `opsweave.release-artifact/v1` candidate manifest from
 * observed source, workflow run, registry readback, and optional plugin bundle
 * evidence. Refuses missing or unverified registry/bundle digests.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildReleaseArtifact,
  DIGEST_RE,
  validateReleaseArtifact,
} from '../lib/release-artifact.mjs';

function arg(argv, name, fallback = null) {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (argv[index + 1] ?? fallback);
}

function argsAll(argv, name) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}` && argv[i + 1] !== undefined) {
      values.push(argv[i + 1]);
      i += 1;
    }
  }
  return values;
}

export function hashBuildInputFiles(paths) {
  const out = {};
  for (const filePath of [...paths].sort()) {
    const bytes = readFileSync(filePath);
    out[filePath] = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  }
  return out;
}

export function candidateFromEvidence({
  repository,
  commitSha,
  gitTreeSha,
  workflowId,
  runId,
  runAttempt,
  buildConfiguration = 'staging-runtime',
  targetPlatform = 'linux/amd64',
  registryRepository,
  readback,
  bundleEvidence = null,
  buildInputs = {},
  frozenAt = new Date().toISOString(),
}) {
  if (!readback || readback.verificationState !== 'VERIFIED') {
    throw new Error(
      `registry readback is ${readback?.verificationState ?? 'MISSING'} (${readback?.reasonCode ?? 'NO_READBACK'}), expected VERIFIED`,
    );
  }
  const observedPlatform = readback.observedPlatform || readback.targetPlatform;
  if (observedPlatform !== targetPlatform) {
    throw new Error(`registry readback platform ${observedPlatform} != targetPlatform ${targetPlatform}`);
  }
  for (const [label, digest] of [
    ['observedIndexDigest', readback.observedIndexDigest],
    ['observedManifestDigest', readback.observedManifestDigest],
    ['observedConfigDigest', readback.observedConfigDigest],
  ]) {
    if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
      throw new Error(`registry readback ${label} is missing or invalid: ${JSON.stringify(digest)}`);
    }
  }

  let pluginBundleDigests = [];
  const verificationEvidence = [
    {
      scope: 'PLATFORM_ARTIFACT',
      state: 'VERIFIED',
      evidenceRef: `${registryRepository}@${readback.observedIndexDigest}`,
      observedAt: readback.checkedAt || frozenAt,
    },
  ];
  if (bundleEvidence) {
    if (bundleEvidence.state !== 'VERIFIED' || !Array.isArray(bundleEvidence.bundles) || bundleEvidence.bundles.length === 0) {
      throw new Error('bundleEvidence must have state VERIFIED and a non-empty bundles array');
    }
    pluginBundleDigests = bundleEvidence.bundles.map((entry) => {
      if (!entry?.bundleId || !DIGEST_RE.test(entry?.digest ?? '') || entry.observedDigest !== entry.digest) {
        throw new Error(`bundleEvidence entry for ${entry?.bundleId ?? '<unknown>'} is unverified or invalid`);
      }
      return { bundleId: entry.bundleId, digest: entry.digest };
    });
    verificationEvidence.push({
      scope: 'FULL_DEPLOYMENT',
      state: 'VERIFIED',
      evidenceRef: `bundles:${pluginBundleDigests.map((b) => `${b.bundleId}=${b.digest}`).join(',')}`,
      observedAt: frozenAt,
    });
  }

  const manifest = buildReleaseArtifact({
    source: { repository, commitSha, gitTreeSha },
    build: {
      workflowId,
      runId: String(runId),
      runAttempt: Number(runAttempt),
      buildConfiguration,
      targetPlatform,
    },
    artifact: {
      registryRepository,
      imageIndexDigest: readback.observedIndexDigest,
      platformManifests: [
        {
          platform: targetPlatform,
          manifestDigest: readback.observedManifestDigest,
          configDigest: readback.observedConfigDigest,
        },
      ],
      pluginBundleDigests,
    },
    buildInputs,
    verificationEvidence,
    frozenAt,
  });

  const problems = validateReleaseArtifact(manifest);
  if (problems.length) {
    throw new Error(`invalid candidate manifest: ${problems.join('; ')}`);
  }
  return manifest;
}

const RUN_AS_PROGRAM = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (RUN_AS_PROGRAM) {
  const argv = process.argv.slice(2);
  try {
    const readbackPath = arg(argv, 'registry-readback');
    if (!readbackPath) throw new Error('--registry-readback is required');
    const readback = JSON.parse(readFileSync(readbackPath, 'utf8'));
    const bundlePath = arg(argv, 'bundle-evidence');
    const bundleEvidence = bundlePath ? JSON.parse(readFileSync(bundlePath, 'utf8')) : null;
    const inputFiles = argsAll(argv, 'build-input-file');
    const buildInputs = inputFiles.length ? hashBuildInputFiles(inputFiles) : {};
    const manifest = candidateFromEvidence({
      repository: arg(argv, 'repository') || process.env.GITHUB_REPOSITORY,
      commitSha: arg(argv, 'commit-sha'),
      gitTreeSha: arg(argv, 'git-tree-sha'),
      workflowId: arg(argv, 'workflow-id', '.github/workflows/staging-preview.yml'),
      runId: arg(argv, 'run-id'),
      runAttempt: arg(argv, 'run-attempt', '1'),
      buildConfiguration: arg(argv, 'build-configuration', 'staging-runtime'),
      targetPlatform: arg(argv, 'target-platform', 'linux/amd64'),
      registryRepository: arg(argv, 'registry-repository', 'ghcr.io/baicie/opsweave'),
      readback,
      bundleEvidence,
      buildInputs,
    });
    const outPath = arg(argv, 'out');
    const json = `${JSON.stringify(manifest, null, 2)}\n`;
    if (outPath) writeFileSync(outPath, json);
    else process.stdout.write(json);
  } catch (error) {
    process.stderr.write(`build-candidate-manifest: ${error.message}\n`);
    process.exit(1);
  }
}
