import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ASSERT = new URL('./assert_scenario_a.mjs', import.meta.url).pathname;

function runFile(document) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-a-'));
  const path = join(dir, 'run.json');
  writeFileSync(path, JSON.stringify(document));
  return spawnSync(process.execPath, [ASSERT, path], { encoding: 'utf8' });
}

function validRun() {
  const hypothesisId = '11111111-1111-4111-8111-111111111111';
  const revisedId = '22222222-2222-4222-8222-222222222222';
  const gapId = '33333333-3333-4333-8333-333333333333';
  const invocationId = '44444444-4444-4444-8444-444444444444';
  const evidenceId = '55555555-5555-4555-8555-555555555555';
  const fingerprint = 'sha256:' + 'a'.repeat(64);
  return {
    runId: '66666666-6666-4666-8666-666666666666',
    status: 'SUCCEEDED',
    adapter: 'HTTP_OPENAI_COMPATIBLE',
    synthetic: false,
    hypotheses: [
      {
        hypothesisId,
        ordinal: 1,
        revision: 1,
        previousRevisionId: null,
        revisionNote: null,
        statement: 'The incident is explained by the controlled metric saturation.',
        stance: 'SUPPORTED',
        confidence: 'MEDIUM',
        reasoning: 'The observation exists and is cited.',
        supportingEvidence: [],
        contradictingEvidence: [],
        isHumanVerdict: false,
      },
      {
        hypothesisId: revisedId,
        ordinal: 2,
        revision: 2,
        previousRevisionId: hypothesisId,
        revisionNote: 'The attested query filled the declared gap.',
        statement: 'The attested observation confirms the controlled saturation.',
        stance: 'SUPPORTED',
        confidence: 'MEDIUM',
        reasoning: 'The Kernel resolved the gap with attested evidence.',
        supportingEvidence: [{ evidenceId }],
        contradictingEvidence: [],
        isHumanVerdict: false,
      },
    ],
    evidenceGaps: [
      {
        gapId,
        hypothesisId,
        requiredSignal: 'METRIC',
        status: 'RESOLVED',
        resolvedByInvocationId: invocationId,
        resolvedByEvidenceIds: [evidenceId],
        resolutionCode: 'GAP_EVIDENCE_ATTESTED',
      },
    ],
    toolInvocations: [
      {
        invocationId,
        tool: 'query_metrics',
        outcome: 'OK',
        gapId,
        evidenceRefs: [evidenceId],
        queryFingerprint: fingerprint,
      },
    ],
    verifications: [{ verificationId: '77777777-7777-4777-8777-777777777777' }],
    reportSnapshot: { schemaVersion: 'opsweave.investigation-report/v1' },
  };
}

test('a complete lifecycle is accepted and reports the chain', () => {
  const result = runFile(validRun());
  assert.equal(result.status, 0, result.stderr);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.verdict, 'SCENARIO_A_LIFECYCLE_VERIFIED');
  assert.equal(verdict.gapStatus, 'RESOLVED');
});

test('a run without a resolved gap is rejected', () => {
  const run = validRun();
  run.evidenceGaps[0].status = 'INCONCLUSIVE';
  const result = runFile(run);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RESOLVED/);
});

test('a revision without its predecessor is rejected', () => {
  const run = validRun();
  run.hypotheses[1].previousRevisionId = null;
  const result = runFile(run);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not point at the first hypothesis/);
});

test('an unbound query is rejected', () => {
  const run = validRun();
  run.toolInvocations[0].gapId = null;
  const result = runFile(run);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /carried the resolved gap id/);
});

test('a synthetic adapter run cannot stand in for Scenario A', () => {
  const run = validRun();
  run.adapter = 'TEST_FIXTURE';
  const result = runFile(run);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HTTP_OPENAI_COMPATIBLE/);
});

test('a hypothesis that claims to be a human verdict is rejected', () => {
  const run = validRun();
  run.hypotheses[0].isHumanVerdict = true;
  const result = runFile(run);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /human verdict/);
});
