#!/usr/bin/env node
// Independent TASK-82 assertion over one real-model investigation response.
//
// This accepts a run only when the record itself shows a real HTTP model provider
// answered, at least one metric query completed through the Kernel and wrote
// attested Evidence, and the final hypotheses cite that Evidence. "A model was
// called" is not enough: a model that never looked at telemetry is exactly the
// B/C failure TASK-90 is meant to catch.
//
// It also refuses a deterministic/fixture adapter and a run that only claims a
// query in prose. Every id it prints came from the response it checked.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

function fail(message) {
  console.error(`TASK82_REAL_MODEL_REJECTED: ${message}`);
  process.exit(1);
}

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const [a, b] = match.slice(1, 3).map(Number);
  return a === 127 || a === 10 || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254)
    || (a === 0);
}

const path = process.argv[2];
if (!path) fail('usage: assert_real_model_run.mjs <run.json>');

let run;
try {
  run = JSON.parse(readFileSync(path, 'utf8'));
} catch (error) {
  fail(`cannot read ${path}: ${error.message}`);
}

if (run.adapter !== 'HTTP_OPENAI_COMPATIBLE') {
  fail(`adapter is ${JSON.stringify(run.adapter)}, not HTTP_OPENAI_COMPATIBLE`);
}
if (run.synthetic === true) fail('a synthetic run cannot stand in for a real model');
if (run.hypothesisKind !== 'AI_HYPOTHESIS') fail(`hypothesisKind is ${JSON.stringify(run.hypothesisKind)}`);
if (run.isHumanVerdict !== false) fail('a real-model run claimed to be a human verdict');
if (typeof run.adapterProviderId !== 'string' || run.adapterProviderId.length === 0) {
  fail('the run does not name the provider that answered');
}
if (typeof run.adapterModelId !== 'string' || !run.adapterModelId.trim()) {
  fail('the run does not name the configured model alias');
}
if (run.actualModelId === null || run.actualModelId === undefined) {
  fail(
    'the provider did not report the model id it actually answered with (response.model); a request alias is not evidence of what ran',
  );
}
if (typeof run.actualModelId !== 'string' || !run.actualModelId.trim()) {
  fail(`actualModelId is ${JSON.stringify(run.actualModelId)}, not a non-empty string`);
}
const endpoint = process.argv[3] || process.env.TASK82_PROVIDER_BASE_URL || '';
const contentDir = process.argv[4] || process.env.TASK82_QUERY_EVIDENCE_CONTENT_DIR || '';
let endpointUrl;
try {
  endpointUrl = new URL(endpoint);
} catch {
  fail('an explicit provider endpoint is required: pass --endpoint or set TASK82_PROVIDER_BASE_URL');
}
if (endpointUrl.protocol !== 'https:') {
  fail(`provider endpoint must use https, got ${endpointUrl.protocol}`);
}
if (isPrivateHost(endpointUrl.hostname)) {
  fail('provider endpoint points at loopback/private space; a local stub cannot prove a real model');
}

const usage = run.usage || {};
if (!Number.isInteger(usage.promptTokens) || !Number.isInteger(usage.completionTokens)) {
  fail('usage counters are not integers');
}
if (usage.tokenAccounting !== 'REPORTED') {
  fail(
    `usage accounting is ${JSON.stringify(usage.tokenAccounting)}; a real-model acceptance needs reported usage, not UNKNOWN`,
  );
}
if (usage.promptTokens <= 0 || usage.completionTokens <= 0) {
  fail(`usage is ${JSON.stringify({ prompt: usage.promptTokens, completion: usage.completionTokens })}`);
}

if (!['SUCCEEDED', 'PARTIAL'].includes(run.status)) {
  fail(
    `run status is ${JSON.stringify(run.status)} stopReason=${JSON.stringify(run.stopReason)} detail=${JSON.stringify(run.detail)}`,
  );
}
if (run.stale === true) fail('the run is stale');

const budget = run.budget || {};
if (!Number.isInteger(budget.maxQueries) || budget.maxQueries < 1) {
  fail(`budget.maxQueries is ${JSON.stringify(budget.maxQueries)}; the query ceiling must be recorded`);
}
if (!Number.isInteger(usage.queries) || usage.queries < 0 || usage.queries > budget.maxQueries) {
  fail(
    `usage.queries=${JSON.stringify(usage.queries)} exceeds budget.maxQueries=${JSON.stringify(budget.maxQueries)}`,
  );
}
if (run.status === 'PARTIAL' && !String(run.detail || '').trim()) {
  fail('a PARTIAL real-model run must state why it is partial');
}

const hypotheses = [...(run.hypotheses || [])].sort((a, b) => a.ordinal - b.ordinal);
if (hypotheses.length === 0) fail('the run recorded no hypothesis');
for (const hypothesis of hypotheses) {
  if (hypothesis.isHumanVerdict === true) fail(`hypothesis ${hypothesis.hypothesisId} claims to be a verdict`);
  if (!['SUPPORTED', 'CONTRADICTED', 'UNCERTAIN', 'CONFLICTED'].includes(hypothesis.stance)) {
    fail(`hypothesis ${hypothesis.hypothesisId} has invalid stance ${JSON.stringify(hypothesis.stance)}`);
  }
}

const invocations = run.toolInvocations || [];
if (invocations.length === 0) fail('the run made no tool invocation');
const queryInvocations = invocations.filter((row) => row.tool === 'query_metrics');
if (queryInvocations.length === 0) fail('the real model did not call query_metrics');
const okQueries = queryInvocations.filter((row) => row.outcome === 'OK');
if (okQueries.length === 0) {
  fail(
    `query_metrics never succeeded: ${JSON.stringify(
      queryInvocations.map((row) => ({
        outcome: row.outcome,
        errorCode: row.errorCode,
        errorDetail: row.errorDetail,
        authorizationPredicate: row.authorizationPredicate,
      })),
    )}`,
  );
}
for (const row of okQueries) {
  if (!/^sha256:[0-9a-f]{64}$/.test(row.queryFingerprint || '')) {
    fail(`successful query ${row.invocationId} has no valid fingerprint`);
  }
  if (!Array.isArray(row.evidenceRefs) || row.evidenceRefs.length === 0) {
    fail(`successful query ${row.invocationId} wrote no Evidence`);
  }
}

const queryEvidenceIds = [
  ...new Set(okQueries.flatMap((row) => row.evidenceRefs || []).map(String)),
];
if (queryEvidenceIds.length === 0) fail('no query Evidence id is recorded');

// "OK" means the Kernel accepted the invocation. It does not prove the source
// returned the observation the model is about to cite. Read the exact bytes the
// Kernel stored for every query Evidence row and require at least one VERIFIED
// observation set with a numeric point. An EMPTY/NO_DATA/UNKNOWN collection may
// still be honestly cited as missing data, but it cannot support a FACTUAL
// conclusion.
if (!contentDir) fail('a query Evidence content directory is required to prove the observation');
const observations = [];
for (const id of queryEvidenceIds) {
  const path = join(contentDir, `${id}.json`);
  if (!existsSync(path)) fail(`query Evidence ${id} has no stored content at ${path}`);
  let collection;
  try {
    collection = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`query Evidence ${id} is not JSON: ${error.message}`);
  }
  const outcome = String(collection.outcome || '').toUpperCase();
  const points = (collection.series || []).flatMap((series) => series.points || []);
  const numeric = points.filter((point) => Number.isFinite(point.value));
  observations.push({ id, outcome, numericPoints: numeric.length });
  if ((outcome === 'VERIFIED' || outcome === 'OK') && numeric.length === 0) {
    fail(`query Evidence ${id} claims ${outcome} but has no numeric observation`);
  }
}
// The stored connector envelope uses OK for a successful, attested collection;
// the Kernel's model projection renames that to VERIFIED. Both are the same
// verified observation, provided the row has real numeric points.
const verifiedObservations = observations.filter(
  (row) => (row.outcome === 'VERIFIED' || row.outcome === 'OK') && row.numericPoints > 0,
);
if (verifiedObservations.length === 0) {
  fail(
    `no query Evidence carries a VERIFIED/OK numeric observation; saw ${JSON.stringify(observations)}`,
  );
}

const final = hypotheses[hypotheses.length - 1];
const citations = [...(final.supportingEvidence || []), ...(final.contradictingEvidence || [])];
const cited = new Set(citations.map((row) => String(row.evidenceId)));
const citedQueryEvidence = queryEvidenceIds.filter((id) => cited.has(id));
if (citedQueryEvidence.length === 0) {
  fail(
    `the final hypothesis does not cite any query Evidence; cited=${JSON.stringify(
      [...cited],
    )} queryEvidence=${JSON.stringify(queryEvidenceIds)}`,
  );
}
const supportingQueryEvidence = new Set(
  (final.supportingEvidence || []).map((row) => String(row.evidenceId)),
);
if (!verifiedObservations.some((row) => supportingQueryEvidence.has(row.id))) {
  fail(
    'the final hypothesis cites no VERIFIED numeric query Evidence as support; an unresolved or missing observation cannot be a supported conclusion',
  );
}
for (const row of citations) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(row.evidenceId))) {
    fail(`final hypothesis cites a malformed evidence id ${JSON.stringify(row.evidenceId)}`);
  }
  if (row.verifiedTrust !== 'SOURCE_ATTESTED' || row.contentStatus !== 'STORED') {
    fail(
      `final hypothesis cites ${row.evidenceId} with trust=${JSON.stringify(row.verifiedTrust)} status=${JSON.stringify(row.contentStatus)}; only STORED SOURCE_ATTESTED evidence proves a query`,
    );
  }
  // Initial collection Evidence is not produced by query_metrics, so it has
  // no query invocation of its own. It is still a valid support citation when
  // it is SOURCE_ATTESTED/STORED. The requirement is that at least one cited
  // row is owned by a successful query, which was checked above.
  if (queryEvidenceIds.includes(String(row.evidenceId))) {
    const linked = okQueries.some(
      (query) =>
        (query.evidenceRefs || []).map(String).includes(String(row.evidenceId)) &&
        query.invocationId === row.invocationId,
    );
    if (!linked) {
      fail(
        `final hypothesis cites query Evidence ${row.evidenceId} but no successful query invocation owns it with the citation's invocationId`,
      );
    }
  }
}
if (final.supportingEvidence.length === 0) fail('the final answer cites nothing as support');

if (run.reportSnapshot == null) fail('the run has no report snapshot');

console.log(
  JSON.stringify(
    {
      verdict: run.status === 'SUCCEEDED'
        ? 'TASK82_REAL_MODEL_VERIFIED'
        : 'TASK82_REAL_MODEL_PARTIAL',
      runId: run.runId,
      incidentId: run.incidentId,
      providerId: run.adapterProviderId,
      requestedModelAlias: run.adapterModelId,
      actualModelId: run.actualModelId,
      status: run.status,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      tokenAccounting: usage.tokenAccounting,
      queryInvocationIds: okQueries.map((row) => row.invocationId),
      queryEvidenceIds,
      citedQueryEvidence,
      finalHypothesisId: final.hypothesisId,
      hypothesisCount: hypotheses.length,
      toolInvocationCount: invocations.length,
    },
    null,
    2,
  ),
);
