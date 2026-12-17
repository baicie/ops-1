#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReceiptCommands,
  collectAndCertify,
  pickWorkflowRuns,
  resolveEvidenceFiles,
} from './collect-certification-evidence.mjs';
import { buildReleaseArtifact } from '../lib/release-artifact.mjs';
import { checkClaimedState, highestProvableLevel } from '../lib/receipt-states.mjs';
import { deploymentReaderFromStatus } from '../lib/staging-readback.mjs';
import { REQUIRED_SUITES } from '../release-receipt.mjs';

const SHA = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const D = (n) => `sha256:${String(n).padStart(64, '0')}`;

test('pickWorkflowRuns picks ci.yml and staging-preview.yml without confusing them', () => {
  const picked = pickWorkflowRuns([
    { id: 11, path: '.github/workflows/release-certification.yml' },
    { id: 22, path: '.github/workflows/staging-preview.yml' },
    { id: 33, path: '.github/workflows/ci.yml' },
  ]);
  assert.equal(picked.ciRun.id, 33);
  assert.equal(picked.stagingRun.id, 22);
});

test('resolveEvidenceFiles prefers full staging-release-evidence over build-only candidate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cert-evidence-files-'));
  try {
    mkdirSync(join(dir, 'staging-candidate'), { recursive: true });
    mkdirSync(join(dir, 'staging-release-evidence'), { recursive: true });
    mkdirSync(join(dir, 'staging-deploy'), { recursive: true });
    writeFileSync(join(dir, 'staging-candidate/candidate-manifest.json'), '{}');
    writeFileSync(join(dir, 'staging-release-evidence/candidate-manifest.json'), '{}');
    writeFileSync(join(dir, 'staging-deploy/bundle-evidence.json'), '{}');
    writeFileSync(join(dir, 'staging-deploy/host-status.json'), '{}');

    const files = resolveEvidenceFiles({ evidenceDir: dir });
    assert.equal(files.candidateManifest, join(dir, 'staging-release-evidence/candidate-manifest.json'));
    assert.equal(files.bundleEvidence, join(dir, 'staging-deploy/bundle-evidence.json'));
    assert.equal(files.stagingStatus, join(dir, 'staging-deploy/host-status.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectAndCertify forwards candidate, artifact, bundle, and staging evidence to write and verify', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cert-collect-'));
  try {
    const calls = [];
    const out = collectAndCertify({
      repo: 'baicie/ops-1',
      sha: SHA,
      ref: 'refs/heads/main',
      outPath: join(dir, 'receipt.json'),
      evidenceDir: dir,
      requireLevel: 'STAGING_ACCEPTED',
      ghImpl: () => ({
        workflow_runs: [
          { id: 700, path: '.github/workflows/ci.yml' },
          { id: 800, path: '.github/workflows/staging-preview.yml' },
        ],
      }),
      downloadImpl: (_repo, _runId, targetDir) => {
        mkdirSync(join(targetDir, 'staging-release-evidence'), { recursive: true });
        writeFileSync(join(targetDir, 'staging-release-evidence/candidate-manifest.json'), '{}');
        writeFileSync(join(targetDir, 'staging-release-evidence/artifact-evidence.json'), '{}');
        writeFileSync(join(targetDir, 'staging-release-evidence/bundle-evidence.json'), '{}');
        writeFileSync(join(targetDir, 'staging-release-evidence/host-status.json'), '{}');
      },
      runNodeImpl: (_script, args) => {
        calls.push(args);
        return 'ok\n';
      },
    });
    assert.equal(out.ciRunId, 700);
    assert.equal(out.stagingRunId, 800);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes('--candidate-manifest'));
    assert.ok(calls[0].includes('--artifact-evidence'));
    assert.ok(calls[0].includes('--bundle-evidence'));
    assert.ok(calls[0].includes('--staging-status'));
    assert.ok(calls[0].includes('--require-level'));
    assert.ok(calls[1].includes('verify'));
    assert.ok(calls[1].includes('--staging-status'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildReceiptCommands omits absent evidence files instead of inventing placeholders', () => {
  const { writeArgs, verifyArgs } = buildReceiptCommands({
    repo: 'baicie/ops-1',
    ciRunId: 700,
    sha: SHA,
    ref: 'refs/heads/main',
    outPath: 'out.json',
    files: { candidateManifest: null, artifactEvidence: null, bundleEvidence: null, stagingStatus: null },
  });
  assert.ok(!writeArgs.includes('--candidate-manifest'));
  assert.ok(!writeArgs.includes('--bundle-evidence'));
  assert.ok(!writeArgs.includes('--staging-status'));
  assert.ok(!verifyArgs.includes('--staging-status'));
});

test('removing each required field one by one downgrades STAGING_ACCEPTED strictly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cert-downgrade-'));
  const manifestObj = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: D(2),
        size: 123,
        platform: { os: 'linux', architecture: 'amd64' },
      },
    ],
  };
  const platformManifestObj = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: {
      mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: D(3),
      size: 45,
    },
    layers: [],
  };
  const server = createServer((req, res) => {
    if (req.url === `/v2/baicie/opsweave/manifests/${D(1)}`) {
      res.writeHead(200, {
        'content-type': 'application/vnd.oci.image.index.v1+json',
        'docker-content-digest': D(1),
      });
      res.end(JSON.stringify(manifestObj));
      return;
    }
    if (req.url === `/v2/baicie/opsweave/manifests/${D(2)}`) {
      res.writeHead(200, {
        'content-type': 'application/vnd.oci.image.manifest.v1+json',
        'docker-content-digest': D(2),
      });
      res.end(JSON.stringify(platformManifestObj));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const localRegistry = `127.0.0.1:${addr.port}`;

  try {
    const candidate = buildReleaseArtifact({
      source: { repository: 'baicie/ops-1', commitSha: SHA, gitTreeSha: TREE },
      build: {
        workflowId: '.github/workflows/staging-preview.yml',
        runId: '88',
        runAttempt: 1,
        buildConfiguration: 'staging-runtime',
        targetPlatform: 'linux/amd64',
      },
      artifact: {
        registryRepository: `${localRegistry}/baicie/opsweave`,
        imageIndexDigest: D(1),
        platformManifests: [{ platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) }],
        pluginBundleDigests: [{ bundleId: 'opsweave.data-catalog@0.0.1', digest: D(4) }],
      },
      buildInputs: { dockerfile: 'deployments/staging/Dockerfile' },
      frozenAt: '2026-12-15T00:00:00Z',
    });

    const fullReceipt = {
      schema: 'opsweave.release-receipt/v1',
      subject: { repository: 'baicie/ops-1', sha: SHA, ref: 'refs/heads/main' },
      trigger: { event: 'push', runId: 77, attempt: 1 },
      suites: Object.fromEntries(REQUIRED_SUITES.map((name) => [name, 'success'])),
      candidate: {
        candidateId: candidate.candidateId,
        sourceCommitSha: SHA,
        buildRunId: '88',
        buildAttempt: 1,
        buildInputsFingerprint: candidate.build.buildInputsFingerprint,
      },
      artifactEvidence: {
        registry: localRegistry,
        repository: 'baicie/opsweave',
        reference: `${localRegistry}/baicie/opsweave@${D(1)}`,
        expectedImageDigest: D(1),
        targetPlatform: 'linux/amd64',
        platformManifests: candidate.artifact.platformManifests,
        pluginBundleDigests: candidate.artifact.pluginBundleDigests,
        verificationScope: 'FULL_DEPLOYMENT',
        verificationState: 'VERIFIED',
      },
      bundleEvidence: {
        state: 'VERIFIED',
        bundles: [{ bundleId: 'opsweave.data-catalog@0.0.1', digest: D(4), observedDigest: D(4) }],
      },
      deploymentEvidence: {
        servedCommit: SHA,
        activeRevisionId: 'rev-1',
        generation: 2,
        imageDigest: D(1),
      },
      businessEvidence: {
        caseId: 'staging-platform-readyz-v1',
        expectedResult: JSON.stringify({
          caseId: 'staging-platform-readyz-v1',
          expectedStatusCode: 200,
          matchMode: 'JSON_SUBSET',
          requiredFields: { status: 'ready', database: 'connected' },
        }),
        observedResult: JSON.stringify({
          caseId: 'staging-platform-readyz-v1',
          statusCode: 200,
          body: { status: 'ready', database: 'connected' },
        }),
      },
      state: 'STAGING_ACCEPTED',
    };

    const fullHostStatus = {
      healthy: true,
      served_commit: { sha: SHA, state: 'match' },
      current: {
        sha: SHA,
        digest: D(1),
        active_revision_id: 'rev-1',
        generation: 2,
      },
      business_result: {
        caseId: 'staging-platform-readyz-v1',
        statusCode: 200,
        body: { status: 'ready', database: 'connected' },
      },
    };

    const { readArtifactEvidence } = await import('../release-receipt.mjs');
    const regReaderFor = (r) => async () => {
      const read = await readArtifactEvidence(r.artifactEvidence);
      return {
        state: read.verificationState,
        observedIndexDigest: read.observedIndexDigest,
        observedManifestDigest: read.observedManifestDigest,
        observedConfigDigest: read.observedConfigDigest,
        observedPlatform: read.observedPlatform,
      };
    };

    // Baseline reaches STAGING_ACCEPTED against real local HTTP OCI registry + host status
    const baseline = await highestProvableLevel(structuredClone(fullReceipt), {
      codeEstablished: true,
      registryReader: regReaderFor(fullReceipt),
      deploymentReader: deploymentReaderFromStatus(structuredClone(fullHostStatus)),
    });
    assert.equal(baseline.level, 'STAGING_ACCEPTED');
    assert.deepEqual(
      await checkClaimedState(structuredClone(fullReceipt), {
        codeEstablished: true,
        registryReader: regReaderFor(fullReceipt),
        deploymentReader: deploymentReaderFromStatus(structuredClone(fullHostStatus)),
      }),
      [],
    );

    // 1. Remove configDigest from expected platformManifests -> downgrades to CODE_CERTIFIED
    const noConfig = structuredClone(fullReceipt);
    delete noConfig.artifactEvidence.platformManifests[0].configDigest;
    const outNoConfig = await highestProvableLevel(noConfig, {
      codeEstablished: true,
      registryReader: regReaderFor(noConfig),
      deploymentReader: deploymentReaderFromStatus(structuredClone(fullHostStatus)),
    });
    assert.equal(outNoConfig.level, 'CODE_CERTIFIED');

    // 2. Remove bundleEvidence -> downgrades to ARTIFACT_VERIFIED
    const noBundle = structuredClone(fullReceipt);
    delete noBundle.bundleEvidence;
    const outNoBundle = await highestProvableLevel(noBundle, {
      codeEstablished: true,
      registryReader: regReaderFor(noBundle),
      deploymentReader: deploymentReaderFromStatus(structuredClone(fullHostStatus)),
    });
    assert.equal(outNoBundle.level, 'ARTIFACT_VERIFIED');

    // 3. Remove active_revision_id from host status -> downgrades to ARTIFACT_VERIFIED
    const noRev = structuredClone(fullHostStatus);
    delete noRev.current.active_revision_id;
    const outNoRev = await highestProvableLevel(structuredClone(fullReceipt), {
      codeEstablished: true,
      registryReader: regReaderFor(fullReceipt),
      deploymentReader: deploymentReaderFromStatus(noRev),
    });
    assert.equal(outNoRev.level, 'ARTIFACT_VERIFIED');

    // 4. Remove generation from host status -> downgrades to ARTIFACT_VERIFIED
    const noGen = structuredClone(fullHostStatus);
    delete noGen.current.generation;
    const outNoGen = await highestProvableLevel(structuredClone(fullReceipt), {
      codeEstablished: true,
      registryReader: regReaderFor(fullReceipt),
      deploymentReader: deploymentReaderFromStatus(noGen),
    });
    assert.equal(outNoGen.level, 'ARTIFACT_VERIFIED');

    // 5. Remove business_result from host status -> downgrades to ARTIFACT_VERIFIED
    const noBiz = structuredClone(fullHostStatus);
    delete noBiz.business_result;
    const outNoBiz = await highestProvableLevel(structuredClone(fullReceipt), {
      codeEstablished: true,
      registryReader: regReaderFor(fullReceipt),
      deploymentReader: deploymentReaderFromStatus(noBiz),
    });
    assert.equal(outNoBiz.level, 'ARTIFACT_VERIFIED');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
