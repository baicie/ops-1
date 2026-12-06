import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = 'tests/ci/task82/assert_real_model_run.mjs';
const endpoint = 'https://gw.example-provider.test/v1';
const evidenceId = '11111111-1111-4111-8111-111111111111';
const hypothesisId = '22222222-2222-4222-8222-222222222222';
const invocationId = '33333333-3333-4333-8333-333333333333';

function run(overrides = {}) {
  return {
    runId: '44444444-4444-4444-8444-444444444444',
    incidentId: '55555555-5555-4555-8555-555555555555',
    status: 'SUCCEEDED',
    stopReason: 'FINAL_ANSWER',
    stale: false,
    adapter: 'HTTP_OPENAI_COMPATIBLE',
    adapterProviderId: 'http-openai-compatible-v1',
    adapterModelId: 'deepseek/deepseek-v4.1-flash',
    actualModelId: 'deepseek/deepseek-v4.1-flash',
    synthetic: false,
    hypothesisKind: 'AI_HYPOTHESIS',
    isHumanVerdict: false,
    usage: {
      promptTokens: 1200,
      completionTokens: 640,
      queries: 1,
      tokenAccounting: 'REPORTED',
    },
    budget: { maxQueries: 10 },
    hypotheses: [
      {
        hypothesisId,
        ordinal: 1,
        stance: 'SUPPORTED',
        isHumanVerdict: false,
        supportingEvidence: [
          {
            evidenceId,
            invocationId,
            verifiedTrust: 'SOURCE_ATTESTED',
            contentStatus: 'STORED',
          },
        ],
        contradictingEvidence: [],
      },
    ],
    toolInvocations: [
      {
        invocationId,
        tool: 'query_metrics',
        outcome: 'OK',
        queryFingerprint: `sha256:${'a'.repeat(64)}`,
        evidenceRefs: [evidenceId],
      },
    ],
    reportSnapshot: { digest: `sha256:${'b'.repeat(64)}` },
    ...overrides,
  };
}

function execute(payload, evidence = { outcome: 'VERIFIED', collected: true }) {
  const dir = mkdtempSync(join(tmpdir(), 'task82-'));
  const path = join(dir, 'run.json');
  writeFileSync(path, JSON.stringify(payload));
  const contentDir = join(dir, 'query-content');
  mkdirSync(contentDir);
  if (evidence.collected) {
    writeFileSync(
      join(contentDir, `${evidenceId}.json`),
      JSON.stringify({
        outcome: evidence.outcome,
        series: [
          {
            metricRef: '50741',
            entityRef: { entityType: 'HOST', nativeId: '10684' },
            points: evidence.outcome === 'VERIFIED'
              ? [{ observedAt: '2026-12-06T00:00:00Z', value: 97 }]
              : [],
          },
        ],
      }),
    );
  }
  return spawnSync(process.execPath, [script, path, endpoint, contentDir], { encoding: 'utf8' });
}

test('a complete real-model run is accepted', () => {
  const result = execute(run());
  assert.equal(result.status, 0, result.stderr);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.verdict, 'TASK82_REAL_MODEL_VERIFIED');
  const partial = execute(run({ status: 'PARTIAL', detail: 'an unresolved gap remains' }));
  assert.equal(partial.status, 0, partial.stderr);
  assert.equal(JSON.parse(partial.stdout).verdict, 'TASK82_REAL_MODEL_PARTIAL');
  const unexplained = execute(run({ status: 'PARTIAL', detail: null }));
  assert.notEqual(unexplained.status, 0);
  assert.match(unexplained.stderr, /must state why it is partial/);
  assert.deepEqual(verdict.queryEvidenceIds, [evidenceId]);
  assert.equal(verdict.actualModelId, 'deepseek/deepseek-v4.1-flash');
});

test('a fixture adapter cannot stand in for a real model', () => {
  const result = execute(run({ adapter: 'TEST_FIXTURE', synthetic: true }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HTTP_OPENAI_COMPATIBLE|synthetic/);
});

test('a model that never queried telemetry is rejected', () => {
  const result = execute(
    run({
      toolInvocations: [
        {
          invocationId,
          tool: 'list_evidence',
          outcome: 'OK',
          evidenceRefs: [],
        },
      ],
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not call query_metrics/);
});

test('a failed query is not accepted as telemetry access', () => {
  const result = execute(
    run({
      toolInvocations: [
        {
          invocationId,
          tool: 'query_metrics',
          outcome: 'REFUSED',
          errorCode: 'QUERY_ENTITY_NOT_AUTHORIZED',
          evidenceRefs: [],
        },
      ],
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /never succeeded/);
});

test('the final hypothesis must cite the query Evidence', () => {
  const result = execute(
    run({
      hypotheses: [
        {
          hypothesisId,
          ordinal: 1,
          stance: 'SUPPORTED',
          isHumanVerdict: false,
          supportingEvidence: [{ evidenceId: '99999999-9999-4999-8999-999999999999' }],
          contradictingEvidence: [],
        },
      ],
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not cite any query Evidence/);
});

test('unknown usage accounting is rejected for the acceptance gate', () => {
  const result = execute(
    run({ usage: { promptTokens: 0, completionTokens: 0, queries: 0, tokenAccounting: 'UNKNOWN' } }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /reported usage|UNKNOWN/);
});

test('a human verdict claim is rejected', () => {
  const result = execute(run({ isHumanVerdict: true }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /human verdict/);
});

test('a provider that omits the concrete model id does not pass the audit gate', () => {
  const result = execute(run({ actualModelId: null }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /actualModelId|response\.model/);
});

test('query accounting cannot exceed the recorded maxQueries ceiling', () => {
  const result = execute(run({ usage: { promptTokens: 1200, completionTokens: 640, queries: 11, tokenAccounting: 'REPORTED' } }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /maxQueries/);
});

test('a citation must name the successful query invocation that wrote it', () => {
  const result = execute(
    run({
      hypotheses: [
        {
          hypothesisId,
          ordinal: 1,
          stance: 'SUPPORTED',
          isHumanVerdict: false,
          supportingEvidence: [
            {
              evidenceId,
              invocationId: '99999999-9999-4999-8999-999999999999',
              verifiedTrust: 'SOURCE_ATTESTED',
              contentStatus: 'STORED',
            },
          ],
          contradictingEvidence: [],
        },
      ],
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no successful query invocation owns it/);
});

test('a loopback provider endpoint cannot be called a real model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task82-'));
  const path = join(dir, 'run.json');
  writeFileSync(path, JSON.stringify(run()));
  const contentDir = join(dir, 'query-content');
  mkdirSync(contentDir);
  writeFileSync(join(contentDir, `${evidenceId}.json`), JSON.stringify({ outcome: 'VERIFIED', series: [{ points: [{ value: 1 }] }] }));
  const result = spawnSync(process.execPath, [script, path, 'http://127.0.0.1:18191/v1', contentDir], {
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /loopback\/private|https/);
});

test('a query with no numeric observation cannot support a factual conclusion', () => {
  const result = execute(run(), { outcome: 'VERIFIED', collected: true });
  assert.equal(result.status, 0, result.stderr);
  const empty = execute(run(), { outcome: 'NO_DATA', collected: true });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /VERIFIED\/OK numeric observation/);
});
