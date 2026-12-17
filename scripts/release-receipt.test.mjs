#!/usr/bin/env node
/**
 * The release receipt: every way it used to certify something it should not.
 *
 * A receipt says "this exact SHA was certified". It is the only artifact in this
 * repository that makes that claim, so the cases below are not style checks - each
 * one is a way a forger, a stale document, or an unlucky API response could have
 * produced CERTIFIED from evidence that did not support it.
 *
 * The first two were MEASURED against the code as it was, by driving the real
 * `verifyReceipt`:
 *
 *   1. a receipt recording `rust: "failure"` for a run whose `rust` was also
 *      `failure` came back CERTIFIED, because the comparison only ran when the
 *      RECEIPT claimed success. The receipt and the run agreeing that a required
 *      suite is red is not agreement about certification.
 *
 *   2. `suiteStates` treated a success as sticky (`if (out[name] === 'success')
 *      continue`), so once any attempt of a name had succeeded, a NEWER failing
 *      attempt was dropped. A re-run could not clear it and an old green masked a
 *      fresh red.
 *
 * Run: node --test scripts/release-receipt.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SCHEMA, REQUIRED_SUITES, suiteStates, verifyReceipt, PASSING_STATES, CERTIFICATION_STATES, REQUIRED_SUITE_PRODUCER,
  suitesWithoutProducer, elevateReceipt, readArtifactEvidence, fetchRunFacts, attachStagingReadback,
} from './release-receipt.mjs';
import {
  buildReleaseArtifact,
  validateCandidateAgainstRun,
} from './lib/release-artifact.mjs';
import { checkClaimedState } from './lib/receipt-states.mjs';

const SHA = 'a'.repeat(40);
const REPO = 'baicie/ops-1';
const ALL_OK = Object.fromEntries(REQUIRED_SUITES.map((n) => [n, 'success']));

const receipt = (over = {}) => ({
  schema: SCHEMA,
  subject: { repository: REPO, sha: SHA, ref: 'refs/tags/v1' },
  trigger: { runId: 7, attempt: 1 },
  suites: { ...ALL_OK },
  ...over,
});

/** A `fetchRun` stub. `suites` defaults to every required suite green. */
const runFor = (over = {}) => () => ({
  head_sha: SHA, conclusion: 'success', attempt: 1, event: 'push',
  workflow: 'ci.yml', suites: { ...ALL_OK }, ...over,
});

const EXPECTED = { repository: REPO, sha: SHA };

// --- the two measured defects ------------------------------------------------

test('TASK-01 a required suite that is FAILURE on both sides is not CERTIFIED', () => {
  // Measured before the fix: problems=[], verdict CERTIFIED.
  const problems = verifyReceipt(
    receipt({ suites: { ...ALL_OK, rust: 'failure' } }),
    runFor({ suites: { ...ALL_OK, rust: 'failure' } }),
    EXPECTED,
  );
  assert.ok(problems.some((p) => /rust/.test(p) && /failure/.test(p)),
    `a red required suite certified: ${JSON.stringify(problems)}`);
});

test('TASK-01 the receipt agreeing with the run about a failure is not agreement', () => {
  // Both sides say `cancelled` - the same shape as above with a different status.
  const problems = verifyReceipt(
    receipt({ suites: { ...ALL_OK, web: 'cancelled' } }),
    runFor({ suites: { ...ALL_OK, web: 'cancelled' } }),
    EXPECTED,
  );
  assert.ok(problems.length > 0);
});

test('TASK-02 a NEWER failing attempt is not masked by an older success', () => {
  // The sticky-success rule returned {rust: "success"} for this input.
  const runs = [
    { name: 'rust', conclusion: 'success', status: 'completed', id: 1, started_at: '2026-01-01T00:00:00Z' },
    { name: 'rust', conclusion: 'failure', status: 'completed', id: 2, started_at: '2026-01-01T01:00:00Z' },
  ];
  assert.equal(suiteStates(runs).states.rust, 'failed',
    'a later failure must decide; the old green is only true of the old attempt');
});

test('TASK-02 API order does not change the answer', () => {
  const a = [
    { name: 'rust', conclusion: 'success', status: 'completed', id: 1, started_at: '2026-01-01T00:00:00Z' },
    { name: 'rust', conclusion: 'failure', status: 'completed', id: 2, started_at: '2026-01-01T01:00:00Z' },
  ];
  const b = [a[1], a[0]];
  assert.deepEqual(suiteStates(a).states, suiteStates(b).states,
    'the ledger orders by attempt, so the array order must not matter');
});

test('TASK-02 an unfinished re-run means the answer is not settled', () => {
  // The old green is still `completed/success` while the re-run is in flight.
  const runs = [
    { name: 'golden-path', conclusion: 'success', status: 'completed', id: 1, started_at: '2026-01-01T00:00:00Z' },
    { name: 'golden-path', conclusion: null, status: 'in_progress', id: 2, started_at: '2026-01-01T01:00:00Z' },
  ];
  assert.equal(suiteStates(runs).states['golden-path'], 'pending',
    'certifying during a re-run uses an answer that was called to be revisited');
});

// --- every non-success status fails closed -----------------------------------

for (const status of ['failure', 'cancelled', 'timed_out', 'pending', 'skipped',
  'neutral', 'action_required', 'stale', 'startup_failure', 'waiting', 'queued']) {
  test(`a required suite that is ${status} is refused`, () => {
    const problems = verifyReceipt(
      receipt({ suites: { ...ALL_OK, rust: status } }),
      runFor({ suites: { ...ALL_OK, rust: status } }),
      EXPECTED,
    );
    assert.ok(problems.length > 0, `"${status}" was accepted as a pass`);
  });
}

test('an UNKNOWN status fails closed: the allowlist is what passes', () => {
  assert.deepEqual([...PASSING_STATES], ['success'],
    'only success passes; a status nobody has seen must not');
  const problems = verifyReceipt(
    receipt({ suites: { ...ALL_OK, rust: 'reticulating' } }),
    runFor({ suites: { ...ALL_OK, rust: 'reticulating' } }),
    EXPECTED,
  );
  assert.ok(problems.length > 0);
});

test('a required suite MISSING from the run is refused even if the receipt omits it', () => {
  const s = { ...ALL_OK };
  delete s['ci-gate'];
  const problems = verifyReceipt(receipt({ suites: s }), runFor({ suites: s }), EXPECTED);
  assert.ok(problems.some((p) => /ci-gate/.test(p)));
});

// --- TASK-04: the expectation comes from outside the receipt -----------------

test('TASK-04 a receipt for a DIFFERENT commit than the one asked about is refused', () => {
  // Without this, a self-consistent receipt for any commit certifies itself.
  const problems = verifyReceipt(receipt(), runFor(), { repository: REPO, sha: 'b'.repeat(40) });
  assert.ok(problems.some((p) => /expected/.test(p)), JSON.stringify(problems));
});

test('TASK-04 a receipt for a DIFFERENT repository is refused', () => {
  const problems = verifyReceipt(receipt(), runFor(), { repository: 'other/repo', sha: SHA });
  assert.ok(problems.some((p) => /expected other\/repo/.test(p)), JSON.stringify(problems));
});

test('TASK-04 a receipt whose cited attempt is not the run attempt is refused', () => {
  const problems = verifyReceipt(receipt({ trigger: { runId: 7, attempt: 1 } }),
    runFor({ attempt: 2 }), EXPECTED);
  assert.ok(problems.some((p) => /attempt/.test(p)), JSON.stringify(problems));
});

test('TASK-04 a receipt citing a run from the wrong workflow is refused', () => {
  const problems = verifyReceipt(receipt(), runFor({ workflow: 'staging-preview.yml' }),
    { ...EXPECTED, workflow: 'ci.yml' });
  assert.ok(problems.some((p) => /ci\.yml/.test(p)), JSON.stringify(problems));
});

test('TASK-04 a receipt citing a run of the wrong event is refused', () => {
  const problems = verifyReceipt(receipt(), runFor({ event: 'workflow_dispatch' }),
    { ...EXPECTED, event: 'push' });
  assert.ok(problems.some((p) => /workflow_dispatch/.test(p)), JSON.stringify(problems));
});

test('TASK-04 no expectation at all still checks the receipt against the RUN', () => {
  // The function does the strongest check it can without outside input. The CLI is
  // what refuses to run without one - see the file's own comment.
  const problems = verifyReceipt(
    receipt({ suites: { ...ALL_OK, rust: 'failure' } }),
    runFor({ suites: { ...ALL_OK, rust: 'failure' } }),
    null,
  );
  assert.ok(problems.length > 0, 'a red suite must never certify, expectation or not');
});

// --- TASK-06: incomplete evidence -------------------------------------------------

test('TASK-06 INCOMPLETE check data refuses certification', () => {
  const problems = verifyReceipt(receipt(),
    runFor({ incomplete: 'check runs: 100 of 240 read (one page requested)' }), EXPECTED);
  assert.ok(problems.some((p) => /INCOMPLETE/.test(p)),
    `a receipt computed from part of the evidence certified: ${JSON.stringify(problems)}`);
});

test('TASK-06 the reason survives into the message, so an operator can look', () => {
  const problems = verifyReceipt(receipt(), runFor({ incomplete: 'jobs: 100 of 140 read' }), EXPECTED);
  assert.ok(problems.some((p) => /100 of 140/.test(p)));
});

// --- the positive path -------------------------------------------------------

test('a fully green receipt for the expected commit certifies', () => {
  assert.deepEqual(verifyReceipt(receipt(), runFor(), EXPECTED), []);
});

test('a genuine refusal is not turned into a pass by an absent expectation', () => {
  // Every suite green, but the run concluded failure: the receipt is describing a
  // run that did not succeed.
  const problems = verifyReceipt(receipt(), runFor({ conclusion: 'failure' }), EXPECTED);
  assert.ok(problems.some((p) => /not success/.test(p)));
});

// --- TASK-07: the states are separate, and none implies the next --------------
//
// The receipt used to carry one `verdict: "CERTIFIED"`, which was read as a release
// approval while it actually meant "this commit's merge-gate checks were green".
// Measured on f06835cb: that commit's own ledger contains
// `deploy to staging host=failed` next to twenty-nine green checks. Both are true,
// and one word could not say so.

test('TASK-07 CODE_CERTIFIED is accepted: it is what the merge-gate evidence supports', () => {
  assert.deepEqual(verifyReceipt(receipt({ state: 'CODE_CERTIFIED' }), runFor(), EXPECTED), []);
});

for (const state of ['ARTIFACT_VERIFIED', 'STAGING_ACCEPTED', 'PRODUCTION_APPROVED']) {
  test(`TASK-07 ${state} is refused by this file: the evidence is elsewhere`, () => {
    const problems = verifyReceipt(receipt({ state }), runFor(), EXPECTED);
    assert.ok(problems.some((p) => /needs evidence this receipt does not contain/.test(p)),
      `${state} was granted without its evidence: ${JSON.stringify(problems)}`);
  });
}

test('TASK-07 an undefined state fails closed', () => {
  const problems = verifyReceipt(receipt({ state: 'SHIP_IT' }), runFor(), EXPECTED);
  assert.ok(problems.some((p) => /not one of/.test(p)), JSON.stringify(problems));
});

test('TASK-07 a green staging deploy does not upgrade a code receipt', () => {
  // The inverse mistake: staging passing is not a reason to claim more than
  // CODE_CERTIFIED either. The state is what the EVIDENCE supports, not the best
  // news available.
  const problems = verifyReceipt(receipt({ state: 'STAGING_ACCEPTED' }),
    runFor({ suites: { ...ALL_OK } }), EXPECTED);
  assert.ok(problems.length > 0);
});

test('TASK-07 a receipt with no state field is still checked for its suites', () => {
  // Older receipts carry only `verdict`. They are not rejected for lacking the new
  // field, but the suite rules still apply to them.
  const old = receipt();
  delete old.state;
  assert.deepEqual(verifyReceipt(old, runFor(), EXPECTED), []);
  const bad = receipt({ suites: { ...ALL_OK, rust: 'failure' } });
  delete bad.state;
  assert.ok(verifyReceipt(bad, runFor({ suites: { ...ALL_OK, rust: 'failure' } }), EXPECTED).length > 0);
});

// --- TASK-05: a check name is not a producer declaration ---------------------
//
// `checkState` can report `impostor` and `ambiguous`, but only when the caller says
// which workflow it expects. The certification path did not, so any workflow - or
// any app - reporting a check called `rust` was credited as this repository's.

test('TASK-05 every required suite declares a producer', () => {
  assert.deepEqual(suitesWithoutProducer(), [],
    'a required suite with no declared producer is an unowned check');
});

test('TASK-05 every declared producer is a workflow that exists', async () => {
  const { readdirSync } = await import('node:fs');
  const files = new Set(readdirSync('.github/workflows').filter((n) => n.endsWith('.yml')));
  for (const [suite, wf] of Object.entries(REQUIRED_SUITE_PRODUCER)) {
    assert.ok(files.has(wf), `${suite} names ${wf}, which is not a workflow file`);
  }
});

test('TASK-05 a green check of the right NAME from the wrong workflow is not the suite', () => {
  const runs = [
    { name: 'rust', conclusion: 'success', status: 'completed', id: 1,
      started_at: '2026-01-01T00:00:00Z', check_suite: { id: 99 } },
  ];
  // Workflow 99 is some other file; ci.yml is workflow 10 and produced nothing.
  const r = suiteStates(runs, { rust: 'ci.yml' },
    [{ check_suite_id: 99, path: '.github/workflows/some-other.yml' }]);
  assert.equal(r.states.rust, 'impostor',
    `a name alone was credited: ${JSON.stringify(r.states)}`);
});

test('TASK-05 an impostor green is refused by verifyReceipt, not just reported', () => {
  const run = runFor();
  run.suites = { ...ALL_OK, rust: 'impostor' };
  run.reasons = { rust: 'check named "rust" was produced by some-other.yml, not ci.yml' };
  const problems = verifyReceipt(receipt(), () => run, EXPECTED);
  assert.ok(problems.some((p) => /rust/.test(p) && /cannot be attributed/.test(p)),
    JSON.stringify(problems));
});

test('TASK-05 an ambiguous producer is refused too', () => {
  const run = runFor();
  run.suites = { ...ALL_OK, web: 'ambiguous' };
  run.reasons = { web: 'check named "web" was produced by 2 workflows' };
  const problems = verifyReceipt(receipt(), () => run, EXPECTED);
  assert.ok(problems.some((p) => /web/.test(p) && /cannot be attributed/.test(p)),
    JSON.stringify(problems));
});

test('TASK-05 the right producer is still credited', () => {
  const runs = [
    { name: 'rust', conclusion: 'success', status: 'completed', id: 1,
      started_at: '2026-01-01T00:00:00Z', check_suite: { id: 10 } },
  ];
  const r = suiteStates(runs, { rust: 'ci.yml' },
    [{ check_suite_id: 10, path: '.github/workflows/ci.yml' }]);
  assert.equal(r.states.rust, 'success');
});

// --- TASK-58B: the evidence decision is WIRED, not just a library ----------

const D = (n) => `sha256:${String(n).padStart(64, '0')}`;
const PLATFORM_ARTIFACT = {
  reference: `ghcr.io/baicie/opsweave@${D(1)}`,
  targetPlatform: 'linux/amd64',
  platformManifests: [
    { platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) },
  ],
};

test('TASK-58B a receipt does not elevate itself without a registry read', async () => {
  const r = receipt({
    artifactEvidence: {
      expectedImageDigest: D(1),
      verificationState: 'VERIFIED',
      ...PLATFORM_ARTIFACT,
    },
  });
  const out = await elevateReceipt(r, { registryReader: null });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((x) => x.level === 'ARTIFACT_VERIFIED' && /no registry reader/.test(x.why)));
  assert.equal(r.state, 'CODE_CERTIFIED');
});

const PASSING_BUSINESS = JSON.stringify({
  caseId: 'staging-platform-readyz-v1',
  statusCode: 200,
  body: { status: 'ready', database: 'connected' },
});

test('TASK-58B an independently verified artifact elevates the receipt', async () => {
  const r = receipt({
    artifactEvidence: {
      expectedImageDigest: D(1),
      verificationState: 'VERIFIED',
      ...PLATFORM_ARTIFACT,
    },
  });
  const out = await elevateReceipt(r, {
    registryReader: async () => ({
      state: 'VERIFIED',
      observedIndexDigest: D(1),
      observedManifestDigest: D(2),
      observedConfigDigest: D(3),
      observedPlatform: 'linux/amd64',
    }),
    deploymentReader: async () => ({
      state: 'VERIFIED', servedCommit: SHA, imageDigest: D(1), activeRevisionId: 'rev-1', generation: 1,
      businessResult: PASSING_BUSINESS,
    }),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.equal(r.state, 'ARTIFACT_VERIFIED');
});

test('TASK-58B a registry MISMATCH blocks the artifact level', async () => {
  const r = receipt({
    artifactEvidence: {
      expectedImageDigest: D(1),
      verificationState: 'VERIFIED',
      ...PLATFORM_ARTIFACT,
    },
  });
  const out = await elevateReceipt(r, {
    registryReader: async () => ({
      state: 'MISMATCH', observedIndexDigest: D(9), observedManifestDigest: D(9), observedPlatform: 'linux/amd64',
    }),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((x) => x.level === 'ARTIFACT_VERIFIED' && /MISMATCH/.test(x.why)));
});

test('TASK-58B readArtifactEvidence records the four digests separately', async () => {
  const manifest = new Response(JSON.stringify({ config: { digest: D(9) } }), {
    status: 200,
    headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json', 'docker-content-digest': D(1) },
  });
  const read = await readArtifactEvidence({
    registry: '127.0.0.1:5001',
    repository: 'opsweave/app',
    expectedDigest: D(1),
  }, { fetchImpl: async () => manifest });
  assert.equal(read.verificationState, 'VERIFIED');
  assert.equal(read.expectedImageDigest, D(1));
  assert.equal(read.observedManifestDigest, D(1));
  assert.equal(read.observedConfigDigest, D(9));
});

test('TASK-60 readArtifactEvidence accepts repository@digest but asks the registry by digest', async () => {
  const urls = [];
  const manifest = new Response(JSON.stringify({ config: { digest: D(9) } }), {
    status: 200,
    headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json', 'docker-content-digest': D(1) },
  });
  const read = await readArtifactEvidence({
    registry: '127.0.0.1:5001',
    repository: 'opsweave/app',
    reference: `ghcr.io/baicie/opsweave@${D(1)}`,
    expectedImageDigest: D(1),
  }, { fetchImpl: async (url) => { urls.push(String(url)); return manifest; } });
  assert.equal(read.verificationState, 'VERIFIED');
  assert.ok(urls.some((url) => url.endsWith(`/manifests/${D(1)}`)), JSON.stringify(urls));
  assert.ok(!urls.some((url) => url.includes('opsweave/app@')), JSON.stringify(urls));
});

test('TASK-58B fetchRunFacts asks the workflow-run list endpoint, not a parent path', () => {
  const paths = [];
  const ghImpl = (_repo, path) => {
    paths.push(path);
    if (path.startsWith('actions/runs/1')) {
      return { head_sha: SHA, path: '.github/workflows/ci.yml', conclusion: 'success', run_attempt: 1, event: 'push' };
    }
    if (path.startsWith('actions/runs?head_sha=')) return { total_count: 0, workflow_runs: [] };
    if (path.startsWith('commits/')) return { total_count: 0, check_runs: [] };
    return { total_count: 0, jobs: [] };
  };
  fetchRunFacts('baicie/ops-1', 1, { ghImpl, filesResult: { ok: true, files: [] } });
  assert.ok(paths.includes(`actions/runs?head_sha=${SHA}&per_page=100`), JSON.stringify(paths));
  assert.ok(!paths.some((p) => p.includes('..')), `a parent path reached the API: ${JSON.stringify(paths)}`);
});

test('TASK-58B a path-filtered suite is exempt only with same-commit applicability evidence', () => {
  const r = receipt({
    suites: { ...ALL_OK, 'quality-faults': 'not_applicable' },
  });
  const run = {
    ...runFor()(),
    suites: { ...ALL_OK, 'quality-faults': 'not_applicable' },
    applicability: { 'quality-faults': 'NOT_APPLICABLE' },
  };
  assert.deepEqual(verifyReceipt(r, () => run, EXPECTED), []);

  const noEvidence = { ...run, applicability: {} };
  assert.ok(verifyReceipt(r, () => noEvidence, EXPECTED).some((p) => /applicability evidence/.test(p)));

  const claimedSuccess = { ...r, suites: { ...ALL_OK, 'quality-faults': 'success' } };
  assert.ok(verifyReceipt(claimedSuccess, () => run, EXPECTED).length > 0);
});

test('TASK-58B fetchRunFacts marks a filtered producer not_applicable from the commit files', () => {
  const ghImpl = (_repo, path) => {
    if (path.startsWith('actions/runs/1')) {
      return { head_sha: SHA, path: '.github/workflows/ci.yml', conclusion: 'success', run_attempt: 1, event: 'push' };
    }
    if (path.startsWith('actions/runs?head_sha=')) return { total_count: 0, workflow_runs: [] };
    if (path.startsWith('commits/')) return { total_count: 0, check_runs: [] };
    return { total_count: 0, jobs: [] };
  };
  const facts = fetchRunFacts('baicie/ops-1', 1, {
    ghImpl,
    filesResult: { ok: true, files: ['scripts/release-receipt.mjs'], error: null },
  });
  assert.equal(facts.applicability['quality-faults'], 'NOT_APPLICABLE');
  assert.equal(facts.suites['quality-faults'], 'not_applicable');
});

// --- TASK-60: a digest is the artifact; a tag is a name --------------------

const candidate = (over = {}) => buildReleaseArtifact({
  source: { repository: REPO, commitSha: SHA, gitTreeSha: 'b'.repeat(40) },
  build: {
    workflowId: '.github/workflows/staging-preview.yml',
    runId: '7',
    runAttempt: 1,
    buildConfiguration: 'staging-runtime',
    targetPlatform: 'linux/amd64',
  },
  artifact: {
    registryRepository: 'ghcr.io/baicie/opsweave',
    imageIndexDigest: D(1),
    platformManifests: [{ platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) }],
    pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(4) }],
  },
  buildInputs: { lockfile: 'pnpm-lock.yaml' },
  frozenAt: '2026-12-04T00:00:00Z',
  ...over,
});

test('TASK-60 a SHA-tag reference cannot elevate a receipt', async () => {
  const r = receipt({
    artifactEvidence: {
      expectedImageDigest: D(1),
      reference: `ghcr.io/baicie/opsweave:${SHA}`,
      verificationState: 'VERIFIED',
    },
  });
  const out = await elevateReceipt(r, {
    registryReader: async () => ({
      state: 'VERIFIED', observedIndexDigest: D(1), observedManifestDigest: D(2), observedPlatform: 'linux/amd64',
    }),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((x) => x.level === 'ARTIFACT_VERIFIED' && /TAG_REFERENCE_NOT_IMMUTABLE/.test(x.why)),
    JSON.stringify(out.refused));
});

test('TASK-60 the committed historical receipt stays below artifact verification', async () => {
  const stored = JSON.parse(
    readFileSync('docs/ci/evidence/release-receipt-cfdf33e5.json', 'utf8'),
  );
  const historical = structuredClone(stored);
  const registryReader = async () => ({
    state: 'VERIFIED',
    observedIndexDigest: historical.artifactEvidence.observedIndexDigest,
    observedManifestDigest: historical.artifactEvidence.observedManifestDigest,
    observedConfigDigest: historical.artifactEvidence.observedConfigDigest,
    observedPlatform: historical.artifactEvidence.observedPlatform,
  });
  const out = await elevateReceipt(historical, { registryReader });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((entry) => /immutable|legacy|reference/i.test(entry.why)));

  const problems = await checkClaimedState(stored, { codeEstablished: true, registryReader });
  assert.ok(problems.some((problem) => /receipt.state is ARTIFACT_VERIFIED/.test(problem)));
  assert.ok(problems.some((problem) => /TAG_REFERENCE_NOT_IMMUTABLE/.test(problem)));
});

test('TASK-60 a digest reference can elevate a receipt', async () => {
  const r = receipt({
    artifactEvidence: {
      expectedImageDigest: D(1),
      reference: `ghcr.io/baicie/opsweave@${D(1)}`,
      verificationState: 'VERIFIED',
      ...PLATFORM_ARTIFACT,
    },
  });
  const out = await elevateReceipt(r, {
    registryReader: async () => ({
      state: 'VERIFIED',
      observedIndexDigest: D(1),
      observedManifestDigest: D(2),
      observedConfigDigest: D(3),
      observedPlatform: 'linux/amd64',
    }),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
});

test('TASK-60 a bundle mismatch blocks full deployment, not platform verification', async () => {
  const r = receipt({
    state: 'STAGING_ACCEPTED',
    artifactEvidence: {
      expectedImageDigest: D(1),
      reference: `ghcr.io/baicie/opsweave@${D(1)}`,
      verificationState: 'VERIFIED',
      ...PLATFORM_ARTIFACT,
      pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(4) }],
      verificationScope: 'FULL_DEPLOYMENT',
    },
    deploymentEvidence: { servedCommit: SHA, activeRevisionId: 'rev-1', generation: 1, imageDigest: D(1) },
    businessEvidence: {
      caseId: 'staging-platform-readyz-v1',
      expectedResult: PASSING_BUSINESS,
      observedResult: PASSING_BUSINESS,
    },
    bundleEvidence: {
      state: 'VERIFIED',
      bundles: [{ bundleId: 'ops-bundle', digest: D(4), observedDigest: D(99) }],
    },
  });
  const out = await elevateReceipt(r, {
    registryReader: async () => ({
      state: 'VERIFIED',
      observedIndexDigest: D(1),
      observedManifestDigest: D(2),
      observedConfigDigest: D(3),
      observedPlatform: 'linux/amd64',
    }),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((x) => x.level === 'STAGING_ACCEPTED' && /bundle/.test(x.why)));
});

test('TASK-60 matching platform and bundle evidence reaches STAGING_ACCEPTED', async () => {
  const r = receipt({
    state: 'STAGING_ACCEPTED',
    artifactEvidence: {
      expectedImageDigest: D(1),
      reference: `ghcr.io/baicie/opsweave@${D(1)}`,
      verificationState: 'VERIFIED',
      ...PLATFORM_ARTIFACT,
      pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(4) }],
      verificationScope: 'FULL_DEPLOYMENT',
    },
    deploymentEvidence: { servedCommit: SHA, activeRevisionId: 'rev-1', generation: 1, imageDigest: D(1) },
    businessEvidence: {
      caseId: 'staging-platform-readyz-v1',
      expectedResult: PASSING_BUSINESS,
      observedResult: PASSING_BUSINESS,
    },
    bundleEvidence: {
      state: 'VERIFIED',
      bundles: [{ bundleId: 'ops-bundle', digest: D(4), observedDigest: D(4) }],
    },
  });
  const out = await elevateReceipt(r, {
    registryReader: async () => ({
      state: 'VERIFIED',
      observedIndexDigest: D(1),
      observedManifestDigest: D(2),
      observedConfigDigest: D(3),
      observedPlatform: 'linux/amd64',
    }),
    deploymentReader: async () => ({
      state: 'VERIFIED', servedCommit: SHA, imageDigest: D(1), activeRevisionId: 'rev-1', generation: 1,
      businessResult: PASSING_BUSINESS,
    }),
  });
  assert.equal(out.level, 'STAGING_ACCEPTED');
});

test('TASK-60 a candidate from attempt 1 cannot certify attempt 2', () => {
  const frozen = candidate({ build: { ...candidate().build, runAttempt: 1 } });
  const problems = validateCandidateAgainstRun(frozen, { commitSha: SHA, runId: 7, runAttempt: 2 });
  assert.ok(problems.some((p) => /attempt/.test(p)), JSON.stringify(problems));
});

test('P1-1/2 attachStagingReadback promotes full evidence and rejects host business failure', async () => {
  const r = receipt({
    artifactEvidence: {
      expectedImageDigest: D(1),
      reference: `ghcr.io/baicie/opsweave@${D(1)}`,
      verificationState: 'VERIFIED',
      ...PLATFORM_ARTIFACT,
      pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(4) }],
      verificationScope: 'FULL_DEPLOYMENT',
    },
    bundleEvidence: {
      state: 'VERIFIED',
      bundles: [{ bundleId: 'ops-bundle', digest: D(4), observedDigest: D(4) }],
    },
  });
  const okStatus = {
    healthy: true,
    served_commit: { sha: SHA, state: 'match' },
    current: { sha: SHA, digest: D(1), active_revision_id: 'rev-1', generation: 2 },
    business_result: {
      caseId: 'staging-platform-readyz-v1',
      statusCode: 200,
      body: { status: 'ready', database: 'connected' },
    },
  };
  const { deploymentReader, trustedCase } = attachStagingReadback(r, { status: okStatus });
  const regReader = async () => ({
    state: 'VERIFIED',
    observedIndexDigest: D(1),
    observedManifestDigest: D(2),
    observedConfigDigest: D(3),
    observedPlatform: 'linux/amd64',
  });
  const okOut = await elevateReceipt(r, { registryReader: regReader, deploymentReader, businessCase: trustedCase });
  assert.equal(okOut.level, 'STAGING_ACCEPTED');

  const failStatus = {
    ...okStatus,
    business_result: {
      caseId: 'staging-platform-readyz-v1',
      statusCode: 503,
      body: { status: 'not_ready', database: 'unavailable' },
    },
  };
  const badAttached = attachStagingReadback(r, { status: failStatus });
  const failOut = await elevateReceipt(r, {
    registryReader: regReader,
    deploymentReader: badAttached.deploymentReader,
    businessCase: badAttached.trustedCase,
  });
  assert.equal(failOut.level, 'ARTIFACT_VERIFIED');
});
