import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ASSERT = new URL('./assert_scenario_c.mjs', import.meta.url).pathname;

const INCIDENT_ID = '11111111-1111-4111-8111-111111111111';
const EVIDENCE_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const HYPOTHESIS_ID = '44444444-4444-4444-8444-444444444444';
const DECIDED_BY = '55555555-5555-4555-8555-555555555555';
const FINGERPRINT = 'sha256:' + 'a'.repeat(64);

function invoke(run, incident, ingest) {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-c-'));
  const runPath = join(dir, 'run.json');
  const incidentPath = join(dir, 'incident.json');
  const ingestPath = join(dir, 'ingest.json');
  writeFileSync(runPath, JSON.stringify(run));
  writeFileSync(incidentPath, JSON.stringify(incident));
  writeFileSync(ingestPath, JSON.stringify(ingest));
  return spawnSync(
    process.execPath,
    [ASSERT, '--run', runPath, '--incident', incidentPath, '--ingest', ingestPath],
    { encoding: 'utf8' },
  );
}

function fixture() {
  return {
    ingest: {
      verdict: 'AUTOMATIC_INGEST_VERIFIED',
      eventWriter: 'kernel-event-poller',
      manualEventCall: false,
      nativeEventId: '18',
      incidentId: INCIDENT_ID,
      initialEvidenceId: EVIDENCE_ID,
    },
    incident: {
      id: INCIDENT_ID,
      origin: 'AUTOMATION',
      nativeId: '18',
      evidenceRefs: [EVIDENCE_ID],
      humanVerdict: {
        verdict: 'CONFIRMED',
        rationale: 'the operator reviewed the automatic trigger and its attested evidence',
        decidedBy: DECIDED_BY,
        snapshotKind: 'RECORDED',
      },
    },
    run: {
      runId: RUN_ID,
      incidentId: INCIDENT_ID,
      adapter: 'HTTP_OPENAI_COMPATIBLE',
      synthetic: false,
      hypothesisKind: 'AI_HYPOTHESIS',
      isHumanVerdict: false,
      actualModelId: 'deepseek/deepseek-v4.1-flash',
      status: 'PARTIAL',
      usage: {
        tokenAccounting: 'REPORTED',
        promptTokens: 100,
        completionTokens: 50,
        queries: 1,
      },
      toolInvocations: [
        { invocationId: '66666666-6666-4666-8666-666666666666', tool: 'query_metrics', outcome: 'OK', queryFingerprint: FINGERPRINT },
      ],
      hypotheses: [
        {
          hypothesisId: HYPOTHESIS_ID,
          ordinal: 1,
          stance: 'UNCERTAIN',
          isHumanVerdict: false,
        },
      ],
    },
  };
}

test('the automatic chain plus a real model and a human verdict is accepted', () => {
  const { run, incident, ingest } = fixture();
  const result = invoke(run, incident, ingest);
  assert.equal(result.status, 0, result.stderr);
  const verdict = JSON.parse(result.stdout);
  assert.equal(verdict.verdict, 'SCENARIO_C_GOLDEN_PATH_VERIFIED');
  assert.equal(verdict.eventWriter, 'kernel-event-poller');
});

test('an incident the harness created through the Event API is rejected', () => {
  const { run, incident, ingest } = fixture();
  incident.origin = 'USER';
  const result = invoke(run, incident, ingest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not AUTOMATION/);
});

test('an ingest summary that used the Event API is rejected', () => {
  const { run, incident, ingest } = fixture();
  ingest.manualEventCall = true;
  const result = invoke(run, incident, ingest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Event was written by the poller/);
});

test('a real-model run on a different incident is rejected', () => {
  const { run, incident, ingest } = fixture();
  run.incidentId = '77777777-7777-4777-8777-777777777777';
  const result = invoke(run, incident, ingest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /real-model run's incident/);
});

test('an automatic Evidence row missing from the incident is rejected', () => {
  const { run, incident, ingest } = fixture();
  incident.evidenceRefs = [];
  const result = invoke(run, incident, ingest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not on incident/);
});

test('a deterministic provider is not Scenario C', () => {
  const { run, incident, ingest } = fixture();
  run.adapter = 'TEST_FIXTURE';
  const result = invoke(run, incident, ingest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HTTP_OPENAI_COMPATIBLE/);
});

test('a model that queried nothing cannot be Scenario C', () => {
  const { run, incident, ingest } = fixture();
  run.usage.queries = 0;
  run.toolInvocations = [];
  const result = invoke(run, incident, ingest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no attested dynamic query/);
});

test('an unwritten human verdict cannot be replaced by the model', () => {
  const { run, incident, ingest } = fixture();
  delete incident.humanVerdict;
  const result = invoke(run, incident, ingest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no human verdict/);
});
