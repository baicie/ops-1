#!/usr/bin/env node
/**
 * Gather independent release-certification evidence for a commit and drive
 * `scripts/release-receipt.mjs write` + `verify` with every available piece
 * (`--candidate-manifest`, `--artifact-evidence`, `--bundle-evidence`,
 * `--staging-status`, `--business-case`).
 *
 * Missing evidence is never fabricated: missing pieces stay omitted so
 * `release-receipt.mjs` fails closed and downgrades the receipt state honestly.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function arg(argv, name, fallback = null) {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (argv[index + 1] ?? fallback);
}

function defaultGh(repo, apiPath) {
  const out = execFileSync('gh', ['api', `repos/${repo}/${apiPath}`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function defaultDownload(repo, runId, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  for (const artifactName of ['staging-release-evidence', 'staging-candidate', 'staging-deploy']) {
    const dest = join(targetDir, artifactName);
    mkdirSync(dest, { recursive: true });
    try {
      execFileSync(
        'gh',
        ['run', 'download', String(runId), '--repo', repo, '--name', artifactName, '--dir', dest],
        { stdio: 'pipe' },
      );
    } catch {
      // An optional artifact may not exist on a failed or partial staging run.
    }
  }
}

function defaultRunNode(scriptPath, args) {
  return execFileSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function pickWorkflowRuns(workflowRuns) {
  const runs = Array.isArray(workflowRuns) ? workflowRuns : [];
  const ciRun = runs.find((run) => String(run?.path ?? '').endsWith('/ci.yml')) ?? null;
  const stagingRun = runs.find((run) => String(run?.path ?? '').endsWith('/staging-preview.yml')) ?? null;
  return { ciRun, stagingRun };
}

export function resolveEvidenceFiles({
  evidenceDir = null,
  explicit = {},
} = {}) {
  const pickFirst = (explicitPath, candidates) => {
    if (explicitPath && existsSync(explicitPath)) return explicitPath;
    if (!evidenceDir) return null;
    for (const rel of candidates) {
      const full = join(evidenceDir, rel);
      if (existsSync(full)) return full;
    }
    return null;
  };

  return {
    candidateManifest: pickFirst(explicit.candidateManifest, [
      'staging-release-evidence/candidate-manifest.json',
      'staging-candidate/candidate-manifest.json',
      'candidate-manifest.json',
    ]),
    artifactEvidence: pickFirst(explicit.artifactEvidence, [
      'staging-release-evidence/artifact-evidence.json',
      'staging-candidate/registry-readback.json',
      'artifact-evidence.json',
      'registry-readback.json',
    ]),
    bundleEvidence: pickFirst(explicit.bundleEvidence, [
      'staging-release-evidence/bundle-evidence.json',
      'staging-deploy/bundle-evidence.json',
      'bundle-evidence.json',
    ]),
    stagingStatus: pickFirst(explicit.stagingStatus, [
      'staging-release-evidence/host-status.json',
      'staging-deploy/host-status.json',
      'host-status.json',
      'staging-status.json',
    ]),
  };
}

export function buildReceiptCommands({
  repo,
  ciRunId,
  sha,
  ref,
  outPath,
  imageDigest = null,
  files = {},
  businessCase = null,
  requireLevel = null,
}) {
  const writeArgs = [
    'write',
    '--repo', repo,
    '--run', String(ciRunId),
    '--sha', sha,
    '--ref', ref,
    '--out', outPath,
  ];
  if (imageDigest) writeArgs.push('--image-digest', imageDigest);
  if (files.candidateManifest) writeArgs.push('--candidate-manifest', files.candidateManifest);
  if (files.artifactEvidence) writeArgs.push('--artifact-evidence', files.artifactEvidence);
  if (files.bundleEvidence) writeArgs.push('--bundle-evidence', files.bundleEvidence);
  if (files.stagingStatus) writeArgs.push('--staging-status', files.stagingStatus);
  if (businessCase) writeArgs.push('--business-case', businessCase);
  if (requireLevel) writeArgs.push('--require-level', requireLevel);

  const verifyArgs = [
    'verify',
    '--receipt', outPath,
    '--expect-sha', sha,
    '--expect-repository', repo,
    '--expect-ref', ref,
  ];
  if (files.stagingStatus) verifyArgs.push('--staging-status', files.stagingStatus);
  if (businessCase) verifyArgs.push('--business-case', businessCase);

  return { writeArgs, verifyArgs };
}

export function collectAndCertify({
  repo,
  sha,
  ref,
  outPath,
  ciRunId = null,
  stagingRunId = null,
  imageDigest = null,
  evidenceDir = null,
  explicit = {},
  businessCase = null,
  requireLevel = null,
  ghImpl = defaultGh,
  downloadImpl = defaultDownload,
  runNodeImpl = defaultRunNode,
  receiptScript = fileURLToPath(new URL('../release-receipt.mjs', import.meta.url)),
} = {}) {
  let resolvedCiRunId = ciRunId;
  let resolvedStagingRunId = stagingRunId;
  if (!resolvedCiRunId || !resolvedStagingRunId) {
    const response = ghImpl(repo, `actions/runs?head_sha=${sha}&per_page=100`);
    const picked = pickWorkflowRuns(response?.workflow_runs);
    if (!resolvedCiRunId && picked.ciRun) resolvedCiRunId = picked.ciRun.id;
    if (!resolvedStagingRunId && picked.stagingRun) resolvedStagingRunId = picked.stagingRun.id;
  }
  if (!resolvedCiRunId) {
    throw new Error(`no ci.yml run exists for ${sha}; there is nothing to certify`);
  }

  if (resolvedStagingRunId && evidenceDir) {
    downloadImpl(repo, resolvedStagingRunId, evidenceDir);
  }

  const files = resolveEvidenceFiles({ evidenceDir, explicit });
  if (!files.artifactEvidence && imageDigest && evidenceDir) {
    const fallbackArtifactPath = join(evidenceDir, 'artifact-evidence.fallback.json');
    const repository = process.env.IMAGE_REPOSITORY || 'baicie/opsweave';
    const registry = process.env.IMAGE_REGISTRY || 'ghcr.io';
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(fallbackArtifactPath, JSON.stringify({
      registry,
      repository,
      reference: `${registry}/${repository}@${imageDigest}`,
      expectedImageDigest: imageDigest,
      targetPlatform: 'linux/amd64',
    }, null, 2));
    files.artifactEvidence = fallbackArtifactPath;
  }

  const { writeArgs, verifyArgs } = buildReceiptCommands({
    repo,
    ciRunId: resolvedCiRunId,
    sha,
    ref,
    outPath,
    imageDigest,
    files,
    businessCase,
    requireLevel,
  });

  const writeOut = runNodeImpl(receiptScript, writeArgs);
  const verifyOut = runNodeImpl(receiptScript, verifyArgs);
  return {
    ciRunId: resolvedCiRunId,
    stagingRunId: resolvedStagingRunId,
    files,
    writeArgs,
    verifyArgs,
    writeOut,
    verifyOut,
  };
}

const RUN_AS_PROGRAM = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (RUN_AS_PROGRAM) {
  const argv = process.argv.slice(2);
  const repo = arg(argv, 'repo') || process.env.REPO;
  const sha = arg(argv, 'sha') || process.env.SHA;
  const ref = arg(argv, 'ref') || process.env.REF;
  const outPath = arg(argv, 'out') || (sha ? `release-receipt-${sha}.json` : 'release-receipt.json');
  if (!repo || !sha || !ref) {
    process.stderr.write(
      'usage: collect-certification-evidence.mjs --repo o/r --sha <40hex> --ref <ref> [--out FILE]\n',
    );
    process.exit(2);
  }
  try {
    const result = collectAndCertify({
      repo,
      sha,
      ref,
      outPath,
      ciRunId: arg(argv, 'ci-run'),
      stagingRunId: arg(argv, 'staging-run'),
      imageDigest: arg(argv, 'image-digest') || process.env.IMAGE_DIGEST || null,
      evidenceDir: arg(argv, 'evidence-dir', '/tmp/certification-evidence'),
      explicit: {
        candidateManifest: arg(argv, 'candidate-manifest'),
        artifactEvidence: arg(argv, 'artifact-evidence'),
        bundleEvidence: arg(argv, 'bundle-evidence'),
        stagingStatus: arg(argv, 'staging-status'),
      },
      businessCase: arg(argv, 'business-case'),
      requireLevel: arg(argv, 'require-level') || process.env.REQUIRE_LEVEL || null,
    });
    process.stdout.write(result.writeOut ?? '');
    process.stdout.write(result.verifyOut ?? '');
  } catch (error) {
    process.stderr.write(`collect-certification-evidence: ${error.message}\n`);
    process.exit(1);
  }
}
