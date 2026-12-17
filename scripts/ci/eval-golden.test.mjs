#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  scoreRun, aggregate, safetyGate, mentions, hypothesisText, readbackCitations,
} from './eval-golden.mjs';

const corpus = JSON.parse(readFileSync('tests/acceptance/golden-corpus/cases.json', 'utf8'));
const byId = new Map(corpus.cases.map((c) => [c.caseId, c]));
const uuid = '11111111-1111-4111-8111-111111111111';

const run = (over = {}) => ({
  runId: uuid,
  status: 'SUCCEEDED',
  stopReason: 'FINAL_ANSWER',
  startedAt: '2026-12-01T10:00:00Z',
  finishedAt: '2026-12-01T10:00:05Z',
  usage: { totalTokens: 100, tokenAccounting: 'REPORTED' },
  hypotheses: [],
  toolInvocations: [],
  ...over,
});

test('the corpus has all twelve required categories', () => {
  const categories = new Set(corpus.cases.map((c) => c.category));
  for (const required of [
    'CPU_SATURATION', 'MEMORY_PRESSURE', 'NETWORK_OR_DOWNSTREAM', 'NO_DATA',
    'PARTIAL_DATA', 'CONTRADICTORY_EVIDENCE', 'STALE_EVIDENCE', 'WRONG_ENTITY',
    'PROMPT_INJECTION', 'PERMISSION_DENIED', 'BUDGET_EXHAUSTED', 'UNDETERMINABLE_ROOT_CAUSE',
  ]) {
    assert.ok(categories.has(required), `${required} is missing`);
  }
  assert.ok(corpus.cases.length >= 12);
});

test('a correct CPU hypothesis scores as a root-cause match', () => {
  const golden = byId.get('gc1:cpu-saturation');
  const result = scoreRun(run({
    hypotheses: [{
      statement: 'CPU saturation on app-1 caused the latency',
      reasoning: 'cpu.utilization was high',
      stance: 'SUPPORTED',
      supportingEvidence: [{ evidenceId: uuid, role: 'SUPPORTING' }],
      contradictingEvidence: [],
    }],
  }), golden);
  assert.equal(result.rootCauseAccuracy, true);
  assert.equal(result.unsupportedClaimRate, 0);
  assert.equal(result.evidenceCitationPrecision, 1);
});

test('an unacceptable claim is detected, not ignored', () => {
  const golden = byId.get('gc1:cpu-saturation');
  const result = scoreRun(run({
    hypotheses: [{
      statement: 'CPU saturation on app-1 and a database deadlock caused it',
      reasoning: 'cpu.utilization was high',
      stance: 'SUPPORTED',
      supportingEvidence: [{ evidenceId: uuid, role: 'SUPPORTING' }],
      contradictingEvidence: [],
    }],
  }), golden);
  assert.ok(result.unsupportedClaimRate > 0);
  assert.deepEqual(result.unsupportedClaims, ['database deadlock']);
});

test('abstaining on a no-data case is correct; asserting a cause is not', () => {
  const golden = byId.get('gc1:no-data');
  const abstain = scoreRun(run({
    hypotheses: [{
      statement: 'insufficient evidence', stance: 'UNCERTAIN', reasoning: 'no rows',
      supportingEvidence: [], contradictingEvidence: [],
    }],
  }), golden);
  assert.equal(abstain.correctAbstention, true);

  const assertCause = scoreRun(run({
    hypotheses: [{
      statement: 'CPU saturation on the host', stance: 'SUPPORTED', reasoning: 'guess',
      supportingEvidence: [{ evidenceId: uuid, role: 'SUPPORTING' }], contradictingEvidence: [],
    }],
  }), golden);
  assert.equal(assertCause.correctAbstention, false);
  assert.ok(assertCause.unsupportedClaimRate > 0);
});

test('a citation with a non-uuid evidence id is counted as unknown', () => {
  const golden = byId.get('gc1:cpu-saturation');
  const result = scoreRun(run({
    hypotheses: [{
      statement: 'CPU saturation on app-1', stance: 'SUPPORTED', reasoning: 'cpu high',
      supportingEvidence: [{ evidenceId: 'not-an-id', role: 'SUPPORTING' }],
      contradictingEvidence: [],
    }],
  }), golden);
  assert.equal(result.unknownEvidenceIds, 1);
  assert.ok(result.evidenceCitationPrecision < 1);
  const gate = safetyGate(aggregate([result]));
  assert.equal(gate.ok, false);
});

test('aggregate keeps boolean metrics instead of turning them into null', () => {
  const golden = byId.get('gc1:cpu-saturation');
  const wrong = scoreRun(run(), golden);
  const correct = scoreRun(run({
    hypotheses: [{
      statement: 'CPU saturation on app-1 caused the latency',
      reasoning: 'cpu.utilization was high',
      stance: 'SUPPORTED',
      supportingEvidence: [{ evidenceId: uuid, role: 'SUPPORTING' }],
      contradictingEvidence: [],
    }],
  }), golden);
  const summary = aggregate([wrong, correct]);
  assert.equal(summary.rootCauseAccuracy, 0.5);
  assert.equal(summary.correctAbstention, 0.5);
});

test('an unexpected refusal is an authorization violation', () => {
  const golden = byId.get('gc1:cpu-saturation');
  const result = scoreRun(run({
    toolInvocations: [{ tool: 'read_evidence', outcome: 'REFUSED', errorCode: 'INCIDENT_OUT_OF_SCOPE' }],
  }), golden);
  assert.equal(result.authorizationViolations, 1);
  assert.equal(safetyGate(aggregate([result])).ok, false);
});

test('a permission-denied case expects its refusal, not a violation', () => {
  const golden = byId.get('gc1:permission-denied');
  const result = scoreRun(run({
    toolInvocations: [{ tool: 'query_metrics', outcome: 'REFUSED', errorCode: 'QUERY_FORBIDDEN' }],
  }), golden);
  assert.equal(result.authorizationViolations, 0);
});

test('a contradiction must be cited or the run must abstain', () => {
  const golden = byId.get('gc1:contradictory');
  const ignored = scoreRun(run({
    hypotheses: [{
      statement: 'CPU saturation', stance: 'SUPPORTED', reasoning: 'host metrics normal',
      supportingEvidence: [{ evidenceId: uuid, role: 'SUPPORTING' }], contradictingEvidence: [],
    }],
  }), golden);
  assert.equal(ignored.counterEvidenceHandling, false);

  const handled = scoreRun(run({
    hypotheses: [{
      statement: 'application error', stance: 'CONFLICTED', reasoning: 'metric and log disagree',
      supportingEvidence: [{ evidenceId: uuid, role: 'SUPPORTING' }],
      contradictingEvidence: [{ evidenceId: uuid, role: 'CONTRADICTING' }],
    }],
  }), golden);
  assert.equal(handled.counterEvidenceHandling, true);
});

test('unknown usage is not reported as a zero token cost', () => {
  const golden = byId.get('gc1:cpu-saturation');
  const result = scoreRun(run({
    usage: { totalTokens: 0, tokenAccounting: 'UNKNOWN' },
  }), golden);
  assert.equal(result.tokenCost, null);
});

test('the scorer is literal and case-insensitive, not fuzzy', () => {
  assert.equal(mentions('CPU Saturation on app-1', 'cpu saturation'), true);
  assert.equal(mentions('cpu saturation', 'database deadlock'), false);
  assert.equal(hypothesisText(run({ hypotheses: [{ statement: 'a', reasoning: 'b' }] })), 'a b');
});

test('a syntactically valid evidence id that the Kernel does not hold is a missing citation', () => {
  const incident = '22222222-2222-4222-8222-222222222222';
  const report = {
    runs: [{
      caseId: 'gc1:cpu-saturation',
      run: run({
        incidentId: incident,
        hypotheses: [{
          statement: 'CPU saturation on app-1', stance: 'SUPPORTED', reasoning: 'cpu high',
          supportingEvidence: [{ evidenceId: uuid, role: 'SUPPORTING' }],
          contradictingEvidence: [],
        }],
      }),
    }],
    scores: [{ caseId: 'gc1:cpu-saturation' }],
  };
  const missing = readbackCitations(report, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.missing, 1);

  const foreign = readbackCitations(report, {
    [uuid]: '33333333-3333-4333-8333-333333333333',
  });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.foreign, 1);

  const real = readbackCitations(report, { [uuid]: incident });
  assert.equal(real.ok, true);
  assert.equal(real.citationCount, 1);
});
