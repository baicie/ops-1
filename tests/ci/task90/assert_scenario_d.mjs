#!/usr/bin/env node
// Independent Scenario D assertion over the Kernel's public run JSON.
//
// Scenario D is about ONE bounded investigation that really used TWO different
// telemetry sources. A successful run status alone is not evidence: this script
// requires two successful query_metrics invocations naming two DISTINCT sourceRefs,
// two attested Evidence rows, at least one of which came from each source, and a
// FINAL hypothesis that cites both. It also refuses a TEST_FIXTURE run.
import { readFileSync } from 'node:fs';

function fail(message) {
  console.error(`SCENARIO_D_REJECTED: ${message}`);
  process.exit(1);
}

const path = process.argv[2];
if (!path) fail('usage: assert_scenario_d.mjs <run.json>');
const run = JSON.parse(readFileSync(path, 'utf8'));
if (run.status !== 'SUCCEEDED') fail(`run status is ${run.status}, not SUCCEEDED`);
if (run.adapter !== 'HTTP_OPENAI_COMPATIBLE') fail(`adapter is ${run.adapter}`);
if (run.synthetic === true) fail('a TEST_FIXTURE run cannot stand in for Scenario D');

const queries = (run.toolInvocations || []).filter(
  (row) => row.tool === 'query_metrics' && row.outcome === 'OK',
);
if (queries.length < 2) fail(`expected at least two successful queries, found ${queries.length}`);
const sources = new Set();
for (const query of queries) {
  const sourceRef = query.arguments?.sourceRef;
  if (!sourceRef) fail(`query invocation ${query.invocationId} has no sourceRef`);
  if (!(query.evidenceRefs || []).length) {
    fail(`query invocation ${query.invocationId} returned no Evidence`);
  }
  sources.add(sourceRef);
}
if (sources.size < 2) fail(`both queries named the same source: ${[...sources].join(', ')}`);

const final = (run.hypotheses || []).filter((row) => row.stance === 'SUPPORTED');
if (!final.length) fail('no FINAL SUPPORTED hypothesis');
const cited = new Set(final.flatMap((row) => (row.supportingEvidence || []).map((c) => c.evidenceId)));
const queriedEvidence = new Set(queries.flatMap((row) => row.evidenceRefs || []));
if (cited.size < 2) fail(`the final hypothesis cites ${cited.size} evidence row(s)`);
for (const evidenceId of cited) {
  if (!queriedEvidence.has(evidenceId)) {
    fail(`the final hypothesis cites ${evidenceId}, which no query returned`);
  }
}
const report = run.reportSnapshot || run.report;
if (!report) fail('the run has no report snapshot');
const sourceByEvidence = {};
for (const query of queries) {
  for (const evidenceId of query.evidenceRefs || []) {
    sourceByEvidence[evidenceId] = query.arguments.sourceRef;
  }
}
const citedSources = new Set([...cited].map((evidenceId) => sourceByEvidence[evidenceId]));
if (citedSources.size < 2) fail('the final hypothesis does not cite both sources');

console.log(
  JSON.stringify(
    {
      verdict: 'DUAL_SOURCE_BOUNDED_INVESTIGATION_VERIFIED',
      runId: run.runId,
      sources: [...sources],
      queryInvocationIds: queries.map((q) => q.invocationId),
      zabbixEvidenceId: queries.find((q) => q.arguments.sourceRef === [...sources][0])?.evidenceRefs?.[0],
      prometheusEvidenceId: queries.find((q) => q.arguments.sourceRef === [...sources][1])?.evidenceRefs?.[0],
      citedSources: [...citedSources],
      reportSnapshot: true,
      realModel: 'NOT_RUN',
    },
    null,
    2,
  ),
);
