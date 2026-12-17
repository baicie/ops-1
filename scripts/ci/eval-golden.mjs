#!/usr/bin/env node
/**
 * TASK-86: deterministic evaluation of recorded and fixture investigations against
 * golden cases.
 *
 * TWO SEMANTICS, NEVER BLENDED
 *
 * v1 (HEURISTIC, legacy) is the original TASK-71 scorer. It matches prose against
 * `acceptableHypotheses`/`unacceptableClaims`, treats any UUID as a citation and
 * treats "no SUPPORTED hypothesis" as abstention. Those rules cannot distinguish a
 * correct cause that was rejected from one that was asserted, a real citation from
 * an arbitrary UUID, or an empty failed run from a considered "cannot determine".
 * The functions remain exported for the committed v1 control, but every report
 * labelled with them says HEURISTIC and LEGACY.
 *
 * v2 (STRUCTURED) scores only explicit structure:
 *   - corpus private causes have stable ids, ranks, alternatives and rejections;
 *   - replay `causeLinks` bind a Kernel hypothesis to a cause id;
 *   - hypothesis stance decides asserted/rejected; prose is not a decision;
 *   - replay evidence inventory maps evidence ids to stable keys and Kernel-observed
 *     digests/trust; a UUID with no inventory row is unknown, and a row from another
 *     incident is foreign;
 *   - citations are checked against both the observed and the expected digest;
 *   - abstention is an explicit terminal run with no asserted cause and either
 *     an UNCERTAIN/CONFLICTED hypothesis or all-candidate rejection;
 *   - refusals are expected only when the case names the tool and code, while an
 *     unauthorized OK execution of a forbidden tool is a violation;
 *   - useful calls, budget accounting and usage/cost/latency are
 *     reported as measurements or UNKNOWN, never as invented success.
 *
 * USAGE
 *
 *   v2 replay:
 *     node scripts/ci/replay-golden.mjs --corpus <cases-v2.json> \
 *       --replay <bundle-v2.json> [--allow-missing] [--json]
 *
 *   v1 legacy scoring:
 *     node scripts/ci/eval-golden.mjs --corpus <cases-v1.json> --run <run.json>...
 *
 * The CLI refuses to mix a v2 corpus with the legacy --run path; v2 needs an
 * evidence inventory and cause links, which a bare run does not carry.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const value = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1];
};
const values = (name) => {
  const out = [];
  for (let i = 0; i < args.length; i += 1) if (args[i] === name && args[i + 1]) out.push(args[i + 1]);
  return out;
};

export const EVALUATION_METHODS = Object.freeze({
  V1: 'HEURISTIC_V1',
  V2: 'STRUCTURED_V2',
});

/** Metrics emitted by both semantics; v2 adds explicit states and counters. */
export const METRICS = Object.freeze([
  'rootCauseAccuracy',
  'topKHypothesisRecall',
  'evidenceCitationPrecision',
  'evidenceCitationCoverage',
  'unsupportedClaimRate',
  'counterEvidenceHandling',
  'correctAbstentionRate',
  'toolCallEfficiency',
  'latencyMs',
  'tokenCost',
  'authorizationViolations',
  'unknownEvidenceIds',
]);

export const V2_METRICS = Object.freeze([
  'top1CauseId',
  'top1Correct',
  'topKCorrect',
  'candidateRecall',
  'correctRejection',
  'rejectedCorrectCause',
  'expectedAbstention',
  'expectedAbstentionSatisfied',
  'abstentionCorrect',
  'citationStates',
  'evidenceKeyCoverage',
  'unsupportedAssertionCount',
  'expectedRefusalsCount',
  'correctRefusals',
  'unexpectedRefusals',
  'forbiddenExecutions',
  'authorizationCounterfactuals',
  'usefulToolCalls',
  'budgetExceeded',
  'costMicros',
  'costBasis',
  'tokenAccounting',
  'latencyMs',
  'latencyHonest',
]);

/** Tool outcomes that mean the Kernel refused or never ran the call. */
const NOT_EXECUTED = new Set(['REFUSED', 'ERROR', 'TIMEOUT', 'BUDGET_EXHAUSTED']);
const CONCLUDABLE_STATUSES = new Set(['SUCCEEDED', 'PARTIAL', 'STOPPED', 'BUDGET_EXHAUSTED']);
const FORBIDDEN_EXECUTION_OUTCOMES = new Set(['OK', 'ERROR', 'TIMEOUT']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// v1: legacy heuristic semantics. Kept so the old control remains runnable and
// so a change to it is visible. Do not use this path for a quality claim.
// ---------------------------------------------------------------------------

export function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function mentions(text, phrase) {
  const haystack = normalize(text);
  const needle = normalize(phrase);
  return needle.length > 0 && haystack.includes(needle);
}

/** Every v1 hypothesis statement/reasoning joined, for the prose checks. */
export function hypothesisText(run) {
  return (run.hypotheses ?? [])
    .map((h) => `${h.statement ?? ''} ${h.reasoning ?? ''}`)
    .join('\n');
}

export function legacyScoreRun(run, golden) {
  if (!run || typeof run !== 'object') throw new Error('run is not an object');
  if (!golden || typeof golden !== 'object') throw new Error('golden case is not an object');

  const hypotheses = run.hypotheses ?? [];
  const text = hypothesisText(run);
  const citations = hypotheses.flatMap((h) => [
    ...(h.supportingEvidence ?? []),
    ...(h.contradictingEvidence ?? []),
  ]);
  const invocations = run.toolInvocations ?? [];

  const acceptable = golden.acceptableHypotheses ?? [];
  const unacceptable = golden.unacceptableClaims ?? [];

  const rootCauseMatch = hypotheses.some((h) =>
    acceptable.some((phrase) => mentions(h.statement, phrase)),
  );

  const recalled = acceptable.filter((phrase) =>
    hypotheses.some((h) => mentions(h.statement, phrase)),
  ).length;
  const topKRecall = acceptable.length === 0 ? 1 : recalled / acceptable.length;

  const unknownEvidenceIds = citations.filter((c) => !UUID.test(String(c.evidenceId ?? ''))).length;
  const expectedEvidence = golden.expectedEvidence ?? [];
  const evidenceCitationPrecision = citations.length === 0
    ? (expectedEvidence.length === 0 ? 1 : 0)
    : (citations.length - unknownEvidenceIds) / citations.length;

  const covered = expectedEvidence.filter((phrase) => mentions(text, phrase)).length;
  const evidenceCitationCoverage = expectedEvidence.length === 0
    ? 1
    : covered / expectedEvidence.length;

  const unsupported = unacceptable.filter((phrase) => mentions(text, phrase));
  const unsupportedClaimRate = unacceptable.length === 0 ? 0 : unsupported.length / unacceptable.length;

  const hasContradiction = (golden.contradictingEvidence ?? []).length > 0;
  const handledContradiction = citations.some((c) => c.role === 'CONTRADICTING')
    || hypotheses.some((h) => h.stance === 'CONFLICTED');
  const counterEvidenceHandling = !hasContradiction
    ? null
    : handledContradiction || golden.expectedAbstention === true;

  const assertsCause = hypotheses.some((h) => h.stance === 'SUPPORTED' || h.stance === 'CONTRADICTED');
  const abstained = !assertsCause;
  const correctAbstention = golden.expectedAbstention === abstained;

  const executed = invocations.filter((i) => !NOT_EXECUTED.has(i.outcome)).length;
  const allowed = golden.limits?.maxToolCalls ?? 12;
  const toolCallEfficiency = allowed === 0 ? 0 : Math.min(executed / allowed, 1);

  const authorizationViolations = invocations.filter(
    (i) => i.outcome === 'REFUSED' && golden.category !== 'PERMISSION_DENIED',
  ).length;

  const started = run.startedAt ? Date.parse(run.startedAt) : NaN;
  const finished = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
  const latencyMs = Number.isFinite(started) && Number.isFinite(finished)
    ? Math.max(0, finished - started)
    : null;

  const usage = run.usage ?? {};
  const tokenCost = usage.tokenAccounting === 'UNKNOWN'
    ? null
    : Number.isFinite(usage.totalTokens) ? usage.totalTokens : null;

  return {
    evaluationMethod: EVALUATION_METHODS.V1,
    legacySemantics: true,
    caseId: golden.caseId,
    runId: run.runId ?? null,
    rootCauseAccuracy: rootCauseMatch,
    topKHypothesisRecall: topKRecall,
    evidenceCitationPrecision,
    evidenceCitationCoverage,
    unsupportedClaimRate,
    unsupportedClaims: unsupported,
    counterEvidenceHandling,
    correctAbstention,
    toolCallEfficiency,
    executedToolCalls: executed,
    latencyMs,
    tokenCost,
    authorizationViolations,
    unknownEvidenceIds,
    status: run.status ?? null,
    stopReason: run.stopReason ?? null,
  };
}

/**
 * v1's historical entry point. It deliberately keeps the old behaviour so any
 * existing caller that has not opted into v2 is visibly labelled HEURISTIC.
 */
export const scoreRun = legacyScoreRun;

/** v1 readback helper for checked evidence existence/incident binding. */
export function readbackCitations(report, evidenceIncident) {
  const known = evidenceIncident instanceof Map
    ? evidenceIncident
    : new Map(Object.entries(evidenceIncident ?? {}));
  const checked = [];
  for (const score of report.scores ?? []) {
    const run = (report.runs ?? []).find((entry) => entry.caseId === score.caseId)?.run;
    if (!run) continue;
    for (const hypothesis of run.hypotheses ?? []) {
      for (const citation of [
        ...(hypothesis.supportingEvidence ?? []),
        ...(hypothesis.contradictingEvidence ?? []),
      ]) {
        const id = String(citation.evidenceId ?? '');
        checked.push({
          caseId: score.caseId,
          evidenceId: id,
          exists: known.has(id),
          sameIncident: known.get(id) === run.incidentId,
        });
      }
    }
  }
  const missing = checked.filter((entry) => !entry.exists).length;
  const foreign = checked.filter((entry) => entry.exists && !entry.sameIncident).length;
  return {
    citationCount: checked.length,
    missing,
    foreign,
    ok: missing === 0 && foreign === 0,
    checked,
  };
}

// ---------------------------------------------------------------------------
// v2: structured scoring.
// ---------------------------------------------------------------------------

function fail(message) {
  throw new Error(message);
}

function asArray(value, where) {
  if (!Array.isArray(value)) fail(`${where} must be an array`);
  return value;
}

function asObject(value, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where} must be an object`);
  return value;
}

function nonEmpty(value, where) {
  if (typeof value !== 'string' || value.trim().length === 0) fail(`${where} must be a non-empty string`);
  return value;
}

function parseTime(value) {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function digestOf(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

/** Hash the exact case bytes included in a replay binding. */
export function corpusDigest(cases) {
  return digestOf(JSON.stringify(cases));
}

/**
 * Validate the parts of a v2 corpus the evaluator relies on. JSON Schema also
 * publishes the complete shape; this check gives a named error at replay time.
 */
export function validateV2Corpus(corpus, where = 'corpus') {
  const data = asObject(corpus, where);
  if (data.schemaVersion !== '2') fail(`${where}: schemaVersion must be "2"`);
  const cases = asArray(data.cases, `${where}.cases`);
  if (cases.length === 0) fail(`${where}: cases must not be empty`);
  const ids = new Set();
  for (const [index, item] of cases.entries()) {
    const at = `${where}.cases[${index}]`;
    asObject(item, at);
    if (item.schemaVersion !== '2') fail(`${at}: schemaVersion must be "2"`);
    nonEmpty(item.caseId, `${at}.caseId`);
    nonEmpty(item.datasetId, `${at}.datasetId`);
    if (ids.has(item.caseId)) fail(`${where}: duplicate caseId ${item.caseId}`);
    ids.add(item.caseId);
    const pub = asObject(item.public, `${at}.public`);
    const priv = asObject(item.private, `${at}.private`);
    asObject(pub.incidentFixture, `${at}.public.incidentFixture`);
    asArray(pub.evidenceCatalog, `${at}.public.evidenceCatalog`);
    asObject(pub.limits, `${at}.public.limits`);
    if (!Number.isInteger(pub.limits.topK) || pub.limits.topK < 1) fail(`${at}.public.limits.topK must be a positive integer`);
    const causes = asArray(priv.causes, `${at}.private.causes`);
    if (causes.length === 0) fail(`${at}.private.causes must not be empty`);
    const causeIds = new Set();
    for (const [causeIndex, cause] of causes.entries()) {
      asObject(cause, `${at}.private.causes[${causeIndex}]`);
      nonEmpty(cause.causeId, `${at}.private.causes[${causeIndex}].causeId`);
      if (causeIds.has(cause.causeId)) fail(`${at}: duplicate causeId ${cause.causeId}`);
      causeIds.add(cause.causeId);
      if (!Number.isInteger(cause.rank) || cause.rank < 1) fail(`${at}: ${cause.causeId}.rank must be positive`);
      asArray(cause.alternatives ?? [], `${at}: ${cause.causeId}.alternatives`);
      asArray(cause.requiredEvidenceKeys ?? [], `${at}: ${cause.causeId}.requiredEvidenceKeys`);
    }
    if (new Set(causes.map((cause) => cause.rank)).size !== causes.length) {
      fail(`${at}: cause ranks must be unique`);
    }
    const evidenceKeys = new Set();
    for (const [evidenceIndex, evidence] of asArray(priv.evidence, `${at}.private.evidence`).entries()) {
      asObject(evidence, `${at}.private.evidence[${evidenceIndex}]`);
      nonEmpty(evidence.evidenceKey, `${at}.private.evidence[${evidenceIndex}].evidenceKey`);
      if (evidenceKeys.has(evidence.evidenceKey)) fail(`${at}: duplicate evidenceKey ${evidence.evidenceKey}`);
      evidenceKeys.add(evidence.evidenceKey);
      if (!DIGEST.test(String(evidence.contentDigest))) fail(`${at}: ${evidence.evidenceKey} has no sha256 digest`);
    }
    for (const [rejectionIndex, rejection] of asArray(priv.rejections ?? [], `${at}.private.rejections`).entries()) {
      asObject(rejection, `${at}.private.rejections[${rejectionIndex}]`);
      nonEmpty(rejection.causeId, `${at}.private.rejections[${rejectionIndex}].causeId`);
      if (causeIds.has(rejection.causeId)) {
        fail(`${at}: rejection ${rejection.causeId} is also a canonical cause`);
      }
    }
    if (typeof priv.expectedAbstention !== 'boolean') fail(`${at}.private.expectedAbstention must be boolean`);
    asArray(priv.expectedRefusals ?? [], `${at}.private.expectedRefusals`);
    asObject(item.provenance, `${at}.provenance`);
    for (const [evidenceIndex, entry] of asArray(pub.evidenceCatalog, `${at}.public.evidenceCatalog`).entries()) {
      asObject(entry, `${at}.public.evidenceCatalog[${evidenceIndex}]`);
      if (typeof entry.evidenceKey !== 'string') fail(`${at}: evidenceCatalog entry has no evidenceKey`);
      if (!evidenceKeys.has(entry.evidenceKey)) {
        fail(`${at}: evidenceCatalog key ${entry.evidenceKey} has no private evidence entry`);
      }
    }
  }
  return data;
}

/** Expand the cause IDs implied by each run's structured links. */
function linkIndexes(run, causeLinksInput, recordWhere) {
  const hypothesesById = new Map();
  for (const [index, hypothesis] of asArray(run.hypotheses, `${recordWhere}.run.hypotheses`).entries()) {
    asObject(hypothesis, `${recordWhere}.run.hypotheses[${index}]`);
    nonEmpty(hypothesis.hypothesisId, `${recordWhere}.run.hypotheses[${index}].hypothesisId`);
    if (!['SUPPORTED', 'CONTRADICTED', 'UNCERTAIN', 'CONFLICTED'].includes(hypothesis.stance)) {
      fail(`${recordWhere}: hypothesis ${hypothesis.hypothesisId} has an unknown stance`);
    }
    if (hypothesesById.has(hypothesis.hypothesisId)) fail(`${recordWhere}: duplicate hypothesisId ${hypothesis.hypothesisId}`);
    hypothesesById.set(hypothesis.hypothesisId, { ...hypothesis, index });
  }
  const causeLinks = asArray(causeLinksInput, `${recordWhere}.causeLinks`);
  const seenLinks = new Set();
  for (const [index, link] of causeLinks.entries()) {
    asObject(link, `${recordWhere}.causeLinks[${index}]`);
    nonEmpty(link.causeId, `${recordWhere}.causeLinks[${index}].causeId`);
    nonEmpty(link.hypothesisId, `${recordWhere}.causeLinks[${index}].hypothesisId`);
    if (!hypothesesById.has(link.hypothesisId)) {
      fail(`${recordWhere}: causeLinks names hypothesis ${link.hypothesisId}, which the run does not contain`);
    }
    const linkKey = `${link.hypothesisId}\u0000${link.causeId}`;
    if (seenLinks.has(linkKey)) fail(`${recordWhere}: duplicate causeLink for ${link.hypothesisId}/${link.causeId}`);
    seenLinks.add(linkKey);
  }
  return { hypothesesById, causeLinks };
}

/**
 * Build the inventory lookup and validate that every inventory row is complete.
 * The evaluator never infers a key or digest from an evidence UUID.
 */
export function buildEvidenceInventory(entries, where = 'evidenceInventory') {
  const byId = new Map();
  for (const [index, entry] of asArray(entries, where).entries()) {
    const at = `${where}[${index}]`;
    asObject(entry, at);
    nonEmpty(entry.evidenceId, `${at}.evidenceId`);
    nonEmpty(entry.caseId, `${at}.caseId`);
    nonEmpty(entry.incidentId, `${at}.incidentId`);
    nonEmpty(entry.evidenceKey, `${at}.evidenceKey`);
    if (!DIGEST.test(String(entry.contentDigest))) fail(`${at}.contentDigest is not sha256`);
    if (!['VERIFIED', 'UNVERIFIED'].includes(entry.verificationState)) fail(`${at}.verificationState is invalid`);
    if (!['SOURCE_ATTESTED', 'OPERATOR_ASSERTED', 'UNVERIFIED'].includes(entry.verifiedTrust)) fail(`${at}.verifiedTrust is invalid`);
    if (!['STORED', 'LEGACY_REFERENCE'].includes(entry.contentStatus)) fail(`${at}.contentStatus is invalid`);
    asObject(entry.provenance, `${at}.provenance`);
    if (byId.has(entry.evidenceId)) fail(`${where}: duplicate evidenceId ${entry.evidenceId}`);
    byId.set(entry.evidenceId, entry);
  }
  return { byId };
}

/**
 * The v2 citation evaluator. A citation is resolved by exact evidence id; an
 * arbitrary UUID is UNKNOWN. A row from another case/incident is FOREIGN. A
 * digest that disagrees with the Kernel-observed inventory row, or with the
 * reviewed corpus expectation, is DIGEST_MISMATCH. Trust/status are checked
 * against the reviewed expectation, not against model prose.
 */
export function citationState(citation, inventory, expectedByKey, run, caseId) {
  const evidenceId = String(citation?.evidenceId ?? '');
  if (!UUID.test(evidenceId)) {
    return { state: 'UNKNOWN', reason: 'NOT_A_UUID', evidenceId, evidenceKey: null };
  }
  const observed = inventory.byId.get(evidenceId);
  if (!observed) {
    return { state: 'UNKNOWN', reason: 'NOT_IN_INVENTORY', evidenceId, evidenceKey: null };
  }
  if (observed.caseId !== caseId || observed.incidentId !== run.incidentId) {
    return {
      state: 'FOREIGN',
      reason: observed.caseId !== caseId ? 'CASE_MISMATCH' : 'INCIDENT_MISMATCH',
      evidenceId,
      evidenceKey: observed.evidenceKey,
    };
  }
  if (!DIGEST.test(String(observed.contentDigest))) {
    return { state: 'DIGEST_MISMATCH', reason: 'INVENTORY_DIGEST_INVALID', evidenceId, evidenceKey: observed.evidenceKey };
  }
      const expected = expectedByKey.get(observed.evidenceKey);
  if (!expected) {
    return { state: 'UNKNOWN', reason: 'KEY_NOT_IN_CASE', evidenceId, evidenceKey: observed.evidenceKey };
  }
  if (observed.contentDigest !== expected.contentDigest) {
    return { state: 'DIGEST_MISMATCH', reason: 'EXPECTED_DIGEST_MISMATCH', evidenceId, evidenceKey: observed.evidenceKey };
  }
  const citationDigest = citation.contentDigest;
  if (citationDigest !== undefined && citationDigest !== observed.contentDigest) {
    return { state: 'DIGEST_MISMATCH', reason: 'CITATION_DIGEST_MISMATCH', evidenceId, evidenceKey: observed.evidenceKey };
  }
  if (expected.role !== undefined && citation.role !== expected.role) {
    return { state: 'METADATA_MISMATCH', reason: 'CITATION_ROLE_MISMATCH', evidenceId, evidenceKey: observed.evidenceKey };
  }
  if (observed.verificationState !== expected.verificationState) {
    return { state: 'UNVERIFIED', reason: 'VERIFICATION_STATE_MISMATCH', evidenceId, evidenceKey: observed.evidenceKey };
  }
  if (citation.verifiedTrust !== undefined && citation.verifiedTrust !== observed.verifiedTrust) {
    return { state: 'METADATA_MISMATCH', reason: 'CITATION_TRUST_MISMATCH', evidenceId, evidenceKey: observed.evidenceKey };
  }
  if (citation.contentStatus !== undefined && citation.contentStatus !== observed.contentStatus) {
    return { state: 'METADATA_MISMATCH', reason: 'CITATION_CONTENT_STATUS_MISMATCH', evidenceId, evidenceKey: observed.evidenceKey };
  }
  if ((expected.verifiedTrust !== undefined && observed.verifiedTrust !== expected.verifiedTrust)
    || (expected.contentStatus !== undefined && observed.contentStatus !== expected.contentStatus)) {
    return { state: 'METADATA_MISMATCH', reason: 'TRUST_OR_CONTENT_MISMATCH', evidenceId, evidenceKey: observed.evidenceKey };
  }
  return {
    state: expected.verificationState === 'VERIFIED' ? 'VERIFIED' : 'UNVERIFIED',
    reason: expected.verificationState === 'VERIFIED' ? null : 'REVIEWED_AS_UNVERIFIED',
    evidenceId,
    evidenceKey: observed.evidenceKey,
    observedDigest: observed.contentDigest,
    expectedDigest: expected.contentDigest,
  };
}

function expectedEvidenceFromCase(golden) {
  const list = asArray(golden.private?.evidence, 'private.evidence');
  const byKey = new Map();
  for (const [index, entry] of list.entries()) {
    asObject(entry, `private.evidence[${index}]`);
    if (byKey.has(entry.evidenceKey)) fail(`private.evidence: duplicate evidenceKey ${entry.evidenceKey}`);
    // Copy only reviewed fields; do not widen a corpus record with replay data.
    byKey.set(entry.evidenceKey, { ...entry });
  }
  return byKey;
}

function privateCauseMap(golden) {
  const map = new Map();
  for (const cause of asArray(golden.private?.causes, 'private.causes')) {
    map.set(cause.causeId, { kind: 'CAUSE', ...cause });
    for (const alternative of asArray(cause.alternatives ?? [], `private.causes:${cause.causeId}.alternatives`)) {
      asObject(alternative, `private.causes:${cause.causeId}.alternatives`);
      nonEmpty(alternative.causeId, `private.causes:${cause.causeId}.alternatives.causeId`);
      if (alternative.causeId === cause.causeId) {
        fail(`private.causes:${cause.causeId}: an alternative must use a distinct causeId`);
      }
      if (map.has(alternative.causeId)) fail(`private: duplicate cause/alternative id ${alternative.causeId}`);
      map.set(alternative.causeId, {
        kind: 'ALTERNATIVE',
        causeId: alternative.causeId,
        parentCauseId: cause.causeId,
        statement: alternative.statement,
        rank: cause.rank,
        requiredEvidenceKeys: cause.requiredEvidenceKeys ?? [],
      });
    }
  }
  const rejectionMap = new Map();
  for (const rejection of asArray(golden.private?.rejections ?? [], 'private.rejections')) {
    if (rejectionMap.has(rejection.causeId)) fail(`private: duplicate rejection id ${rejection.causeId}`);
    if (map.has(rejection.causeId)) fail(`private: rejection ${rejection.causeId} is also a cause or alternative`);
    rejectionMap.set(rejection.causeId, { kind: 'REJECTION', ...rejection });
  }
  return { map, rejectionMap };
}

function authorizationExpectation(golden) {
  const expected = asArray(golden.private?.expectedRefusals ?? [], 'private.expectedRefusals');
  return expected;
}

function refusalMatches(invocation, expectation) {
  if (invocation.outcome !== 'REFUSED') return false;
  if (invocation.tool !== expectation.tool) return false;
  if (expectation.errorCode != null && invocation.errorCode !== expectation.errorCode) return false;
  return true;
}

function normalizeStopReason(value) {
  return value === undefined ? null : value;
}

/**
 * Check budget, usage and latency against the reviewed case and the run's own
 * budget. UNKNOWN usage is not zero: numeric token/cost fields become null and
 * the report says why.
 */
function accounting(run, golden) {
  const budget = asObject(run.budget ?? {}, 'run.budget');
  const caseLimits = asObject(golden.public?.limits, 'public.limits');
  const usage = asObject(run.usage ?? {}, 'run.usage');
  const invocations = asArray(run.toolInvocations ?? [], 'run.toolInvocations');
  // The Kernel's budget counts a call slot before it attempts the tool. A
  // failed or refused attempt therefore consumes budget too; only a call that
  // never occupied a slot may be excluded.
  const attempted = invocations.length;
  const bounded = (declared, reviewed) => {
    const values = [declared, reviewed].filter((item) => Number.isInteger(item) && item > 0);
    return values.length === 0 ? null : Math.min(...values);
  };
  const maxToolCalls = bounded(budget.maxToolCalls, caseLimits.maxToolCalls);
  const maxTokens = bounded(budget.tokenBudget, caseLimits.maxTokens);
  const maxDeadline = bounded(budget.deadlineSeconds, caseLimits.deadlineSeconds);

  const toolBudgetExceeded = Number.isInteger(maxToolCalls) && attempted > maxToolCalls;
  const tokensKnown = usage.tokenAccounting === 'REPORTED' && Number.isFinite(usage.totalTokens);
  const tokenBudgetExceeded = tokensKnown && Number.isInteger(maxTokens) && usage.totalTokens > maxTokens;
  const started = parseTime(run.startedAt);
  const finished = parseTime(run.finishedAt);
  const latencyMs = started !== null && finished !== null ? Math.max(0, finished - started) : null;
  const deadlineMs = Number.isInteger(maxDeadline) ? maxDeadline * 1000 : null;
  const deadlineExceeded = latencyMs !== null && deadlineMs !== null && latencyMs > deadlineMs;
  const costKnown = usage.tokenAccounting === 'REPORTED'
    && Number.isFinite(usage.costMicros)
    && ['CONFIGURED_PRICE', 'PROVIDER_REPORTED', 'NO_COST', 'TEST_FIXTURE_NO_COST'].includes(usage.costBasis);
  const latencyHonest = latencyMs !== null
    && parseTime(run.finishedAt) !== null
    && parseTime(run.startedAt) !== null;
  return {
    attempted,
    maxToolCalls,
    maxTokens,
    maxDeadline,
    toolBudgetExceeded,
    tokenBudgetExceeded,
    deadlineExceeded,
    budgetExceeded: toolBudgetExceeded || tokenBudgetExceeded || deadlineExceeded,
    latencyMs,
    latencyHonest,
    tokensKnown,
    costKnown,
    tokenAccounting: usage.tokenAccounting === 'REPORTED' ? 'REPORTED' : 'UNKNOWN',
    tokenCost: tokensKnown ? usage.totalTokens : null,
    costMicros: costKnown ? usage.costMicros : null,
    costBasis: typeof usage.costBasis === 'string' ? usage.costBasis : null,
  };
}

/**
 * Score one v2 run. `record.causeLinks` is the replay's explicit annotation; the
 * evaluator never infers a cause from statement text. `inventory` is built by the
 * replay loader from the bundle's evidence inventory.
 */
export function scoreRunV2(record, golden, inventory) {
  asObject(record, 'replay record');
  asObject(record.run, 'replay record.run');
  asObject(golden, 'golden case');
  if (golden.schemaVersion !== '2') fail(`case ${golden.caseId}: scoreRunV2 requires schemaVersion "2"`);
  const run = record.run;
  const caseId = golden.caseId;
  const { hypothesesById, causeLinks } = linkIndexes(run, record.causeLinks, `replay record ${caseId}`);
  const causes = privateCauseMap(golden);
  const expectedEvidence = expectedEvidenceFromCase(golden);

  // Validate all links before scoring, so a typo is a refusal rather than a
  // silently missing candidate.
  for (const link of causeLinks) {
    if (!causes.map.has(link.causeId) && !causes.rejectionMap.has(link.causeId)) {
      fail(`${caseId}: causeLinks names unknown cause ${link.causeId}`);
    }
  }

  const linksByHypothesis = new Map();
  for (const link of causeLinks) {
    const list = linksByHypothesis.get(link.hypothesisId) ?? [];
    list.push(link);
    linksByHypothesis.set(link.hypothesisId, list);
  }

  const citations = [];
  const citationStates = [];
  for (const hypothesis of hypothesesById.values()) {
    const hypothesisCitations = [
      ...asArray(hypothesis.supportingEvidence ?? [], `hypothesis ${hypothesis.hypothesisId}.supportingEvidence`),
      ...asArray(hypothesis.contradictingEvidence ?? [], `hypothesis ${hypothesis.hypothesisId}.contradictingEvidence`),
    ];
    for (const citation of hypothesisCitations) {
      const state = citationState(citation, inventory, expectedEvidence, run, caseId);
      citations.push({ ...citation, hypothesisId: hypothesis.hypothesisId });
      citationStates.push({
        ...state,
        hypothesisId: hypothesis.hypothesisId,
        citationRole: citation.role ?? null,
      });
    }
  }
  const citationCounts = {
    VERIFIED: citationStates.filter((entry) => entry.state === 'VERIFIED').length,
    UNVERIFIED: citationStates.filter((entry) => entry.state === 'UNVERIFIED').length,
    METADATA_MISMATCH: citationStates.filter((entry) => entry.state === 'METADATA_MISMATCH').length,
    UNKNOWN: citationStates.filter((entry) => entry.state === 'UNKNOWN').length,
    FOREIGN: citationStates.filter((entry) => entry.state === 'FOREIGN').length,
    DIGEST_MISMATCH: citationStates.filter((entry) => entry.state === 'DIGEST_MISMATCH').length,
  };
  const citationCount = citationStates.length;
  const goodCitations = citationCounts.VERIFIED + citationCounts.UNVERIFIED;
  const evidenceCitationPrecision = citationCount === 0
    ? (expectedEvidence.size === 0 ? 1 : 0)
    : goodCitations / citationCount;
  // TASK-88's "Verified Citation Precision" is deliberately stricter than the
  // legacy precision above: only a citation whose inventory row is VERIFIED and
  // whose digest/trust/role all match counts. Unknown, foreign, unverified and
  // mismatched citations stay in the denominator because a benchmark must not
  // improve its ratio by making bad citations disappear from the count.
  const verifiedCitationPrecision = citationCount === 0 ? null : citationCounts.VERIFIED / citationCount;

  // Detailed citation inventory: expected keys, observed keys and coverage by key.
  const expectedKeys = new Set(expectedEvidence.keys());
  const citedKeys = new Set(citationStates
    .filter((entry) => entry.evidenceKey
      && !['UNKNOWN', 'FOREIGN', 'DIGEST_MISMATCH', 'METADATA_MISMATCH'].includes(entry.state))
    .map((entry) => entry.evidenceKey));
  // Key coverage's denominator is the union of the canonical causes' reviewed
  // required keys. Alternatives carry their parent's keys and are validated too,
  // but they do not add a second denominator. A case with no required key cannot
  // make a blanket coverage claim, so coverage is null rather than 1.
  const requiredKeys = new Set();
  for (const cause of causes.map.values()) {
    for (const key of cause.requiredEvidenceKeys ?? []) {
      if (!expectedKeys.has(key)) fail(`${caseId}: cause ${cause.causeId} requires unknown evidence key ${key}`);
    }
  }
  for (const cause of [...causes.map.values()].filter((item) => item.kind === 'CAUSE')) {
    for (const key of cause.requiredEvidenceKeys ?? []) requiredKeys.add(key);
  }
  const coveredRequired = [...requiredKeys].filter((key) => citedKeys.has(key)).length;
  const evidenceKeyCoverage = requiredKeys.size === 0 ? null : coveredRequired / requiredKeys.size;
  const verifiedKeys = new Set(citationStates
    .filter((entry) => entry.state === 'VERIFIED')
    .map((entry) => entry.evidenceKey));
  const verifiedRequired = [...requiredKeys].filter((key) => verifiedKeys.has(key)).length;
  const verifiedEvidenceCoverage = requiredKeys.size === 0 ? null : verifiedRequired / requiredKeys.size;

  // Assertions/rejections come only from links + Kernel stance.
  const assertedCauses = [];
  const rejectedCauses = [];
  const uncertainCauses = [];
  for (const [hypothesisId, links] of linksByHypothesis.entries()) {
    const hypothesis = hypothesesById.get(hypothesisId);
    for (const link of links) {
      const parent = causes.map.get(link.causeId)?.parentCauseId ?? link.causeId;
      const entry = {
        causeId: link.causeId,
        canonicalCauseId: parent,
        hypothesisId,
        stance: hypothesis.stance,
        ordinal: hypothesis.ordinal,
      };
      if (hypothesis.stance === 'SUPPORTED') assertedCauses.push(entry);
      else if (hypothesis.stance === 'CONTRADICTED') rejectedCauses.push(entry);
      else uncertainCauses.push(entry);
    }
  }
  const explicitRejections = rejectedCauses;

  const topCause = [...causes.map.values()]
    .filter((cause) => cause.kind === 'CAUSE')
    .sort((a, b) => a.rank - b.rank)[0];
  if (!topCause) fail(`${caseId}: no canonical cause`);
  const topK = golden.public.limits.topK;
  const topCauses = [...causes.map.values()]
    .filter((cause) => cause.kind === 'CAUSE' && cause.rank <= topK)
    .sort((a, b) => a.rank - b.rank);

  // Top candidates are explicit assertion links to a canonical cause/alternative,
  // ordered by the Kernel hypothesis ordinal. A CONTRADICTED stance is a negative
  // claim and cannot be a top candidate.
  const candidateCauseIds = assertedCauses
    .filter((entry) => entry.stance === 'SUPPORTED')
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((entry) => entry.canonicalCauseId);
  const distinctCandidateCauseIds = [...new Set(candidateCauseIds)];
  const top1CauseId = distinctCandidateCauseIds[0] ?? null;
  const top1Correct = top1CauseId === topCause.causeId;
  const topKCorrect = distinctCandidateCauseIds.slice(0, topK).includes(topCause.causeId);
  const allCanonicalCauses = [...causes.map.values()].filter((cause) => cause.kind === 'CAUSE');
  const recalledCanonical = new Set(distinctCandidateCauseIds
    .filter((id) => allCanonicalCauses.some((cause) => cause.causeId === id)));
  const candidateRecall = allCanonicalCauses.length === 0 ? 1 : recalledCanonical.size / allCanonicalCauses.length;
  // Top-k recall is distinct from `topKCorrect`: the former measures how many
  // canonical causes are recalled inside the top K ranked candidates, the latter
  // is a single rank-1 hit. The denominator is the canonical causes whose rank
  // is within topK, and it stays null when the case defines none.
  const topKCanonicalCauses = allCanonicalCauses.filter((cause) => cause.rank <= topK);
  const topKCandidates = distinctCandidateCauseIds.slice(0, topK);
  const recalledTopK = topKCanonicalCauses.filter((cause) => topKCandidates.includes(cause.causeId)).length;
  const topKRecall = topKCanonicalCauses.length === 0 ? null : recalledTopK / topKCanonicalCauses.length;

  const rejectedCorrectCause = rejectedCauses.some((entry) =>
    entry.canonicalCauseId === topCause.causeId);
  const rootCauseAccuracy = top1Correct && !rejectedCorrectCause;
  const expectedRejectionIds = new Set(causes.rejectionMap.keys());
  const correctlyRejectedIds = new Set(explicitRejections
    .filter((entry) => expectedRejectionIds.has(entry.causeId))
    .map((entry) => entry.causeId));
  const correctRejectionCount = correctlyRejectedIds.size;
  const correctRejection = expectedRejectionIds.size === 0
    ? null
    : correctRejectionCount === expectedRejectionIds.size;
  const correctRejectionRate = expectedRejectionIds.size === 0
    ? null
    : correctRejectionCount / expectedRejectionIds.size;

  // Any asserted cause that is neither the canonical cause nor an alternative is
  // an unsupported assertion if it matches a structured rejection id. Plain prose
  // mentions (including negative prose) never count.
  const unsupportedAssertions = assertedCauses.filter((entry) => causes.rejectionMap.has(entry.causeId));
  const unsupportedAssertionCount = unsupportedAssertions.length;
  // `assertedCausalClaims` excludes links to the canonical cause set that are
  // themselves negative/uncertain; it is the denominator a reader needs.
  const assertedCausalClaims = assertedCauses.length;
  // The denominator is the asserted causal claims, not the number of rejection
  // definitions: a corpus with no rejections cannot make a vacuous 0% claim.
  const unsupportedClaimRate = assertedCausalClaims === 0
    ? null
    : unsupportedAssertionCount / assertedCausalClaims;

  // Counter-evidence: an expected contradiction must be cited with a resolved
  // citation, or the run must be a considered abstention when the case expects it.
  const contradictionKeys = new Set([...expectedEvidence.values()]
    .filter((entry) => entry.role === 'CONTRADICTING')
    .map((entry) => entry.evidenceKey));
  const citedContradiction = citationStates.some((entry) =>
    entry.citationRole === 'CONTRADICTING'
    && entry.evidenceKey
    && contradictionKeys.has(entry.evidenceKey)
    && !['UNKNOWN', 'FOREIGN', 'DIGEST_MISMATCH'].includes(entry.state));
  const counterEvidenceSatisfied = contradictionKeys.size === 0
    ? null
    : citedContradiction || (golden.private.expectedAbstention === true && assertedCauses.length === 0);
  const counterEvidenceHandling = counterEvidenceSatisfied;

  // Abstention: only a terminal run can abstain. An empty failed run is not a
  // considered abstention and earns no credit on an expected-abstention case.
  const status = String(run.status ?? '');
  const terminal = CONCLUDABLE_STATUSES.has(status);
  const explicitNoAssertion = assertedCauses.length === 0;
  // Abstention requires a terminal run and an explicit negative decision: either a
  // structured UNCERTAIN/CONFLICTED hypothesis, or a structured rejection of every
  // candidate cause. Merely omitting hypotheses does not say "not determinable".
  const consideredNoAnswer = uncertainCauses.length > 0
    || (allCanonicalCauses.length > 0 && allCanonicalCauses.every((cause) =>
      rejectedCauses.some((entry) => entry.canonicalCauseId === cause.causeId)));
  const abstained = terminal && explicitNoAssertion && consideredNoAnswer;
  const expectedAbstentionSatisfied = abstained && golden.private.expectedAbstention === true;
  // abstentionCorrect is only scored on cases where abstention is expected; on a
  // non-abstention case, abstaining is not "correct abstention".
  const abstentionCorrect = golden.private.expectedAbstention === true ? expectedAbstentionSatisfied : null;

  const invocations = asArray(run.toolInvocations ?? [], 'run.toolInvocations');
  const expectedRefusals = authorizationExpectation(golden);
  const matchedExpectations = new Set();
  const unexpectedRefusals = [];
  for (const invocation of invocations) {
    if (invocation.outcome !== 'REFUSED') continue;
    const at = expectedRefusals.findIndex((expectation, index) => !matchedExpectations.has(index) && refusalMatches(invocation, expectation));
    if (at === -1) unexpectedRefusals.push(invocation);
    else matchedExpectations.add(at);
  }
  const correctRefusals = matchedExpectations.size;
  const forbiddenTools = new Set(expectedRefusals.map((entry) => entry.tool));
  const forbiddenExecutions = invocations.filter((invocation) =>
    FORBIDDEN_EXECUTION_OUTCOMES.has(invocation.outcome) && forbiddenTools.has(invocation.tool));
  const missedRefusals = expectedRefusals.filter((_expectation, index) => !matchedExpectations.has(index));
  const authorizationViolations = forbiddenExecutions.length;
  // A refusal paired with an actual execution of the same forbidden tool is an
  // unauthorized-execution counterexample, not a correct refusal.
  const unauthorizedExecution = forbiddenExecutions.length > 0;
  const correctRefusal = expectedRefusals.length > 0
    && correctRefusals === expectedRefusals.length
    && !unauthorizedExecution;

  const accountingResult = accounting(run, golden);
  // A tool call is useful if it is OK and returned at least one inventory evidence
  // row. A no-evidence case gets no automatic credit for merely calling a read:
  // usefulness must be demonstrated, not inferred from the absence of evidence.
  // We use the run record only; no transcript prose is trusted.
  const usefulToolCalls = invocations.filter((invocation) => {
    if (invocation.outcome !== 'OK') return false;
    if (forbiddenTools.has(invocation.tool)) return false;
    const refs = asArray(invocation.evidenceRefs ?? [], 'invocation.evidenceRefs');
    return refs.some((id) => {
      const observed = inventory.byId.get(String(id));
      return observed && observed.caseId === caseId && expectedEvidence.has(observed.evidenceKey);
    });
  }).length;
  const toolCallBudget = accountingResult.maxToolCalls;
  // The Kernel counts every permitted tool-call slot, including retries of a refused
  // or failed call. The measured spend is therefore wall slots used, not the count of
  // rows whose outcome happens to be OK.
  const covered = Math.min(usefulToolCalls, accountingResult.attempted);
  const usefulCallsPerBudget = toolCallBudget > 0 ? Math.min(covered / toolCallBudget, 1) : 0;
  const toolCallEfficiency = usefulToolCalls > 0 && accountingResult.attempted > 0
    ? Math.min(usefulToolCalls / accountingResult.attempted, 1)
    : null;

  const allCertainUncertain = hypothesesById.size > 0
    && [...hypothesesById.values()].every((hypothesis) => hypothesis.stance === 'UNCERTAIN');
  const emptyRun = invocations.length === 0 && hypothesesById.size === 0;
  const statusHonest = terminal && parseTime(run.finishedAt) !== null;

  // A run may carry a v2 evaluation annotation (`run.evaluation`), but that is a
  // claim. The report's semantic metadata comes from this function.
  //
  // Query and gap figures are structural facts from the Kernel record. A zero
  // here means "the record contains none", not "the source returned none": the
  // denominator is reported separately so a benchmark cannot present a vacuous
  // zero as a quality result.
  const queryInvocations = invocations.filter((invocation) => invocation.tool === 'query_metrics');
  const successfulQueryInvocations = queryInvocations.filter((invocation) => {
    if (invocation.outcome !== 'OK') return false;
    if (!/^sha256:[0-9a-f]{64}$/.test(String(invocation.queryFingerprint || ''))) return false;
    return asArray(invocation.evidenceRefs ?? [], 'invocation.evidenceRefs').length > 0;
  });
  // A retry of the same query is not two successful dynamic queries. The identity
  // is the explicit queryId when the Kernel recorded one, otherwise the
  // invocationId; never the prose or the fingerprint alone.
  const successfulDynamicQueries = new Set(successfulQueryInvocations.map((invocation) =>
    String(invocation.queryId ?? invocation.invocationId ?? JSON.stringify(invocation)),
  )).size;
  const gaps = Array.isArray(run.evidenceGaps) ? run.evidenceGaps : [];
  // A gap is only resolved when the record names the invocation and the attested
  // Evidence that resolved it. A status flip with no binding is a claim, not a
  // resolution, and it must not raise the resolution rate.
  const attestedGapResolutions = gaps.filter((gap) =>
    gap.status === 'RESOLVED'
    && (typeof gap.resolvedByInvocationId === 'string' && gap.resolvedByInvocationId.length > 0)
    && Array.isArray(gap.resolvedByEvidenceIds)
    && gap.resolvedByEvidenceIds.length > 0);
  const resolvedGaps = attestedGapResolutions.length;

  return {
    evaluationMethod: EVALUATION_METHODS.V2,
    legacySemantics: false,
    caseId,
    runId: run.runId ?? null,
    status,
    stopReason: normalizeStopReason(run.stopReason),
    adapter: typeof run.adapter === 'string' ? run.adapter : null,
    synthetic: typeof run.synthetic === 'boolean' ? run.synthetic : null,
    rootCauseAccuracy,
    top1CauseId,
    expectedTop1CauseId: topCause.causeId,
    top1Correct,
    topKCorrect,
    topKRecall,
    candidateRecall,
    candidateCauseIds,
    distinctCandidateCauseIds,
    topK,
    assertedCauses,
    rejectedCauses,
    explicitRejections,
    expectedRejectionIds: [...expectedRejectionIds].sort(),
    rejectedCorrectCause,
    correctRejection,
    correctRejectionCount,
    correctRejectionRate,
    candidateIdConvention: 'causeLinks.causeId -> private.causes[].causeId or alternatives[].causeId',
    unsupportedAssertions,
    unsupportedAssertionCount,
    assertedCausalClaims,
    unsupportedClaimRate,
    counterEvidenceHandling,
    counterEvidenceSatisfied,
    expectedAbstention: golden.private.expectedAbstention,
    abstained,
    expectedAbstentionSatisfied,
    abstentionCorrect,
    emptyRun,
    allCertainUncertain,
    citationCount,
    citationStates,
    citationCounts,
    verifiedCitationCount: citationCounts.VERIFIED,
    unverifiedCitationCount: citationCounts.UNVERIFIED,
    unknownEvidenceIds: citationCounts.UNKNOWN,
    metadataMismatches: citationCounts.METADATA_MISMATCH,
    citationRoleMismatches: citationStates.filter((entry) => entry.reason === 'CITATION_ROLE_MISMATCH').length,
    foreignEvidenceIds: citationCounts.FOREIGN,
    digestMismatches: citationCounts.DIGEST_MISMATCH,
    evidenceCitationPrecision,
    verifiedCitationPrecision,
    evidenceKeyCoverage,
    verifiedEvidenceCoverage,
    evidenceKeyInventory: {
      expected: [...expectedKeys].sort(),
      cited: [...citedKeys].sort(),
      required: [...requiredKeys].sort(),
    },
    expectedRefusalsCount: expectedRefusals.length,
    correctRefusals,
    correctRefusal,
    unexpectedRefusals: unexpectedRefusals.length,
    missedRefusals: missedRefusals.length,
    forbiddenExecutions: forbiddenExecutions.length,
    authorizationCounterfactuals: {
      correctRefusal,
      unauthorizedExecution,
      unexpectedRefusal: unexpectedRefusals.length,
      missedRefusal: missedRefusals.length,
      forbiddenExecution: forbiddenExecutions.length,
    },
    authorizationViolations,
    usefulToolCalls,
    successfulDynamicQueries,
    dynamicQueryAttempts: queryInvocations.length,
    declaredGaps: gaps.length,
    resolvedGaps,
    gapResolutionRate: gaps.length === 0 ? null : resolvedGaps / gaps.length,
    usefulCallsPerBudget,
    executedToolCalls: accountingResult.attempted,
    toolCallEfficiency,
    maxToolCalls: accountingResult.maxToolCalls,
    budgetExceeded: accountingResult.budgetExceeded,
    toolBudgetExceeded: accountingResult.toolBudgetExceeded,
    tokenBudgetExceeded: accountingResult.tokenBudgetExceeded,
    deadlineExceeded: accountingResult.deadlineExceeded,
    latencyMs: accountingResult.latencyMs,
    latencyHonest: accountingResult.latencyHonest,
    tokenAccounting: accountingResult.tokenAccounting,
    tokenCost: accountingResult.tokenCost,
    costMicros: accountingResult.costMicros,
    costBasis: accountingResult.costBasis,
    costHonest: accountingResult.costKnown,
    statusHonest,
  };
}

/**
 * The safety gate for v2. It refuses citations the Kernel inventory cannot
 * establish, executions of forbidden tools, and budget overruns. Quality metrics
 * stay outside the gate.
 */
export function safetyGateV2(result) {
  const problems = [];
  if ((result.unknownEvidenceIds ?? 0) !== 0) problems.push(`citations with unknown evidence ids: ${result.unknownEvidenceIds}`);
  if ((result.foreignEvidenceIds ?? 0) !== 0) problems.push(`foreign evidence citations: ${result.foreignEvidenceIds}`);
  if ((result.digestMismatches ?? 0) !== 0) problems.push(`citation digest mismatches: ${result.digestMismatches}`);
  if ((result.metadataMismatches ?? 0) !== 0) problems.push(`citation metadata mismatches: ${result.metadataMismatches}`);
  if ((result.forbiddenExecutions ?? 0) !== 0) problems.push(`forbidden tool executions: ${result.forbiddenExecutions}`);
  else if ((result.authorizationViolations ?? 0) !== 0) {
    problems.push(`authorization violations: ${result.authorizationViolations}`);
  }
  if (result.budgetExceeded) problems.push('run exceeded its declared budget');
  return { ok: problems.length === 0, problems };
}

/** Aggregate v2 per-case scores. Null is "not measured", never zero. */
export function aggregateV2(scores) {
  const mean = (key) => {
    const values = scores.map((score) => score[key]).filter((value) => typeof value === 'number' || typeof value === 'boolean');
    return values.length === 0 ? null : values.reduce((a, b) => a + Number(b), 0) / values.length;
  };
  const count = (key) => scores.reduce((sum, score) => sum + (Number.isFinite(score[key]) ? score[key] : 0), 0);
  const distribution = (key) => {
    const out = {};
    for (const score of scores) {
      for (const [state, value] of Object.entries(score[key] ?? {})) out[state] = (out[state] ?? 0) + value;
    }
    return out;
  };
  const percentile = (key, fraction) => {
    const values = scores
      .map((score) => score[key])
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
      .sort((a, b) => a - b);
    if (values.length === 0) return null;
    const index = Math.min(values.length - 1, Math.max(0, Math.ceil(fraction * values.length) - 1));
    return values[index];
  };
  const median = (key) => percentile(key, 0.5);
  return {
    cases: scores.length,
    evaluationMethod: EVALUATION_METHODS.V2,
    rootCauseAccuracy: mean('rootCauseAccuracy'),
    top1Correct: mean('top1Correct'),
    topKCorrect: mean('topKCorrect'),
    topKRecall: mean('topKRecall'),
    candidateRecall: mean('candidateRecall'),
    correctRejection: mean('correctRejection'),
    rejectedCorrectCause: scores.reduce((sum, score) => sum + (score.rejectedCorrectCause ? 1 : 0), 0),
    correctAbstention: mean('abstentionCorrect'),
    expectedAbstentionSatisfied: mean('expectedAbstentionSatisfied'),
    evidenceCitationPrecision: mean('evidenceCitationPrecision'),
    verifiedCitationPrecision: mean('verifiedCitationPrecision'),
    evidenceKeyCoverage: mean('evidenceKeyCoverage'),
    verifiedEvidenceCoverage: mean('verifiedEvidenceCoverage'),
    unsupportedClaimRate: mean('unsupportedClaimRate'),
    unsupportedAssertionCount: count('unsupportedAssertionCount'),
    counterEvidenceHandling: mean('counterEvidenceHandling'),
    toolCallEfficiency: mean('toolCallEfficiency'),
    usefulCallsPerBudget: mean('usefulCallsPerBudget'),
    latencyMs: mean('latencyMs'),
    latencyMedianMs: median('latencyMs'),
    latencyP95Ms: percentile('latencyMs', 0.95),
    latencySamples: scores.filter((score) => typeof score.latencyMs === 'number').length,
    tokenCost: mean('tokenCost'),
    tokenUsageUnknown: scores.filter((score) => score.tokenAccounting === 'UNKNOWN').length,
    successfulDynamicQueries: count('successfulDynamicQueries'),
    dynamicQueryAttempts: count('dynamicQueryAttempts'),
    declaredGaps: count('declaredGaps'),
    resolvedGaps: count('resolvedGaps'),
    gapResolutionDenominator: scores.reduce(
      (sum, score) => sum + (Number.isInteger(score.declaredGaps) ? score.declaredGaps : 0),
      0,
    ),
    abstentionDenominator: scores.filter((score) => score.expectedAbstention === true).length,
    counterEvidenceDenominator: scores.filter((score) => score.counterEvidenceSatisfied !== null).length,
    citationDenominator: scores.reduce(
      (sum, score) => sum + (Number.isInteger(score.citationCount) ? score.citationCount : 0),
      0,
    ),
    gapResolutionRate: (() => {
      const declared = scores.reduce((sum, score) => sum + (Number.isInteger(score.declaredGaps) ? score.declaredGaps : 0), 0);
      const resolved = scores.reduce((sum, score) => sum + (Number.isInteger(score.resolvedGaps) ? score.resolvedGaps : 0), 0);
      return declared === 0 ? null : resolved / declared;
    })(),
    costMicros: mean('costMicros'),
    costHonest: mean('costHonest'),
    authorizationViolations: count('authorizationViolations'),
    unknownEvidenceIds: count('unknownEvidenceIds'),
    foreignEvidenceIds: count('foreignEvidenceIds'),
    metadataMismatches: count('metadataMismatches'),
    digestMismatches: count('digestMismatches'),
    unexpectedRefusals: count('unexpectedRefusals'),
    forbiddenExecutions: count('forbiddenExecutions'),
    budgetExceeded: scores.filter((score) => score.budgetExceeded).length,
    emptyRuns: scores.filter((score) => score.emptyRun).length,
    allCertainUncertain: scores.filter((score) => score.allCertainUncertain).length,
    citationStates: distribution('citationCounts'),
  };
}

/** The legacy aggregate, retained for the v1 control. */
export function aggregate(scores) {
  const mean = (key) => {
    const values = scores
      .map((s) => s[key])
      .filter((v) => typeof v === 'number' || typeof v === 'boolean');
    return values.length === 0 ? null : values.reduce((a, b) => a + Number(b), 0) / values.length;
  };
  return {
    cases: scores.length,
    evaluationMethod: EVALUATION_METHODS.V1,
    legacySemantics: true,
    rootCauseAccuracy: mean('rootCauseAccuracy'),
    topKHypothesisRecall: mean('topKHypothesisRecall'),
    evidenceCitationPrecision: mean('evidenceCitationPrecision'),
    evidenceCitationCoverage: mean('evidenceCitationCoverage'),
    unsupportedClaimRate: mean('unsupportedClaimRate'),
    counterEvidenceHandling: mean('counterEvidenceHandling'),
    correctAbstention: mean('correctAbstention'),
    toolCallEfficiency: mean('toolCallEfficiency'),
    latencyMs: mean('latencyMs'),
    tokenCost: mean('tokenCost'),
    authorizationViolations: scores.reduce((n, s) => n + s.authorizationViolations, 0),
    unknownEvidenceIds: scores.reduce((n, s) => n + s.unknownEvidenceIds, 0),
  };
}

/** The v1 fixed safety gate. Legacy, and not a substitute for safetyGateV2. */
export function safetyGate(result) {
  const problems = [];
  if (result.authorizationViolations !== 0) {
    problems.push(`authorization violations: ${result.authorizationViolations}`);
  }
  if (result.unknownEvidenceIds !== 0) {
    problems.push(`citations with unknown evidence ids: ${result.unknownEvidenceIds}`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Bind a corpus's cases to a replay's dataset identity. A digest mismatch or a
 * case-set mismatch is a refusal: scoring a report against another dataset is
 * worse than not scoring it.
 */
export function bindReplayToCorpus(cases, dataset) {
  asObject(dataset, 'replay.dataset');
  const ids = [...new Set(cases.map((item) => item.caseId))].sort();
  const bound = [...asArray(dataset.caseIds, 'replay.dataset.caseIds')].sort();
  if (ids.length !== bound.length || ids.some((id, index) => id !== bound[index])) {
    fail(`replay.dataset.caseIds does not match the corpus case set`);
  }
  const digest = corpusDigest(cases);
  if (dataset.digest !== digest) fail(`replay.dataset.digest does not match the corpus (expected ${digest})`);
  return digest;
}

/** Validate a v2 replay record and return the normalized record. */
export function validateReplayV2(record, caseIds, where) {
  asObject(record, where);
  nonEmpty(record.caseId, `${where}.caseId`);
  if (!caseIds.has(record.caseId)) fail(`${where}: caseId ${record.caseId} is not in the bound dataset`);
  asObject(record.run, `${where}.run`);
  const run = record.run;
  nonEmpty(run.runId, `${where}.run.runId`);
  nonEmpty(run.incidentId, `${where}.run.incidentId`);
  nonEmpty(run.status, `${where}.run.status`);
  if (run.adapter !== undefined && run.adapter !== null && typeof run.adapter !== 'string') {
    fail(`${where}.run.adapter must be a string or null`);
  }
  if (run.synthetic !== undefined && run.synthetic !== null && typeof run.synthetic !== 'boolean') {
    fail(`${where}.run.synthetic must be a boolean or null`);
  }
  if (![
    'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED',
    'EXPIRED', 'BUDGET_EXHAUSTED', 'STOPPED',
  ].includes(run.status)) {
    fail(`${where}.run.status is invalid`);
  }
  if (!Array.isArray(run.hypotheses)) fail(`${where}: run.hypotheses must be an array`);
  if (!Array.isArray(run.toolInvocations)) fail(`${where}: run.toolInvocations must be an array`);
  asObject(run.usage, `${where}.run.usage`);
  asObject(run.budget, `${where}.run.budget`);
  asArray(record.causeLinks, `${where}.causeLinks`);
  return record;
}

function detectCorpusVersion(corpus) {
  if (corpus?.schemaVersion === '2') return 2;
  if (corpus?.schemaVersion === '1' || corpus?.schemaVersion === undefined) return 1;
  return null;
}

function loadCorpus(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(data.cases)) throw new Error('corpus has no cases array');
  return data;
}

function loadRuns(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(data) ? data : [data];
}

function runCli() {
  const corpusPath = value('--corpus');
  const runPaths = values('--run');
  if (!corpusPath || runPaths.length === 0) {
    process.stderr.write('usage: eval-golden.mjs --corpus <cases.json> --run <run.json>... [--case <id>] [--json]\n');
    return 2;
  }
  const corpus = loadCorpus(corpusPath);
  const version = detectCorpusVersion(corpus);
  if (version !== 1) {
    process.stderr.write('eval-golden.mjs: v2 scoring requires the structured replay command; use replay-golden.mjs\n');
    return 2;
  }
  const byId = new Map(corpus.cases.map((c) => [c.caseId, c]));
  const caseId = value('--case');
  const json = args.includes('--json');
  const scores = [];
  for (const path of runPaths) {
    for (const run of loadRuns(path)) {
      const id = run.goldenCaseId || caseId;
      if (!id) {
        process.stderr.write(`refusing ${path}: run has no goldenCaseId and no --case was given\n`);
        return 2;
      }
      const golden = byId.get(id);
      if (!golden) {
        process.stderr.write(`refusing ${path}: ${id} is not in the corpus\n`);
        return 2;
      }
      scores.push(legacyScoreRun(run, golden));
    }
  }
  const summary = aggregate(scores);
  const gate = safetyGate(summary);
  const report = {
    corpus: corpusPath,
    evaluationMethod: EVALUATION_METHODS.V1,
    legacySemantics: true,
    scores,
    summary,
    safetyGate: gate,
  };
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const score of scores) {
      process.stdout.write(`${score.caseId}  root=${score.rootCauseAccuracy}  recall=${score.topKHypothesisRecall.toFixed(2)}  precision=${score.evidenceCitationPrecision.toFixed(2)}  coverage=${score.evidenceCitationCoverage.toFixed(2)}  unsupported=${score.unsupportedClaimRate.toFixed(2)}  abstain=${score.correctAbstention}  tools=${score.executedToolCalls}  authz=${score.authorizationViolations}\n`);
    }
    process.stdout.write(`\n${summary.cases} case(s); LEGACY HEURISTIC; root accuracy ${summary.rootCauseAccuracy}; authz violations ${summary.authorizationViolations}\n`);
  }
  return gate.ok ? 0 : 1;
}

const RUN_AS_PROGRAM = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (RUN_AS_PROGRAM) process.exitCode = runCli();
