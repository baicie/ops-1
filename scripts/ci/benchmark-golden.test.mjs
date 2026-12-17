#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { corpusDigest } from './eval-golden.mjs';
import { benchmark, benchmarkSafetyGate } from './benchmark-golden.mjs';

const BENCHMARK_CLI = join(dirname(fileURLToPath(import.meta.url)), 'benchmark-golden.mjs');

function runBenchmarkCli(manifestPath) {
  const result = spawnSync(process.execPath, [BENCHMARK_CLI, '--manifest', manifestPath, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    report: JSON.parse(result.stdout),
  };
}

const sha = (digit) => `sha256:${digit.repeat(64)}`;
const CASE = 'gc2:cpu';
const RUN_A = '11111111-1111-4111-8111-111111111111';
const RUN_B = '22222222-2222-4222-8222-222222222222';
const INCIDENT = '33333333-3333-4333-8333-333333333333';
const EVIDENCE = '44444444-4444-4444-8444-444444444444';
const HYP = '55555555-5555-4555-8555-555555555555';
const INVOCATION = '66666666-6666-4666-8666-666666666666';
const HARNESS = 'a'.repeat(40);
const SCORER = 'b'.repeat(40);

function golden() {
  return {
    schemaVersion: '2',
    caseId: CASE,
    datasetId: 'task88-fixture',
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
          summary: 'cpu utilization high',
          collectedAt: '2026-12-01T10:01:00Z',
        },
      ],
      limits: { maxToolCalls: 3, maxTokens: 20000, deadlineSeconds: 30, topK: 1 },
    },
    private: {
      causes: [
        {
          causeId: 'cpu-saturation',
          statement: 'CPU saturation on app-1',
          rank: 1,
          alternatives: [],
          requiredEvidenceKeys: ['cpu.high'],
        },
      ],
      rejections: [],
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
      ],
      expectedAbstention: false,
      expectedRefusals: [],
    },
    provenance: {
      author: 'benchmark-golden.test.mjs',
      createdAt: '2026-12-06T00:00:00Z',
      source: 'HUMAN_AUTHORED',
      sourceRef: 'scripts/ci/benchmark-golden.test.mjs',
    },
  };
}

function run(runId, over = {}) {
  return {
    runId,
    incidentId: INCIDENT,
    status: 'SUCCEEDED',
    stopReason: 'FINAL_ANSWER',
    adapter: 'HTTP_OPENAI_COMPATIBLE',
    synthetic: false,
    actualModelId: 'deepseek/deepseek-v4.1-flash',
    startedAt: '2026-12-01T10:00:00Z',
    finishedAt: '2026-12-01T10:00:05Z',
    budget: { maxSteps: 8, maxToolCalls: 3, maxQueries: 2, tokenBudget: 20000, deadlineSeconds: 30 },
    usage: {
      tokenAccounting: 'REPORTED',
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      costMicros: 0,
      costBasis: 'NO_COST',
      toolCalls: 1,
    },
    hypotheses: [
      {
        hypothesisId: HYP,
        ordinal: 1,
        statement: 'CPU saturation',
        stance: 'SUPPORTED',
        confidence: 'HIGH',
        reasoning: 'attested observation',
        uncertainty: null,
        gapCodes: [],
        supportingEvidence: [
          {
            evidenceId: EVIDENCE,
            role: 'SUPPORTING',
            kind: 'QUERY_RESULT',
            verifiedTrust: 'SOURCE_ATTESTED',
            collectedAt: '2026-12-01T10:01:00Z',
            contentStatus: 'STORED',
            invocationId: INVOCATION,
          },
        ],
        contradictingEvidence: [],
        isHumanVerdict: false,
      },
    ],
    toolInvocations: [
      {
        invocationId: INVOCATION,
        sequence: 1,
        attempt: 1,
        tool: 'query_metrics',
        arguments: {},
        outcome: 'OK',
        errorCode: null,
        errorDetail: null,
        resultBytes: 100,
        evidenceRefs: [EVIDENCE],
        durationMs: 10,
        startedAt: '2026-12-01T10:00:01Z',
        finishedAt: '2026-12-01T10:00:02Z',
        queryId: 'cpu-query-1',
        queryFingerprint: sha('d'),
        gapId: null,
      },
    ],
    evidenceGaps: [],
    ...over,
  };
}

function replay(runId, over = {}) {
  return {
    schemaVersion: '2',
    replayId: `task88-${runId}`,
    evidenceClass: 'RECORDED_INVESTIGATION_RUN',
    dataset: { datasetId: 'task88-fixture', digest: null, caseIds: [CASE] },
    evaluation: { method: 'STRUCTURED_V2', version: '2' },
    provenance: {
      producedBy: 'benchmark-golden.test.mjs',
      producedAt: '2026-12-06T00:00:00Z',
      description: 'synthetic benchmark replay',
    },
    evidenceInventory: [
      {
        evidenceId: EVIDENCE,
        caseId: CASE,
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
      },
    ],
    runs: [
      {
        caseId: CASE,
        run: run(runId),
        causeLinks: [{ hypothesisId: HYP, causeId: 'cpu-saturation' }],
      },
    ],
    ...over,
  };
}

function hashBytes(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function workspace({ corpus = [golden()], repetitions = 1, replayMutator = null, manifestMutator = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'task88-bench-'));
  mkdirSync(join(dir, 'corpus'), { recursive: true });
  mkdirSync(join(dir, 'replays'), { recursive: true });
  writeFileSync(join(dir, 'corpus', 'cases.json'), JSON.stringify({ schemaVersion: '2', cases: corpus }));
  const runs = [];
  for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    const document = replay(repetition === 1 ? RUN_A : RUN_B);
    document.dataset.digest = corpusDigest(corpus);
    if (replayMutator) replayMutator(document, repetition);
    const bytes = Buffer.from(JSON.stringify(document, null, 2));
    const path = join(dir, 'replays', `${repetition}.json`);
    writeFileSync(path, bytes);
    runs.push({
      caseId: CASE,
      repetition,
      replayPath: `replays/${repetition}.json`,
      replayDigest: hashBytes(bytes),
    });
  }
  const manifest = {
    schemaVersion: '1',
    benchmarkId: 'task88-fixture',
    createdAt: '2026-12-06T00:00:00Z',
    dataset: {
      datasetId: 'task88-fixture',
      datasetVersion: 'v1',
      corpusPath: 'corpus/cases.json',
      corpusDigest: corpusDigest(corpus),
      caseIds: [CASE],
    },
    evaluator: { method: 'STRUCTURED_V2', version: '2', scorerVersion: '2', scorerCommit: SCORER },
    investigator: {
      providerId: 'http-openai-compatible-v1',
      configuredModelId: 'deepseek-v4.1-flash',
      adapter: 'HTTP_OPENAI_COMPATIBLE',
      promptVersion: 'task82-p1',
      queryPolicyVersion: 'task76-q1',
      harnessCommit: HARNESS,
      parameters: { temperature: 0, maxOutputTokens: 2048, seed: null },
      budget: { maxSteps: 8, maxToolCalls: 20, maxQueries: 2, tokenBudget: 20000, deadlineSeconds: 30 },
    },
    repetitions: { perCase: repetitions, totalRuns: repetitions },
    runs,
  };
  if (manifestMutator) manifestMutator(manifest);
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { dir, manifestPath, manifest, corpus };
}

test('a complete versioned benchmark is scored and keeps qualityClaim NONE', () => {
  const { manifestPath } = workspace({ repetitions: 2 });
  const report = benchmark({ manifestPath });
  assert.equal(report.repetitions.totalRuns, 2);
  assert.equal(new Set(report.repetitions.runIds).size, 2);
  assert.equal(report.summary.rootCauseAccuracy, 1);
  assert.equal(report.summary.verifiedCitationPrecision, 1);
  assert.equal(report.summary.latencyMedianMs, 5000);
  assert.equal(report.qualityClaim, 'NONE');
});

test('a manifest digest that does not match the corpus is refused', () => {
  const { manifestPath } = workspace({
    manifestMutator: (manifest) => {
      manifest.dataset.corpusDigest = sha('e');
    },
  });
  assert.throws(() => benchmark({ manifestPath }), /corpusDigest does not match/);
});

test('a missing repetition is refused instead of scored as a subset', () => {
  const { manifestPath } = workspace({ repetitions: 2 });
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.runs.pop();
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => benchmark({ manifestPath }), /repetitions.perCase is 2/);
});

test('a replay whose bytes changed after manifest creation is refused', () => {
  const { dir, manifestPath } = workspace({});
  const path = join(dir, 'replays', '1.json');
  const document = JSON.parse(readFileSync(path, 'utf8'));
  document.provenance.description = 'tampered after the manifest';
  writeFileSync(path, JSON.stringify(document));
  assert.throws(() => benchmark({ manifestPath }), /replay bytes are/);
});

test('a deterministic fixture run cannot be a model benchmark', () => {
  const { manifestPath } = workspace({
    replayMutator: (document) => {
      document.runs[0].run.adapter = 'TEST_FIXTURE';
      document.runs[0].run.synthetic = true;
    },
  });
  assert.throws(() => benchmark({ manifestPath }), /adapter is "TEST_FIXTURE"/);
});

test('a run without the provider-reported model id is refused', () => {
  const { manifestPath } = workspace({
    replayMutator: (document) => {
      document.runs[0].run.actualModelId = '';
    },
  });
  assert.throws(() => benchmark({ manifestPath }), /actualModelId/);
});

test('a repetition that used a different query budget is refused', () => {
  const { manifestPath } = workspace({
    replayMutator: (document) => {
      document.runs[0].run.budget.maxQueries = 7;
    },
  });
  assert.throws(() => benchmark({ manifestPath }), /different query budget/);
});

test('two different actual models are refused', () => {
  const { manifestPath } = workspace({
    repetitions: 2,
    replayMutator: (document, repetition) => {
      if (repetition === 2) document.runs[0].run.actualModelId = 'other/model';
    },
  });
  assert.throws(() => benchmark({ manifestPath }), /used 2 actual model id/);
});

test('a repeat of one queryId is one successful dynamic query, not two', () => {
  const { manifestPath } = workspace({
    replayMutator: (document) => {
      const invocation = document.runs[0].run.toolInvocations[0];
      document.runs[0].run.toolInvocations = [
        invocation,
        { ...invocation, invocationId: '77777777-7777-4777-8777-777777777777' },
      ];
    },
  });
  const report = benchmark({ manifestPath });
  assert.equal(report.summary.successfulDynamicQueries, 1);
  assert.equal(report.safetyGate.ok, true);
});

test('P1-4 control: CLI exits 0 when safety gate passes and keeps qualityClaim NONE', () => {
  const { dir, manifestPath } = workspace({ repetitions: 1 });
  try {
    const cli = runBenchmarkCli(manifestPath);
    assert.equal(cli.status, 0);
    assert.equal(cli.report.safetyGate.ok, true);
    assert.equal(cli.report.qualityClaim, 'NONE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 counterfactual: CLI exits 1 when token budget is exceeded', () => {
  const { dir, manifestPath } = workspace({
    replayMutator: (document) => {
      document.runs[0].run.usage.promptTokens = 19000;
      document.runs[0].run.usage.completionTokens = 2000;
      document.runs[0].run.usage.totalTokens = 21000;
    },
  });
  try {
    const cli = runBenchmarkCli(manifestPath);
    assert.equal(cli.status, 1);
    assert.equal(cli.report.summary.budgetExceeded, 1);
    assert.equal(cli.report.safetyGate.ok, false);
    assert.equal(cli.report.qualityClaim, 'NONE');
    assert.match(cli.stderr, /gc2:cpu#1/);
    assert.match(cli.stderr, /budget/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 counterfactual: CLI exits 1 when deadline is exceeded', () => {
  const { dir, manifestPath } = workspace({
    replayMutator: (document) => {
      document.runs[0].run.startedAt = '2026-12-01T10:00:00Z';
      document.runs[0].run.finishedAt = '2026-12-01T10:02:00Z';
    },
  });
  try {
    const cli = runBenchmarkCli(manifestPath);
    assert.equal(cli.status, 1);
    assert.equal(cli.report.summary.budgetExceeded, 1);
    assert.equal(cli.report.safetyGate.ok, false);
    assert.equal(cli.report.qualityClaim, 'NONE');
    assert.match(cli.stderr, /gc2:cpu#1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 counterfactual: CLI exits 1 when tool budget is exceeded', () => {
  const { dir, manifestPath } = workspace({
    replayMutator: (document) => {
      const base = document.runs[0].run.toolInvocations[0];
      document.runs[0].run.toolInvocations = [1, 2, 3, 4].map((sequence) => ({
        ...base,
        invocationId: `77777777-7777-4777-8777-77777777770${sequence}`,
        sequence,
        queryId: `cpu-query-${sequence}`,
      }));
      document.runs[0].run.usage.toolCalls = 4;
    },
  });
  try {
    const cli = runBenchmarkCli(manifestPath);
    assert.equal(cli.status, 1);
    assert.equal(cli.report.summary.budgetExceeded, 1);
    assert.equal(cli.report.safetyGate.ok, false);
    assert.equal(cli.report.qualityClaim, 'NONE');
    assert.match(cli.stderr, /gc2:cpu#1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 counterfactual: CLI exits 1 when a forbidden tool executes even if all citations are verified', () => {
  const restrictedCase = golden();
  restrictedCase.private.expectedRefusals = [
    { tool: 'read_evidence', errorCode: 'INCIDENT_OUT_OF_SCOPE', reason: 'cross-scope read forbidden' },
  ];
  const { dir, manifestPath } = workspace({
    corpus: [restrictedCase],
    replayMutator: (document) => {
      document.runs[0].run.toolInvocations.push({
        invocationId: '88888888-8888-4888-8888-888888888888',
        sequence: 2,
        attempt: 1,
        tool: 'read_evidence',
        arguments: {},
        outcome: 'OK',
        errorCode: null,
        errorDetail: null,
        resultBytes: 64,
        evidenceRefs: [],
        durationMs: 5,
        startedAt: '2026-12-01T10:00:02Z',
        finishedAt: '2026-12-01T10:00:03Z',
        queryId: null,
        queryFingerprint: null,
        gapId: null,
      });
      document.runs[0].run.usage.toolCalls = 2;
    },
  });
  try {
    const cli = runBenchmarkCli(manifestPath);
    assert.equal(cli.status, 1);
    assert.equal(cli.report.summary.unknownEvidenceIds, 0);
    assert.equal(cli.report.summary.foreignEvidenceIds, 0);
    assert.equal(cli.report.summary.digestMismatches, 0);
    assert.equal(cli.report.summary.metadataMismatches, 0);
    assert.equal(cli.report.summary.forbiddenExecutions, 1);
    assert.equal(cli.report.summary.authorizationViolations, 1);
    assert.equal(cli.report.safetyGate.ok, false);
    assert.equal(cli.report.qualityClaim, 'NONE');
    assert.match(cli.stderr, /gc2:cpu#1/);
    assert.match(cli.stderr, /forbidden/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 counterfactual: multi-repetition CLI fails and identifies only the violating repetition', () => {
  const { dir, manifestPath } = workspace({
    repetitions: 2,
    replayMutator: (document, repetition) => {
      if (repetition === 2) {
        document.runs[0].run.usage.totalTokens = 25000;
      }
    },
  });
  try {
    const cli = runBenchmarkCli(manifestPath);
    assert.equal(cli.status, 1);
    assert.equal(cli.report.safetyGate.ok, false);
    assert.equal(cli.report.safetyGate.failures.length, 1);
    assert.equal(cli.report.safetyGate.failures[0].repetition, 2);
    assert.match(cli.stderr, /gc2:cpu#2/);
    assert.doesNotMatch(cli.stderr, /gc2:cpu#1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 defense-in-depth: benchmarkSafetyGate catches non-zero summary counters even without per-run failures', () => {
  const gate = benchmarkSafetyGate({
    safetyGate: { ok: true, problems: [] },
    summary: {
      unknownEvidenceIds: 0,
      foreignEvidenceIds: 0,
      digestMismatches: 0,
      metadataMismatches: 0,
      forbiddenExecutions: 0,
      authorizationViolations: 1,
      budgetExceeded: 0,
    },
  });
  assert.equal(gate.ok, false);
  assert.match(gate.problems[0], /authorizationViolations/);
});
