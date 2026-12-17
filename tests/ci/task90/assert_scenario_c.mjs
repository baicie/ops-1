#!/usr/bin/env node
// Independent Scenario C assertion.
//
// Scenario C is the chain "real Zabbix trigger -> automatic ingest by the Kernel
// poller -> Incident + initial attested Evidence -> real model investigation ->
// human verdict". It is not satisfied by a real-model run on an Incident that the
// harness created with the Event API, nor by an automatic-ingest check and a
// real-model check that ran on two different incidents.
//
// Inputs (all recorded, never inferred):
//   --run        public InvestigationRun JSON from the real model
//   --incident   public Incident JSON for the same incident
//   --ingest     task83-auto-ingest-summary.json from the same run

import { readFileSync } from 'node:fs';

function fail(message) {
  console.error(`SCENARIO_C_REJECTED: ${message}`);
  process.exit(1);
}

function readJsonFlag(name) {
  const index = process.argv.indexOf(name);
  if (index === -1 || !process.argv[index + 1]) fail(`usage: assert_scenario_c.mjs --run <run.json> --incident <incident.json> --ingest <ingest.json>`);
  return JSON.parse(readFileSync(process.argv[index + 1], 'utf8'));
}

const run = readJsonFlag('--run');
const incident = readJsonFlag('--incident');
const ingest = readJsonFlag('--ingest');

if (ingest.verdict !== 'AUTOMATIC_INGEST_VERIFIED') {
  fail(`ingest verdict is ${JSON.stringify(ingest.verdict)}, not AUTOMATIC_INGEST_VERIFIED`);
}
if (ingest.manualEventCall !== false) {
  fail('the ingest summary does not prove the Event was written by the poller');
}
if (ingest.eventWriter !== 'kernel-event-poller') {
  fail(`ingest eventWriter is ${JSON.stringify(ingest.eventWriter)}, not kernel-event-poller`);
}
if (incident.id !== ingest.incidentId) {
  fail(`the investigation incident ${incident.id} is not the automatically ingested incident ${ingest.incidentId}`);
}
if (run.incidentId !== incident.id) {
  fail(`the real-model run's incident ${run.incidentId} is not ${incident.id}`);
}
if (incident.origin !== 'AUTOMATION') {
  fail(`incident origin is ${JSON.stringify(incident.origin)}, not AUTOMATION`);
}
if (!incident.nativeId || String(incident.nativeId) !== String(ingest.nativeEventId)) {
  fail(`incident nativeId ${JSON.stringify(incident.nativeId)} is not the ingested event ${JSON.stringify(ingest.nativeEventId)}`);
}
if (!Array.isArray(incident.evidenceRefs) || !incident.evidenceRefs.includes(ingest.initialEvidenceId)) {
  fail(
    `the automatically ingested Evidence ${ingest.initialEvidenceId} is not on incident ${incident.id}; refs=${JSON.stringify(incident.evidenceRefs)}`,
  );
}

if (run.adapter !== 'HTTP_OPENAI_COMPATIBLE') {
  fail(`adapter is ${JSON.stringify(run.adapter)}, not HTTP_OPENAI_COMPATIBLE`);
}
if (run.synthetic === true) fail('a synthetic run cannot stand in for a real model');
if (run.hypothesisKind !== 'AI_HYPOTHESIS') fail(`hypothesisKind is ${JSON.stringify(run.hypothesisKind)}`);
if (run.isHumanVerdict !== false) fail('the investigation run claimed to be a human verdict');
if (!run.actualModelId) fail('the provider did not report the model it actually answered with');
if (!['SUCCEEDED', 'PARTIAL'].includes(run.status)) fail(`run status is ${run.status}`);

const usage = run.usage || {};
if (usage.tokenAccounting !== 'REPORTED' || !(usage.promptTokens > 0) || !(usage.completionTokens > 0)) {
  fail(`usage is not provider-reported: ${JSON.stringify(usage)}`);
}
if (!Number.isInteger(usage.queries) || !(usage.queries > 0)) {
  fail(`the model made no attested dynamic query: ${JSON.stringify(usage.queries)}`);
}

const okQueries = (run.toolInvocations || []).filter((row) => row.tool === 'query_metrics' && row.outcome === 'OK');
if (okQueries.length === 0) fail('no query_metrics invocation succeeded');
if (!okQueries.every((row) => /^sha256:[0-9a-f]{64}$/.test(row.queryFingerprint || ''))) {
  fail('a successful query has no valid fingerprint');
}

const hypotheses = [...(run.hypotheses || [])];
if (hypotheses.length === 0) fail('the real model recorded no hypothesis');
const final = hypotheses.sort((a, b) => a.ordinal - b.ordinal).at(-1);
if (final.status && final.status !== run.status) fail('the final hypothesis status disagrees with the run');

const verdict = incident.humanVerdict;
if (!verdict) fail('the incident has no human verdict; an AI hypothesis is not a product acceptance');
if (verdict.verdict !== 'CONFIRMED') fail(`human verdict is ${JSON.stringify(verdict.verdict)}, not CONFIRMED`);
if (!verdict.decidedBy) fail('the human verdict does not name the person who decided');
if (verdict.rationale == null || String(verdict.rationale).trim().length === 0) {
  fail('the human verdict has no rationale');
}
if (verdict.snapshotKind !== 'RECORDED') {
  fail(`human verdict snapshot is ${JSON.stringify(verdict.snapshotKind)}; a verdict that does not name the evidence it considered is not acceptance`);
}

console.log(
  JSON.stringify(
    {
      verdict: 'SCENARIO_C_GOLDEN_PATH_VERIFIED',
      incidentId: incident.id,
      nativeEventId: ingest.nativeEventId,
      initialEvidenceId: ingest.initialEvidenceId,
      eventWriter: ingest.eventWriter,
      investigationRunId: run.runId,
      actualModelId: run.actualModelId,
      status: run.status,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      successfulQueries: okQueries.length,
      finalHypothesisId: final.hypothesisId,
      humanVerdict: verdict.verdict,
      humanVerdictBy: verdict.decidedBy,
    },
    null,
    2,
  ),
);
