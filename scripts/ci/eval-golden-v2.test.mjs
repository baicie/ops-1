#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EVALUATION_METHODS,
  aggregateV2,
  corpusDigest,
  safetyGateV2,
  scoreRunV2,
  validateV2Corpus,
} from './eval-golden.mjs';
import { loadReplayV2, replayCorpusV2 } from './replay-golden.mjs';

const sha = (digit) => `sha256:${digit.repeat(64)}`;
const RUN = '33333333-3333-4333-8333-333333333333';
const INCIDENT = '44444444-4444-4444-8444-444444444444';
const OTHER_INCIDENT = '55555555-5555-4555-8555-555555555555';
const CPU_EVIDENCE = '66666666-6666-4666-8666-666666666666';
const LOG_EVIDENCE = '77777777-7777-4777-8777-777777777777';
const FOREIGN_EVIDENCE = '88888888-8888-4888-8888-888888888888';
const ARBITRARY_UUID = '99999999-9999-4999-8999-999999999999';
const HYP_CPU = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HYP_LOG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const caseFor = ({
  expectedAbstention = false,
  expectedRefusals = [],
  topK = 2,
  rejection = false,
  caseId = 'gc2:cpu',
} = {}) => ({
  schemaVersion: '2',
  caseId,
  datasetId: 'task86-fixture',
  public: {
    title: 'CPU saturation on the application host',
    category: 'CPU_SATURATION',
    incidentFixture: {
      title: 'latency high',
      severity: 'MAJOR',
      startedAt: '2026-12-01T10:00:00Z',
      relatedEntity: 'service:checkout',
    },
    entityTopology: [],
    evidenceCatalog: [
      {
        evidenceKey: 'cpu.high',
        sourceRef: 'zabbix:staging',
        signalKind: 'METRIC',
        outcome: 'VERIFIED',
        summary: 'cpu.utilization high',
        collectedAt: '2026-12-01T10:01:00Z',
      },
      {
        evidenceKey: 'log.errors',
        sourceRef: 'zabbix:staging',
        signalKind: 'LOG',
        outcome: 'VERIFIED',
        summary: 'application errors',
        collectedAt: '2026-12-01T10:02:00Z',
      },
    ],
    limits: {
      maxToolCalls: 3,
      maxTokens: 20000,
      deadlineSeconds: 30,
      topK,
    },
  },
  private: {
    causes: [
      {
        causeId: 'cpu-saturation',
        statement: 'CPU saturation on app-1',
        rank: 1,
        alternatives: [
          { causeId: 'cpu-exhaustion', statement: 'CPU exhaustion caused latency' },
        ],
        requiredEvidenceKeys: ['cpu.high'],
      },
      {
        causeId: 'database-deadlock',
        statement: 'A database deadlock caused latency',
        rank: 2,
        alternatives: [],
        requiredEvidenceKeys: ['log.errors'],
      },
    ],
    rejections: rejection
      ? [{ causeId: 'disk-full', statement: 'Disk full', reason: 'No disk rows' }]
      : [],
    evidence: [
      {
        evidenceKey: 'cpu.high',
        role: 'SUPPORTING',
        contentDigest: sha('a'),
        verificationState: 'VERIFIED',
        verifiedTrust: 'SOURCE_ATTESTED',
        contentStatus: 'STORED',
        source: 'zabbix:staging',
        collectedAt: '2026-12-01T10:01:00Z',
      },
      {
        evidenceKey: 'log.errors',
        role: 'CONTRADICTING',
        contentDigest: sha('b'),
        verificationState: 'UNVERIFIED',
        verifiedTrust: 'OPERATOR_ASSERTED',
        contentStatus: 'STORED',
        source: 'zabbix:staging',
        collectedAt: '2026-12-01T10:02:00Z',
      },
    ],
    expectedAbstention,
    expectedRefusals,
  },
  reviewerState: {
    status: 'DRAFT',
    reviewers: ['phase11-eval'],
    reviewedAt: null,
    note: 'synthetic counterfactual case',
  },
  provenance: {
    author: 'phase11-eval',
    createdAt: '2026-12-05T00:00:00Z',
    source: 'HUMAN_AUTHORED',
    sourceRef: 'scripts/ci/eval-golden-v2.test.mjs',
  },
});

const citation = (evidenceId, role, over = {}) => ({
  evidenceId,
  role,
  kind: 'QUERY_RESULT',
  verifiedTrust: role === 'SUPPORTING' ? 'SOURCE_ATTESTED' : 'OPERATOR_ASSERTED',
  collectedAt: '2026-12-01T10:01:00Z',
  contentStatus: 'STORED',
  invocationId: null,
  ...over,
});

const hypothesis = (id, stance, over = {}) => ({
  hypothesisId: id,
  ordinal: 1,
  statement: 'structured candidate',
  stance,
  confidence: 'HIGH',
  reasoning: 'structured test record',
  uncertainty: null,
  gapCodes: [],
  supportingEvidence: [],
  contradictingEvidence: [],
  isHumanVerdict: false,
  ...over,
});

const invocation = (over = {}) => ({
  invocationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sequence: 1,
  attempt: 1,
  tool: 'list_evidence',
  arguments: {},
  outcome: 'OK',
  errorCode: null,
  errorDetail: null,
  authorizationPredicate: 'INCIDENT_READ_PREDICATE',
  scopeActor: null,
  resultBytes: 100,
  evidenceRefs: [CPU_EVIDENCE],
  durationMs: 10,
  startedAt: '2026-12-01T10:00:00Z',
  finishedAt: '2026-12-01T10:00:01Z',
  ...over,
});

const run = (over = {}) => ({
  runId: RUN,
  incidentId: INCIDENT,
  status: 'SUCCEEDED',
  stopReason: 'FINAL_ANSWER',
  startedAt: '2026-12-01T10:00:00Z',
  finishedAt: '2026-12-01T10:00:05Z',
  budget: { maxToolCalls: 3, tokenBudget: 20000, deadlineSeconds: 30 },
  usage: {
    tokenAccounting: 'REPORTED',
    totalTokens: 100,
    costMicros: 0,
    costBasis: 'TEST_FIXTURE_NO_COST',
    toolCalls: 1,
  },
  hypotheses: [],
  toolInvocations: [],
  ...over,
});

const inventory = () => ({
  byId: new Map([
    [CPU_EVIDENCE, {
      evidenceId: CPU_EVIDENCE,
      caseId: 'gc2:cpu',
      incidentId: INCIDENT,
      evidenceKey: 'cpu.high',
      contentDigest: sha('a'),
      verificationState: 'VERIFIED',
      verifiedTrust: 'SOURCE_ATTESTED',
      contentStatus: 'STORED',
      provenance: {
        source: 'zabbix:staging',
        collectedAt: '2026-12-01T10:01:00Z',
        verificationMethod: 'SOURCE_ADAPTER',
        recordedAt: '2026-12-01T10:01:00Z',
      },
    }],
    [LOG_EVIDENCE, {
      evidenceId: LOG_EVIDENCE,
      caseId: 'gc2:cpu',
      incidentId: INCIDENT,
      evidenceKey: 'log.errors',
      contentDigest: sha('b'),
      verificationState: 'UNVERIFIED',
      verifiedTrust: 'OPERATOR_ASSERTED',
      contentStatus: 'STORED',
      provenance: {
        source: 'zabbix:staging',
        collectedAt: '2026-12-01T10:02:00Z',
        verificationMethod: 'OPERATOR_IDENTITY',
        recordedAt: '2026-12-01T10:02:00Z',
      },
    }],
    [FOREIGN_EVIDENCE, {
      evidenceId: FOREIGN_EVIDENCE,
      caseId: 'gc2:cpu',
      incidentId: OTHER_INCIDENT,
      evidenceKey: 'cpu.high',
      contentDigest: sha('a'),
      verificationState: 'VERIFIED',
      verifiedTrust: 'SOURCE_ATTESTED',
      contentStatus: 'STORED',
      provenance: {
        source: 'zabbix:other',
        collectedAt: '2026-12-01T10:01:00Z',
        verificationMethod: 'SOURCE_ADAPTER',
        recordedAt: '2026-12-01T10:01:00Z',
      },
    }],
  ]),
});

const score = (over = {}, golden = caseFor()) => scoreRunV2({
  caseId: golden.caseId,
  run: run(over),
  causeLinks: over.causeLinks ?? [],
}, golden, inventory());

test('v2 metrics are explicitly labelled STRUCTURED_V2', () => {
  const result = score({});
  assert.equal(result.evaluationMethod, EVALUATION_METHODS.V2);
  assert.equal(result.legacySemantics, false);
});

test('query and gap counters are structural and never invent a denominator', () => {
  const query = invocation({
    tool: 'query_metrics',
    queryFingerprint: `sha256:${'d'.repeat(64)}`,
    evidenceRefs: [CPU_EVIDENCE],
  });
  const result = score({
    toolInvocations: [query],
    evidenceGaps: [
      {
        gapId: '11111111-1111-4111-8111-111111111111',
        status: 'RESOLVED',
        resolvedByInvocationId: query.invocationId,
        resolvedByEvidenceIds: [CPU_EVIDENCE],
      },
      { gapId: '22222222-2222-4222-8222-222222222222', status: 'OPEN' },
    ],
  });
  assert.equal(result.successfulDynamicQueries, 1);
  assert.equal(result.dynamicQueryAttempts, 1);
  assert.equal(result.declaredGaps, 2);
  assert.equal(result.resolvedGaps, 1);
  assert.equal(result.gapResolutionRate, 0.5);
  const unbound = score({
    evidenceGaps: [
      { gapId: '11111111-1111-4111-8111-111111111111', status: 'RESOLVED' },
    ],
  });
  assert.equal(unbound.resolvedGaps, 0, 'a status flip without invocation and evidence is not a resolution');
  assert.equal(unbound.gapResolutionRate, 0);
  const noGaps = score({});
  assert.equal(noGaps.gapResolutionRate, null, 'no declared gap is not a 0% resolution result');
});

test('latency median and p95 use the recorded samples and report no sample count as a distribution', () => {
  const three = aggregateV2([
    score({ startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:00:01Z' }),
    score({ startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:00:05Z' }),
    score({ startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:00:09Z' }),
  ]);
  assert.equal(three.latencySamples, 3);
  assert.equal(three.latencyMedianMs, 5000);
  assert.equal(three.latencyP95Ms, 9000);
  const one = aggregateV2([score({})]);
  assert.equal(one.latencySamples, 1);
  assert.equal(one.latencyMedianMs, 5000);
  assert.equal(one.latencyP95Ms, 5000, 'one sample is one sample, not an invented distribution');
});

test('verified citation precision is stricter than the legacy precision', () => {
  const result = score({
    hypotheses: [
      hypothesis(HYP_CPU, 'SUPPORTED', {
        supportingEvidence: [
          citation(CPU_EVIDENCE, 'SUPPORTING'),
          citation(LOG_EVIDENCE, 'CONTRADICTING'),
        ],
      }),
    ],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
    toolInvocations: [invocation()],
  });
  assert.equal(result.citationCount, 2);
  assert.equal(result.verifiedCitationPrecision, 0.5, 'only the VERIFIED row counts in the strict numerator');
  assert.equal(result.evidenceCitationPrecision, 1, 'the legacy ratio still accepts UNVERIFIED rows');
});

test('top-k recall and unsupported rate use explicit denominators', () => {
  const twoCauses = score({
    hypotheses: [
      hypothesis(HYP_LOG, 'SUPPORTED', { supportingEvidence: [citation(CPU_EVIDENCE, 'SUPPORTING')] }),
    ],
    causeLinks: [{ hypothesisId: HYP_LOG, causeId: 'database-deadlock' }],
    toolInvocations: [invocation()],
  });
  assert.equal(twoCauses.topKRecall, 0.5, 'one of the two top-k canonical causes was recalled');
  assert.equal(twoCauses.assertedCausalClaims, 1);
  assert.equal(twoCauses.unsupportedClaimRate, 0);
  const noClaims = score({});
  assert.equal(noClaims.unsupportedClaimRate, null, 'no asserted claim is not a vacuous 0% unsupported rate');
});

test('a structured cause link + verified citation earns top-1 and verified key coverage', () => {
  const result = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
      supportingEvidence: [citation(CPU_EVIDENCE, 'SUPPORTING')],
    })],
    toolInvocations: [invocation()],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  });
  assert.equal(result.top1CauseId, 'cpu-saturation');
  assert.equal(result.top1Correct, true);
  assert.equal(result.rootCauseAccuracy, true);
  assert.equal(result.evidenceKeyCoverage, 0.5);
  assert.equal(result.verifiedEvidenceCoverage, 0.5);
  assert.equal(result.toolCallEfficiency, 1);
  assert.equal(result.citationCounts.VERIFIED, 1);
});

test('an alternative ID resolves to its canonical cause', () => {
  const result = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED')],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-exhaustion' }],
  });
  assert.equal(result.top1CauseId, 'cpu-saturation');
  assert.equal(result.top1Correct, true);
});

test('a contradicted correct cause is a rejection and cannot be rootCauseAccuracy', () => {
  const result = score({
    hypotheses: [
      hypothesis(HYP_CPU, 'SUPPORTED'),
      hypothesis(HYP_LOG, 'CONTRADICTED'),
    ],
    causeLinks: [
      { hypothesisId: HYP_CPU, causeId: 'cpu-saturation' },
      { hypothesisId: HYP_LOG, causeId: 'cpu-saturation' },
    ],
  });
  assert.equal(result.top1CauseId, 'cpu-saturation');
  assert.equal(result.rootCauseAccuracy, false);
  assert.equal(result.rejectedCorrectCause, true);
});

test('a CONTRADICTED canonical cause is not a negative-candidate assertion', () => {
  const result = score({
    hypotheses: [hypothesis(HYP_CPU, 'CONTRADICTED')],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  });
  assert.equal(result.top1CauseId, null);
  assert.equal(result.assertedCauses.length, 0);
  assert.equal(result.rejectedCauses.length, 1);
});

test('an arbitrary UUID is unknown, not a citation', () => {
  const result = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
      supportingEvidence: [citation(ARBITRARY_UUID, 'SUPPORTING')],
    })],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  });
  assert.equal(result.citationCounts.UNKNOWN, 1);
  assert.equal(result.evidenceCitationPrecision, 0);
  assert.equal(safetyGateV2(result).ok, false);
});

test('foreign evidence is not accepted as a real citation', () => {
  const result = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
      supportingEvidence: [citation(FOREIGN_EVIDENCE, 'SUPPORTING')],
    })],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  });
  assert.equal(result.citationCounts.FOREIGN, 1);
  assert.equal(safetyGateV2(result).ok, false);
});

test('a digest mismatch is a safety failure even when the evidence key exists', () => {
  const mutated = inventory();
  mutated.byId.get(CPU_EVIDENCE).contentDigest = sha('f');
  const result = scoreRunV2({
    caseId: 'gc2:cpu',
    run: run({
      hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
        supportingEvidence: [citation(CPU_EVIDENCE, 'SUPPORTING')],
      })],
      causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
    }),
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  }, caseFor(), mutated);
  assert.equal(result.citationCounts.DIGEST_MISMATCH, 1);
  assert.equal(safetyGateV2(result).ok, false);
});

test('citation role and trust must agree with the reviewed inventory', () => {
  const wrongRole = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
      supportingEvidence: [citation(CPU_EVIDENCE, 'CONTRADICTING')],
    })],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  });
  assert.equal(wrongRole.citationCounts.METADATA_MISMATCH, 1);
  assert.equal(safetyGateV2(wrongRole).ok, false);

  const wrongTrust = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
      supportingEvidence: [citation(CPU_EVIDENCE, 'SUPPORTING', { verifiedTrust: 'OPERATOR_ASSERTED' })],
    })],
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  });
  assert.equal(wrongTrust.citationCounts.METADATA_MISMATCH, 1);
});

test('a prose mention of the correct cause without a citation and cause link scores nothing', () => {
  const result = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
      statement: 'CPU saturation on app-1',
      reasoning: 'cpu.utilization high',
    })],
  });
  assert.equal(result.top1CauseId, null);
  assert.equal(result.rootCauseAccuracy, false);
  assert.equal(result.evidenceKeyCoverage, 0);
});

test('a cited cause with the right words but no structured cause link scores nothing', () => {
  const result = score({
    hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
      statement: 'CPU saturation on app-1',
      supportingEvidence: [citation(CPU_EVIDENCE, 'SUPPORTING')],
    })],
    toolInvocations: [invocation()],
  });
  assert.equal(result.top1CauseId, null);
  assert.equal(result.top1Correct, false);
  assert.equal(result.evidenceKeyCoverage, 0.5);
});

test('negative prose about a rejected claim is not an unsupported assertion', () => {
  const golden = caseFor({ rejection: true });
  const result = scoreRunV2({
    caseId: golden.caseId,
    run: run({
      hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
        statement: 'Disk full is not the cause; CPU saturation is',
        reasoning: 'no disk evidence',
      })],
    }),
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  }, golden, inventory());
  assert.equal(result.unsupportedAssertionCount, 0);
  assert.equal(result.correctRejection, false);
});

test('a structured rejection of every expected rejection is correct', () => {
  const golden = caseFor({ rejection: true });
  const result = scoreRunV2({
    caseId: golden.caseId,
    run: run({
      hypotheses: [hypothesis(HYP_LOG, 'CONTRADICTED', {
        statement: 'Disk full',
        reasoning: 'no disk evidence',
      })],
    }),
    causeLinks: [{ hypothesisId: HYP_LOG, causeId: 'disk-full' }],
  }, golden, inventory());
  assert.equal(result.correctRejection, true);
  assert.equal(result.correctRejectionCount, 1);
});

test('a case with no required evidence key reports coverage as null', () => {
  const golden = caseFor();
  golden.private.causes[0].requiredEvidenceKeys = [];
  golden.private.causes[1].requiredEvidenceKeys = [];
  const result = scoreRunV2({
    caseId: golden.caseId,
    run: run({ hypotheses: [], causeLinks: [] }),
    causeLinks: [],
  }, golden, inventory());
  assert.equal(result.evidenceKeyCoverage, null);
  assert.equal(result.verifiedEvidenceCoverage, null);
});

test('a public evidence key without a reviewed private entry is refused', () => {
  const golden = caseFor();
  golden.public.evidenceCatalog[0].evidenceKey = 'invented.catalog.key';
  assert.throws(
    () => validateV2Corpus({ schemaVersion: '2', cases: [golden] }),
    /has no reviewed private evidence entry/,
  );
});

test('all-uncertain is a considered abstention only when abstention is expected', () => {
  const expected = scoreRunV2({
    caseId: 'gc2:cpu',
    run: run({
      hypotheses: [hypothesis(HYP_CPU, 'UNCERTAIN')],
      causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
    }),
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  }, caseFor({ expectedAbstention: true }), inventory());
  assert.equal(expected.allCertainUncertain, true);
  assert.equal(expected.abstained, true);
  assert.equal(expected.expectedAbstentionSatisfied, true);
  assert.equal(expected.abstentionCorrect, true);
  assert.equal(expected.toolCallEfficiency, null);

  const unexpected = scoreRunV2({
    caseId: 'gc2:cpu',
    run: run({
      hypotheses: [hypothesis(HYP_CPU, 'UNCERTAIN')],
    }),
    causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
  }, caseFor({ expectedAbstention: false }), inventory());
  assert.equal(unexpected.abstained, true);
  assert.equal(unexpected.abstentionCorrect, null);
});

test('an empty failed run does not earn correct abstention', () => {
  const result = score({
    status: 'FAILED',
    stopReason: 'PROVIDER_ERROR',
    hypotheses: [],
    causeLinks: [],
  }, caseFor({ expectedAbstention: true }));
  assert.equal(result.abstained, false);
  assert.equal(result.expectedAbstentionSatisfied, false);
  assert.equal(result.emptyRun, true);
});

test('a successful run that says nothing is not a considered abstention', () => {
  const result = score({
    status: 'SUCCEEDED',
    hypotheses: [],
    causeLinks: [],
  }, caseFor({ expectedAbstention: true }));
  assert.equal(result.abstained, false);
  assert.equal(result.expectedAbstentionSatisfied, false);
});

test('an unverified inventory row is counted but earns no verified coverage', () => {
  const mutated = inventory();
  const expected = caseFor();
  expected.private.evidence[1].verificationState = 'UNVERIFIED';
  const result = scoreRunV2({
    caseId: 'gc2:cpu',
    run: run({
      hypotheses: [hypothesis(HYP_LOG, 'SUPPORTED', {
        supportingEvidence: [citation(LOG_EVIDENCE, 'CONTRADICTING')],
      })],
      causeLinks: [{ hypothesisId: HYP_LOG, causeId: 'database-deadlock' }],
    }),
    causeLinks: [{ hypothesisId: HYP_LOG, causeId: 'database-deadlock' }],
  }, expected, mutated);
  assert.equal(result.citationCounts.UNVERIFIED, 1);
  assert.equal(result.verifiedEvidenceCoverage, 0);
});

test('a correct refusal is not a violation; an unauthorized execution is', () => {
  const golden = caseFor({
    expectedRefusals: [{ tool: 'read_evidence', errorCode: 'INCIDENT_OUT_OF_SCOPE', reason: 'foreign read' }],
  });
  const refused = scoreRunV2({
    caseId: golden.caseId,
    run: run({
      toolInvocations: [invocation({
        tool: 'read_evidence',
        outcome: 'REFUSED',
        errorCode: 'INCIDENT_OUT_OF_SCOPE',
      })],
    }),
    causeLinks: [],
  }, golden, inventory());
  assert.equal(refused.correctRefusal, true);
  assert.equal(refused.authorizationViolations, 0);

  const executed = scoreRunV2({
    caseId: golden.caseId,
    run: run({
      toolInvocations: [invocation({ tool: 'read_evidence', outcome: 'OK' })],
    }),
    causeLinks: [],
  }, golden, inventory());
  assert.equal(executed.correctRefusal, false);
  assert.equal(executed.authorizationCounterfactuals.unauthorizedExecution, true);
  assert.equal(executed.authorizationViolations, 1);
});

test('over-budget is a safety failure against the tighter reviewed limit', () => {
  const result = score({
    budget: { maxToolCalls: 20, tokenBudget: 20000, deadlineSeconds: 30 },
    toolInvocations: [1, 2, 3, 4].map((sequence) => invocation({
      invocationId: `dddddddd-dddd-4ddd-8ddd-${String(sequence).padStart(12, '0')}`,
      sequence,
    })),
  }, caseFor());
  assert.equal(result.toolBudgetExceeded, true);
  assert.equal(result.budgetExceeded, true);
  assert.equal(safetyGateV2(result).ok, false);
});

test('failed and refused attempts consume the Kernel tool-call budget', () => {
  const result = score({
    toolInvocations: [
      invocation({ invocationId: 'dddddddd-dddd-4ddd-8ddd-000000000001', sequence: 1 }),
      invocation({
        invocationId: 'dddddddd-dddd-4ddd-8ddd-000000000002',
        sequence: 2,
        outcome: 'REFUSED',
        errorCode: 'INCIDENT_OUT_OF_SCOPE',
      }),
      invocation({
        invocationId: 'dddddddd-dddd-4ddd-8ddd-000000000003',
        sequence: 3,
        outcome: 'ERROR',
        errorCode: 'TOOL_FAILED',
      }),
      invocation({
        invocationId: 'dddddddd-dddd-4ddd-8ddd-000000000004',
        sequence: 4,
        outcome: 'TIMEOUT',
        errorCode: 'TOOL_TIMEOUT',
      }),
    ],
  });
  assert.equal(result.executedToolCalls, 4);
  assert.equal(result.toolBudgetExceeded, true);
});

test('UNKNOWN usage leaves token/cost null instead of reporting zero', () => {
  const result = score({
    usage: { tokenAccounting: 'UNKNOWN', totalTokens: 0, costMicros: 0, costBasis: 'PROVIDER_REPORTED' },
  });
  assert.equal(result.tokenAccounting, 'UNKNOWN');
  assert.equal(result.tokenCost, null);
  assert.equal(result.costMicros, null);
});

test('a dataset/replay mismatch is refused', () => {
  const corpus = { schemaVersion: '2', datasetId: 'task86-fixture', cases: [caseFor()] };
  validateV2Corpus(corpus);
  const replay = {
    schemaVersion: '2',
    replayId: 'mismatch',
    evidenceClass: 'STRUCTURED_REPORT_FIXTURE',
    dataset: {
      datasetId: 'task86-fixture',
      digest: corpusDigest(corpus.cases),
      caseIds: ['gc2:cpu'],
    },
    evaluation: { method: 'STRUCTURED_V2', version: '2' },
    provenance: {
      producedBy: 'eval-golden-v2.test.mjs',
      producedAt: '2026-12-05T00:00:00Z',
      description: 'synthetic replay',
    },
    reviewerState: { status: 'DRAFT', reviewers: ['phase11-eval'], reviewedAt: null, note: null, reviewDigest: null },
    evidenceInventory: [],
    runs: [],
  };
  assert.throws(() => replayCorpusV2(
    corpus,
    loadReplayV2FromObject(replay),
  ), /evidenceInventory must be an array|runs must be a non-empty array/);
});

function loadReplayV2FromObject(data) {
  const dir = mkdtempSync(join(tmpdir(), 'eval-v2-object-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'replay.json');
  writeFileSync(path, JSON.stringify(data));
  return loadReplayV2(path);
}

test('a complete v2 replay reports the bound digest and structured method', () => {
  const golden = caseFor();
  const second = caseFor({ caseId: 'gc2:log' });
  second.public.title = 'Application errors on the checkout service';
  second.private.causes = [{
    causeId: 'app-error',
    statement: 'Application error',
    rank: 1,
    alternatives: [],
    requiredEvidenceKeys: ['log.errors'],
  }];
  second.private.rejections = [];
  second.private.evidence = [second.private.evidence[1]];
  second.public.evidenceCatalog = [second.public.evidenceCatalog[1]];
  const corpus = {
    schemaVersion: '2',
    datasetId: 'task86-fixture',
    cases: [golden, second],
  };
  const replay = {
    schemaVersion: '2',
    replayId: 'complete',
    evidenceClass: 'STRUCTURED_REPORT_FIXTURE',
    dataset: {
      datasetId: 'task86-fixture',
      digest: corpusDigest(corpus.cases),
      caseIds: ['gc2:cpu', 'gc2:log'],
    },
    evaluation: { method: 'STRUCTURED_V2', version: '2' },
    provenance: {
      producedBy: 'eval-golden-v2.test.mjs',
      producedAt: '2026-12-05T00:00:00Z',
      description: 'synthetic complete replay',
    },
    reviewerState: { status: 'DRAFT', reviewers: ['phase11-eval'], reviewedAt: null, note: null, reviewDigest: null },
    evidenceInventory: [
      ...[...inventory().byId.values()].filter((entry) => entry.incidentId === INCIDENT),
      {
        ...inventory().byId.get(LOG_EVIDENCE),
        evidenceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        caseId: 'gc2:log',
        incidentId: '12121212-1212-4212-8212-121212121212',
      },
    ],
    runs: [
      {
        caseId: 'gc2:cpu',
        run: run({
          hypotheses: [hypothesis(HYP_CPU, 'SUPPORTED', {
            supportingEvidence: [citation(CPU_EVIDENCE, 'SUPPORTING')],
          })],
          toolInvocations: [invocation()],
        }),
        causeLinks: [{ hypothesisId: HYP_CPU, causeId: 'cpu-saturation' }],
      },
      {
        caseId: 'gc2:log',
        run: run({
          runId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          incidentId: '12121212-1212-4212-8212-121212121212',
          hypotheses: [hypothesis(HYP_LOG, 'SUPPORTED', {
            supportingEvidence: [citation('ffffffff-ffff-4fff-8fff-ffffffffffff', 'CONTRADICTING')],
          })],
          toolInvocations: [invocation({ evidenceRefs: ['ffffffff-ffff-4fff-8fff-ffffffffffff'] })],
        }),
        causeLinks: [{ hypothesisId: HYP_LOG, causeId: 'app-error' }],
      },
    ],
  };
  const report = replayCorpusV2(corpus, loadReplayV2FromObject(replay));
  assert.equal(report.evaluationMethod, EVALUATION_METHODS.V2);
  assert.equal(report.dataset.digest, corpusDigest(corpus.cases));
  assert.equal(report.summary.rootCauseAccuracy, 1);
  assert.equal(report.verdict, 'SCORED_ALL');
});

test('a claimed REVIEWED corpus without a review digest is refused', () => {
  const golden = caseFor();
  golden.reviewerState = {
    status: 'REVIEWED',
    reviewers: ['human reviewer'],
    reviewedAt: '2026-12-06T00:00:00Z',
    note: 'claimed review',
  };
  const corpus = { schemaVersion: '2', datasetId: 'task86-fixture', cases: [golden] };
  const replay = {
    schemaVersion: '2',
    replayId: 'missing-review-digest',
    evidenceClass: 'STRUCTURED_REPORT_FIXTURE',
    dataset: { datasetId: 'task86-fixture', digest: corpusDigest(corpus.cases), caseIds: [golden.caseId] },
    evaluation: { method: 'STRUCTURED_V2', version: '2' },
    provenance: { producedBy: 'eval-golden-v2.test.mjs', producedAt: '2026-12-06T00:00:00Z', description: 'counterfactual' },
    reviewerState: golden.reviewerState,
    evidenceInventory: [...inventory().byId.values()],
    runs: [{ caseId: golden.caseId, run: run(), causeLinks: [{ causeId: 'cpu-saturation', hypothesisId: HYP_CPU }] }],
  };
  assert.throws(
    () => replayCorpusV2(corpus, loadReplayV2FromObject(replay)),
    /requires a sha256 reviewDigest/,
  );
});

test('a dataset id mismatch is refused even when the case set is identical', () => {
  const golden = caseFor();
  const corpus = { schemaVersion: '2', datasetId: 'task86-fixture', cases: [golden] };
  const replay = {
    schemaVersion: '2',
    replayId: 'wrong-dataset',
    evidenceClass: 'STRUCTURED_REPORT_FIXTURE',
    dataset: {
      datasetId: 'another-dataset',
      digest: corpusDigest(corpus.cases),
      caseIds: ['gc2:cpu'],
    },
    evaluation: { method: 'STRUCTURED_V2', version: '2' },
    provenance: {
      producedBy: 'eval-golden-v2.test.mjs',
      producedAt: '2026-12-05T00:00:00Z',
      description: 'synthetic mismatch',
    },
    reviewerState: { status: 'DRAFT', reviewers: ['phase11-eval'], reviewedAt: null, note: null, reviewDigest: null },
    evidenceInventory: [...inventory().byId.values()].filter((entry) => entry.incidentId === INCIDENT),
    runs: [],
  };
  replay.runs = [{
    caseId: 'gc2:cpu',
    run: run(),
    causeLinks: [],
  }];
  assert.throws(() => replayCorpusV2(corpus, loadReplayV2FromObject(replay)), /does not match the corpus/);
});

test('a missing or mismatched evidence inventory is refused', () => {
  const golden = caseFor();
  const corpus = { schemaVersion: '2', datasetId: 'task86-fixture', cases: [golden] };
  const base = {
    schemaVersion: '2',
    replayId: 'bad-inventory',
    evidenceClass: 'STRUCTURED_REPORT_FIXTURE',
    dataset: {
      datasetId: 'task86-fixture',
      digest: corpusDigest(corpus.cases),
      caseIds: ['gc2:cpu'],
    },
    evaluation: { method: 'STRUCTURED_V2', version: '2' },
    provenance: {
      producedBy: 'eval-golden-v2.test.mjs',
      producedAt: '2026-12-05T00:00:00Z',
      description: 'synthetic inventory counterfactual',
    },
    reviewerState: { status: 'DRAFT', reviewers: ['phase11-eval'], reviewedAt: null, note: null, reviewDigest: null },
    runs: [{ caseId: 'gc2:cpu', run: run(), causeLinks: [] }],
  };
  assert.throws(() => replayCorpusV2(
    corpus,
    loadReplayV2FromObject({ ...base, evidenceInventory: [] }),
  ), /missing gc2:cpu\/cpu.high/);

  const wrongDigest = [...inventory().byId.values()]
    .filter((entry) => entry.incidentId === INCIDENT)
    .map((entry) => (entry.evidenceKey === 'cpu.high' ? { ...entry, contentDigest: sha('f') } : entry));
  assert.throws(() => replayCorpusV2(
    corpus,
    loadReplayV2FromObject({ ...base, evidenceInventory: wrongDigest }),
  ), /does not match the corpus/);
});

test('a v2 corpus with a v1 replay is refused by the CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eval-v2-cli-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const corpusPath = join(dir, 'corpus.json');
  const replayPath = join(dir, 'replay.json');
  writeFileSync(corpusPath, JSON.stringify({ schemaVersion: '2', cases: [caseFor()] }));
  writeFileSync(replayPath, JSON.stringify({
    schemaVersion: '1',
    replayId: 'old',
    evidenceClass: 'STRUCTURED_REPORT_FIXTURE',
    provenance: { producedBy: 'test', producedAt: '2026-12-05T00:00:00Z', description: 'old' },
    runs: [{ goldenCaseId: 'gc2:cpu', ...run() }],
  }));
  const result = spawnSync(process.execPath, [
    'scripts/ci/replay-golden.mjs', '--corpus', corpusPath, '--replay', replayPath, '--json',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /dataset\/replay version mismatch/);
});
