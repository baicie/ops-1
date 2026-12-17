#!/usr/bin/env node
/**
 * TASK-58B: a state is what the evidence proves, not what the writer typed.
 *
 * THE RULE UNDER TEST
 *
 * The brief: "Receipt 不能仅检查自己写下的字段. verify 必须独立读取可信来源."
 *
 * So every case below that claims ARTIFACT_VERIFIED or above must either supply a
 * registry reader (which re-reads the truth) or be refused. A receipt that grades its
 * own homework is the defect, and the clearest way to show the elevation is real is to
 * give it a receipt with `verificationState: 'VERIFIED'` written in and watch the
 * readback contradict it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { highestProvableLevel, checkClaimedState, LEVELS, MACHINE_PROVABLE } from '../../scripts/lib/receipt-states.mjs';

const D = (n) => `sha256:${String(n).padStart(64, '0')}`;
const SHA = 'a'.repeat(40);

/** A receipt that establishes CODE_CERTIFIED and nothing else. */
const codeOnly = () => ({
  subject: { repository: 'baicie/ops-1', sha: SHA },
  state: 'CODE_CERTIFIED',
});

/** A receipt that CLAIMS artifact verification, with the block filled in. */
const artifactClaim = (overrides = {}) => ({
  subject: { repository: 'baicie/ops-1', sha: SHA },
  artifactEvidence: {
    expectedImageDigest: D(1),
    reference: `ghcr.io/baicie/opsweave@${D(1)}`,
    verificationState: 'VERIFIED',
    observedIndexDigest: D(1),
    targetPlatform: 'linux/amd64',
    platformManifests: [
      { platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) },
    ],
    ...overrides,
  },
  state: 'ARTIFACT_VERIFIED',
});

const PASSING_BUSINESS = JSON.stringify({
  caseId: 'staging-platform-readyz-v1',
  statusCode: 200,
  body: { status: 'ready', database: 'connected' },
});

const fullChain = () => ({
  subject: { repository: 'baicie/ops-1', sha: SHA },
  artifactEvidence: {
    expectedImageDigest: D(1),
    reference: `ghcr.io/baicie/opsweave@${D(1)}`,
    verificationState: 'VERIFIED',
    targetPlatform: 'linux/amd64',
    platformManifests: [
      { platform: 'linux/amd64', manifestDigest: D(2), configDigest: D(3) },
    ],
    verificationScope: 'FULL_DEPLOYMENT',
    pluginBundleDigests: [{ bundleId: 'ops-bundle', digest: D(2) }],
  },
  bundleEvidence: {
    state: 'VERIFIED',
    bundles: [{ bundleId: 'ops-bundle', digest: D(2), observedDigest: D(2) }],
  },
  deploymentEvidence: { servedCommit: SHA, generation: 3, activeRevisionId: 'rev-1', imageDigest: D(1) },
  businessEvidence: {
    caseId: 'staging-platform-readyz-v1',
    expectedResult: PASSING_BUSINESS,
    observedResult: PASSING_BUSINESS,
  },
  state: 'STAGING_ACCEPTED',
});

/** A reader that answers with whatever the case is testing. */
const readerSaying = (
  state,
  indexDigest = D(1),
  manifestDigest = D(2),
  configDigest = D(3),
  platform = 'linux/amd64',
) => async () => ({
  state,
  observedIndexDigest: indexDigest,
  observedManifestDigest: manifestDigest,
  observedConfigDigest: configDigest,
  observedPlatform: platform,
});

const deploymentSaying = (over = {}) => async () => ({
  state: 'VERIFIED',
  servedCommit: SHA,
  imageDigest: D(1),
  activeRevisionId: 'rev-1',
  generation: 3,
  businessResult: PASSING_BUSINESS,
  ...over,
});

// ---------------------------------------------------------------------------
// The floor, unchanged
// ---------------------------------------------------------------------------

test('a receipt with no evidence blocks still cannot claim above CODE_CERTIFIED', async () => {
  const r = codeOnly();
  r.state = 'ARTIFACT_VERIFIED';
  const problems = await checkClaimedState(r, { codeEstablished: true });
  assert.ok(problems.length > 0);
  // The refusal must NAME the missing block, because that is what the operator has to
  // go and produce. `checkClaimedState` reports through `highestProvableLevel`, so the
  // wording is the refusal's, not a fixed string.
  assert.match(problems[0], /no artifactEvidence block/);
});

test('CODE_CERTIFIED needs nothing beyond the established code check', async () => {
  const problems = await checkClaimedState(codeOnly(), { codeEstablished: true });
  assert.deepEqual(problems, []);
});

test('a receipt whose code check failed cannot claim any level', async () => {
  const out = await highestProvableLevel(codeOnly(), { codeEstablished: false });
  assert.equal(out.level, null);
  assert.deepEqual(out.reached, []);
});

// ---------------------------------------------------------------------------
// ARTIFACT_VERIFIED: the four refusals the brief names
// ---------------------------------------------------------------------------

test('code green but no artifact block: ARTIFACT_VERIFIED is refused', async () => {
  const out = await highestProvableLevel(codeOnly(), { codeEstablished: true });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => r.level === 'ARTIFACT_VERIFIED' && /no artifactEvidence/.test(r.why)));
});

test('a receipt that merely WRITES VERIFIED is refused without an independent read', async () => {
  // This is the whole point. `verificationState: 'VERIFIED'` is a string in a file the
  // writer controls. Without a reader, the only honest answer is "unverified claim".
  const out = await highestProvableLevel(artifactClaim(), { codeEstablished: true, registryReader: null });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /not independently re-checked/.test(r.why)));
});

test('an independent read that disagrees with the recorded digest blocks the elevation', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true, registryReader: readerSaying('VERIFIED', D(9), D(2), D(3)),
  });
  assert.equal(out.level, 'CODE_CERTIFIED', 'the receipt says D(1); the registry says D(9)');
  assert.ok(out.refused.some((r) => /ARTIFACT_INDEX_MISMATCH/.test(r.why)));
});

test('image digest mismatch is refused even when the read succeeded', async () => {
  const receipt = artifactClaim({ expectedImageDigest: D(2) });
  const out = await highestProvableLevel(receipt, {
    codeEstablished: true, registryReader: readerSaying('VERIFIED', D(1), D(2), D(3)),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
});

test('a registry read that returns MISMATCH blocks the elevation', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true, registryReader: readerSaying('MISMATCH'),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /readback returned MISMATCH/.test(r.why)));
});

test('ACCESS_DENIED does not elevate, and does not read as a digest problem', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true, registryReader: readerSaying('ACCESS_DENIED'),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /ACCESS_DENIED/.test(r.why)));
});

test('an unreachable registry is refused, not assumed', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true,
    registryReader: async () => { throw new Error('connect ECONNREFUSED'); },
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /readback failed/.test(r.why)));
});

test('a matching independent read DOES elevate', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true, registryReader: readerSaying('VERIFIED', D(1)),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.reached.includes('ARTIFACT_VERIFIED'));
});

test('all four immutable artifact facts must match', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED', D(1), D(2), D(3), 'linux/amd64'),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
});

test('legacy artifact evidence is refused without expected platform components', async () => {
  const legacy = artifactClaim();
  delete legacy.artifactEvidence.targetPlatform;
  delete legacy.artifactEvidence.platformManifests;
  const out = await highestProvableLevel(legacy, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /LEGACY_ARTIFACT_EVIDENCE/.test(r.why)));
});

test('a platform manifest mismatch blocks artifact verification', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED', D(1), D(9), D(3)),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /ARTIFACT_PLATFORM_MANIFEST_MISMATCH/.test(r.why)));
});

test('a config digest mismatch blocks artifact verification', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED', D(1), D(2), D(9)),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /ARTIFACT_CONFIG_MISMATCH/.test(r.why)));
});

test('a target platform mismatch blocks artifact verification', async () => {
  const out = await highestProvableLevel(artifactClaim(), {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED', D(1), D(2), D(3), 'linux/arm64'),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /ARTIFACT_PLATFORM_MISMATCH/.test(r.why)));
});

test('duplicate target platform expectations are refused', async () => {
  const r = artifactClaim();
  r.artifactEvidence.platformManifests.push({
    platform: 'linux/amd64',
    manifestDigest: D(2),
    configDigest: D(3),
  });
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((r) => /exactly one platformManifests entry/.test(r.why)));
});

test('both expected and observed config digests absent is refused instead of equal', async () => {
  const r = artifactClaim();
  delete r.artifactEvidence.platformManifests[0].configDigest;
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED', D(1), D(2), undefined),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((entry) => /ARTIFACT_CONFIG_MISSING/.test(entry.why)));
});

test('both expected and observed manifest digests absent is refused instead of equal', async () => {
  const r = artifactClaim();
  delete r.artifactEvidence.platformManifests[0].manifestDigest;
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED', D(1), undefined, D(3)),
  });
  assert.equal(out.level, 'CODE_CERTIFIED');
  assert.ok(out.refused.some((entry) => /ARTIFACT_PLATFORM_MANIFEST_MISSING/.test(entry.why)));
});

// ---------------------------------------------------------------------------
// STAGING_ACCEPTED: the served commit is the thing
// ---------------------------------------------------------------------------

test('staging is refused when the deployment serves a DIFFERENT commit', async () => {
  const r = fullChain();
  r.deploymentEvidence.servedCommit = 'b'.repeat(40);
  const out = await highestProvableLevel(r, {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((x) => /serves .* not the certified commit/.test(x.why)));
});

test('staging is refused without a business request', async () => {
  const r = fullChain();
  delete r.businessEvidence;
  const out = await highestProvableLevel(r, {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((x) => /never exercised/.test(x.why)));
});

test('staging is refused without an independent deployment read', async () => {
  const out = await highestProvableLevel(fullChain(), {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: null,
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((x) => /no deployment reader/.test(x.why)));
});

test('an old generation or missing revision is refused', async () => {
  const r = fullChain();
  delete r.deploymentEvidence.generation;
  const out = await highestProvableLevel(r, {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
});

test('the full chain with every block correct does reach STAGING_ACCEPTED', async () => {
  const out = await highestProvableLevel(fullChain(), {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'STAGING_ACCEPTED');
});

test('missing one expected bundle refuses staging acceptance', async () => {
  const r = fullChain();
  r.artifactEvidence.pluginBundleDigests.push({ bundleId: 'second-bundle', digest: D(4) });
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /BUNDLE_EVIDENCE_INCOMPLETE/.test(entry.why)));
});

test('duplicate bundle identities refuse staging acceptance even when counts match', async () => {
  const r = fullChain();
  r.artifactEvidence.pluginBundleDigests.push({
    bundleId: 'ops-bundle',
    digest: D(2),
  });
  r.bundleEvidence.bundles.push({
    bundleId: 'ops-bundle',
    digest: D(2),
    observedDigest: D(2),
  });
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /BUNDLE_EVIDENCE_DUPLICATE/.test(entry.why)));
});

test('a malformed frozen bundle identity refuses staging acceptance', async () => {
  const r = fullChain();
  r.artifactEvidence.pluginBundleDigests.push(null);
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /BUNDLE_EVIDENCE_INVALID/.test(entry.why)));
});

test('P1-1 consistent business failure on receipt and host readback is refused', async () => {
  const r = fullChain();
  const failing = JSON.stringify({
    caseId: 'staging-platform-readyz-v1',
    statusCode: 503,
    body: { status: 'not_ready', database: 'unavailable' },
  });
  r.businessEvidence.observedResult = failing;
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying({ businessResult: failing }),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /BUSINESS_ASSERTION_FAILED/.test(entry.why)));
});

test('P1-1 self-authored failing expectation matching observation and readback is refused', async () => {
  const r = fullChain();
  const failing = JSON.stringify({
    caseId: 'staging-platform-readyz-v1',
    statusCode: 200,
    body: { status: 'not_ready', database: 'connected' },
  });
  r.businessEvidence = { expectedResult: failing, observedResult: failing };
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying({ businessResult: failing }),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /BUSINESS_EXPECTATION_INVALID/.test(entry.why)));
});

test('P1-1 host business readback mismatching observation is refused', async () => {
  const r = fullChain();
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying({
      businessResult: JSON.stringify({
        caseId: 'staging-platform-readyz-v1',
        statusCode: 200,
        body: { status: 'ready', database: 'connected', extra: 'drift' },
      }),
    }),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /BUSINESS_READBACK_MISMATCH/.test(entry.why)));
});

test('P1-1 missing or unreadable host business readback is refused', async () => {
  const r = fullChain();
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying({ businessResult: '' }),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /BUSINESS_READBACK_UNAVAILABLE/.test(entry.why)));
});

test('P1-1 missing deploymentEvidence.imageDigest cannot reach STAGING_ACCEPTED', async () => {
  const r = fullChain();
  delete r.deploymentEvidence.imageDigest;
  const out = await highestProvableLevel(r, {
    codeEstablished: true,
    registryReader: readerSaying('VERIFIED'),
    deploymentReader: deploymentSaying(),
  });
  assert.equal(out.level, 'ARTIFACT_VERIFIED');
  assert.ok(out.refused.some((entry) => /imageDigest is missing/.test(entry.why)));
});

// ---------------------------------------------------------------------------
// PRODUCTION_APPROVED is not reachable, and says so
// ---------------------------------------------------------------------------

test('PRODUCTION_APPROVED can never be awarded, and the refusal is recorded', async () => {
  assert.ok(!MACHINE_PROVABLE.includes('PRODUCTION_APPROVED'));
  const out = await highestProvableLevel(fullChain(), {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: deploymentSaying(),
  });
  assert.notEqual(out.level, 'PRODUCTION_APPROVED');
  assert.ok(out.refused.some((r) => r.level === 'PRODUCTION_APPROVED' && /human approval/.test(r.why)));
});

test('claiming PRODUCTION_APPROVED is a problem regardless of evidence', async () => {
  const r = fullChain();
  r.state = 'PRODUCTION_APPROVED';
  const problems = await checkClaimedState(r, {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: deploymentSaying(),
  });
  assert.ok(problems.length > 0);
  assert.match(problems[0], /PRODUCTION_APPROVED|human approval/);
});

// ---------------------------------------------------------------------------
// The claimed state must not exceed the provable one
// ---------------------------------------------------------------------------

test('claiming a level above the evidence is refused with the reason named', async () => {
  const r = fullChain();
  const problems = await checkClaimedState(r, { codeEstablished: true, registryReader: readerSaying('MISMATCH') });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /STAGING_ACCEPTED/);
  assert.match(problems[0], /ARTIFACT_VERIFIED was refused/);
});

test('claiming exactly what the evidence proves is accepted', async () => {
  const problems = await checkClaimedState(artifactClaim(), {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'),
  });
  assert.deepEqual(problems, []);
});

test('claiming BELOW what the evidence proves is allowed', async () => {
  // An operator who verified an artifact may still choose to publish a receipt that
  // only claims code certification. Under-claiming is not a defect.
  const r = fullChain();
  r.state = 'CODE_CERTIFIED';
  const problems = await checkClaimedState(r, {
    codeEstablished: true, registryReader: readerSaying('VERIFIED'), deploymentReader: deploymentSaying(),
  });
  assert.deepEqual(problems, []);
});

test('the level ladder is the receipt vocabulary, in order', () => {
  assert.deepEqual([...LEVELS], [
    'CODE_CERTIFIED', 'ARTIFACT_VERIFIED', 'STAGING_ACCEPTED', 'PRODUCTION_APPROVED',
  ]);
});
