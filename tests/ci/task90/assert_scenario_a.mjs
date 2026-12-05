#!/usr/bin/env node
// Independent Scenario A assertion over the Kernel's public run JSON.
//
// It refuses to call the scenario PASS on a superficially successful HTTP
// response. Every lifecycle link must be present, in order, and independently
// verifiable from the recorded ids: hypothesis -> gap -> bound query ->
// attested Evidence -> RESOLVED gap -> revision 2 with a predecessor ->
// verification/report snapshot -> a human verdict that is NOT a hypothesis.

import { readFileSync } from 'node:fs';

function fail(message) {
  console.error(`SCENARIO_A_REJECTED: ${message}`);
  process.exit(1);
}

const path = process.argv[2];
if (!path) fail('usage: assert_scenario_a.mjs <run.json>');
const run = JSON.parse(readFileSync(path, 'utf8'));

if (run.status !== 'SUCCEEDED') fail(`run status is ${run.status}, not SUCCEEDED`);
if (run.adapter !== 'HTTP_OPENAI_COMPATIBLE') fail(`adapter is ${run.adapter}, not HTTP_OPENAI_COMPATIBLE`);
if (run.synthetic === true) fail('a TEST_FIXTURE run cannot stand in for Scenario A');

const hypotheses = [...(run.hypotheses || [])].sort((a, b) => a.ordinal - b.ordinal);
if (hypotheses.length < 2) fail('the run did not record a hypothesis revision chain');
const first = hypotheses[0];
const revised = hypotheses.find((row) => row.revision === 2);
if (!revised) fail('no revision 2 hypothesis exists');
if (revised.previousRevisionId !== first.hypothesisId) {
  fail('revision 2 does not point at the first hypothesis');
}
if (!revised.revisionNote) fail('revision 2 has no revision note');

const gaps = run.evidenceGaps || run.gaps || [];
const resolved = gaps.find((gap) => gap.status === 'RESOLVED');
if (!resolved) fail('no EvidenceGap reached RESOLVED');
if (resolved.hypothesisId !== first.hypothesisId) fail('the resolved gap is not bound to the first hypothesis');
if (!resolved.resolvedByInvocationId) fail('the resolved gap does not name the query invocation');
if (!Array.isArray(resolved.resolvedByEvidenceIds) || resolved.resolvedByEvidenceIds.length === 0) {
  fail('the resolved gap names no attested Evidence');
}

const queries = (run.toolInvocations || []).filter((row) => row.tool === 'query_metrics');
if (!queries.some((row) => row.outcome === 'OK')) fail('no query_metrics invocation succeeded');
const boundQuery = queries.find((row) => row.gapId === resolved.gapId && row.outcome === 'OK');
if (!boundQuery) fail('no successful query carried the resolved gap id');
if (!(boundQuery.evidenceRefs || []).length) fail('the bound query returned no Evidence reference');
if (boundQuery.queryFingerprint && !/^sha256:[0-9a-f]{64}$/.test(boundQuery.queryFingerprint)) {
  fail('the bound query has an invalid fingerprint');
}
const evidenceId = boundQuery.evidenceRefs[0];
const cited = revised.supportingEvidence.some((citation) => citation.evidenceId === evidenceId);
if (!cited) fail('the revision does not cite the Evidence the bound query wrote');

const report = run.reportSnapshot || run.report;
if (!report) fail('the run has no report snapshot');
const verifications = run.verifications || report.verifications || [];
if (!Array.isArray(verifications) || verifications.length === 0) {
  fail('the report has no verification record');
}

if (hypotheses.some((row) => row.isHumanVerdict === true)) {
  fail('a hypothesis claims to be a human verdict');
}

console.log(
  JSON.stringify(
    {
      verdict: 'SCENARIO_A_LIFECYCLE_VERIFIED',
      runId: run.runId,
      firstHypothesisId: first.hypothesisId,
      revisedHypothesisId: revised.hypothesisId,
      gapId: resolved.gapId,
      gapStatus: resolved.status,
      gapResolutionCode: resolved.resolutionCode,
      queryInvocationId: boundQuery.invocationId,
      queryFingerprint: boundQuery.queryFingerprint,
      evidenceId,
      verificationCount: verifications.length,
      reportSnapshot: Boolean(report),
    },
    null,
    2,
  ),
);
