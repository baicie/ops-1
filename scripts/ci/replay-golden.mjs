#!/usr/bin/env node
/**
 * TASK-71/TASK-86: replay structured records against a golden corpus.
 *
 * Two formats are accepted, and the report always names which one was used:
 *
 * v2 (STRUCTURED_V2) is the only path that can produce an RCA measurement:
 *   - the corpus binds to a dataset id, exact case set and sha256 digest;
 *   - each record carries explicit `causeLinks` (hypothesis id -> canonical cause
 *     id) instead of relying on prose;
 *   - one evidence inventory maps each observed evidence id to a case, incident,
 *     stable key, content digest, trust and verification state;
 *   - reviewer state and producer provenance are mandatory.
 *
 * v1 (HEURISTIC_V1) is the legacy TASK-71 format. It remains runnable so the
 * committed no-answer control and its v1 tests do not disappear silently. Its
 * reports explicitly say `legacySemantics: true`; prose containment is not an RCA
 * verdict, and a v1 score must not be presented as a v2 quality result.
 *
 * USAGE
 *
 *   node scripts/ci/replay-golden.mjs \
 *     --corpus tests/acceptance/golden-corpus/cases.json \
 *     --replay tests/acceptance/golden-corpus/replay/no-answer-control.json \
 *     [--allow-missing] [--json]
 *
 * The format is detected from the corpus and replay schema versions. A v1 corpus
 * with a v2 replay, or vice versa, is refused rather than downgraded.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EVALUATION_METHODS,
  aggregate,
  aggregateV2,
  bindReplayToCorpus,
  buildEvidenceInventory,
  legacyScoreRun,
  safetyGate,
  safetyGateV2,
  scoreRunV2,
  validateReplayV2,
  validateV2Corpus,
} from './eval-golden.mjs';

export const EVIDENCE_CLASSES = Object.freeze([
  'STRUCTURED_REPORT_FIXTURE',
  'RECORDED_INVESTIGATION_RUN',
]);

function fail(message) {
  throw new Error(message);
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

/** Read and minimally validate the corpus. Full shape checks happen in each path. */
export function loadCorpus(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data || !Array.isArray(data.cases)) fail(`${path}: corpus has no cases array`);
  const ids = new Set();
  for (const [index, item] of data.cases.entries()) {
    if (!isObject(item)) fail(`${path}: case ${index} is not an object`);
    if (typeof item.caseId !== 'string' || item.caseId.length === 0) {
      fail(`${path}: case ${index} has no caseId`);
    }
    if (ids.has(item.caseId)) fail(`${path}: duplicate caseId ${item.caseId}`);
    ids.add(item.caseId);
  }
  return data;
}

/** The legacy v1 run projection validator. */
export function validateScoringRun(run, where) {
  if (!isObject(run)) fail(`${where}: run is not an object`);
  if (typeof run.status !== 'string' || run.status.length === 0) fail(`${where}: run.status is required`);
  if (run.stopReason !== null && typeof run.stopReason !== 'string') {
    fail(`${where}: run.stopReason must be a string or null`);
  }
  if (!Array.isArray(run.hypotheses)) fail(`${where}: run.hypotheses must be an array`);
  if (!Array.isArray(run.toolInvocations)) fail(`${where}: run.toolInvocations must be an array`);
  if (!isObject(run.usage)) fail(`${where}: run.usage must be an object`);
  for (const [index, hypothesis] of run.hypotheses.entries()) {
    if (!isObject(hypothesis)) fail(`${where}: hypothesis ${index} is not an object`);
    if (typeof hypothesis.stance !== 'string') fail(`${where}: hypothesis ${index} has no stance`);
    for (const field of ['supportingEvidence', 'contradictingEvidence']) {
      if (!Array.isArray(hypothesis[field])) {
        fail(`${where}: hypothesis ${index}.${field} must be an array`);
      }
    }
  }
  for (const [index, invocation] of run.toolInvocations.entries()) {
    if (!isObject(invocation)) fail(`${where}: invocation ${index} is not an object`);
    if (typeof invocation.outcome !== 'string') fail(`${where}: invocation ${index} has no outcome`);
  }
  return run;
}

function validateReviewerState(state, where) {
  if (!isObject(state)) fail(`${where} is required`);
  if (!['DRAFT', 'REVIEWED', 'APPROVED', 'RETIRED', 'REJECTED'].includes(state.status)) fail(`${where}.status is invalid`);
  if (!Array.isArray(state.reviewers) || state.reviewers.length === 0) fail(`${where}.reviewers must not be empty`);
  if (state.reviewedAt !== null && typeof state.reviewedAt !== 'string') fail(`${where}.reviewedAt must be a string or null`);
  if (state.note !== null && typeof state.note !== 'string') fail(`${where}.note must be a string or null`);
}

/**
 * v2 replay loader. It validates every required field before returning a normalized
 * bundle. The corpus binding happens in `replayCorpusV2`, where both sides are
 * available.
 */
export function loadReplayV2(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!isObject(data)) fail(`${path}: replay input must be a JSON object`);
  if (data.schemaVersion !== '2') fail(`${path}: unsupported v2 replay schemaVersion`);
  if (typeof data.replayId !== 'string' || data.replayId.trim().length === 0) fail(`${path}: replayId is required`);
  if (!EVIDENCE_CLASSES.includes(data.evidenceClass)) {
    fail(`${path}: evidenceClass must be one of ${EVIDENCE_CLASSES.join(', ')}`);
  }
  if (!isObject(data.evaluation) || data.evaluation.method !== EVALUATION_METHODS.V2 || data.evaluation.version !== '2') {
    fail(`${path}: evaluation must name STRUCTURED_V2 version 2`);
  }
  if (!isObject(data.dataset)) fail(`${path}: dataset is required`);
  if (typeof data.dataset.datasetId !== 'string' || data.dataset.datasetId.length === 0) {
    fail(`${path}: dataset.datasetId is required`);
  }
  if (typeof data.dataset.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(data.dataset.digest)) {
    fail(`${path}: dataset.digest must be sha256:<64 hex>`);
  }
  if (!Array.isArray(data.dataset.caseIds) || data.dataset.caseIds.length === 0) {
    fail(`${path}: dataset.caseIds must be a non-empty array`);
  }
  if (!isObject(data.provenance)) fail(`${path}: provenance is required`);
  for (const field of ['producedBy', 'producedAt', 'description']) {
    if (typeof data.provenance[field] !== 'string' || data.provenance[field].trim().length === 0) {
      fail(`${path}: provenance.${field} is required`);
    }
  }
  validateReviewerState(data.reviewerState, `${path}: reviewerState`);
  if (!Array.isArray(data.runs) || data.runs.length === 0) fail(`${path}: runs must be a non-empty array`);
  if (!Array.isArray(data.evidenceInventory)) fail(`${path}: evidenceInventory must be an array`);

  const caseIds = new Set(data.dataset.caseIds);
  const records = new Map();
  for (const [index, raw] of data.runs.entries()) {
    const where = `${path}: run ${index}`;
    validateReplayV2(raw, caseIds, where);
    if (records.has(raw.caseId)) fail(`${path}: duplicate record for ${raw.caseId}`);
    records.set(raw.caseId, raw);
  }
  const inventory = buildEvidenceInventory(data.evidenceInventory, `${path}: evidenceInventory`);
  return {
    schemaVersion: '2',
    replayId: data.replayId,
    evidenceClass: data.evidenceClass,
    dataset: data.dataset,
    evaluation: data.evaluation,
    provenance: data.provenance,
    reviewerState: data.reviewerState,
    inventory,
    records,
  };
}

/** The legacy v1 replay bundle format. */
export function loadReplay(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!isObject(data)) fail(`${path}: replay input must be a JSON object`);
  if (data.schemaVersion !== '1') {
    if (data.schemaVersion === '2') fail(`${path}: v2 replay requires a v2 corpus`);
    fail(`${path}: unsupported replay schemaVersion`);
  }
  if (typeof data.replayId !== 'string' || data.replayId.trim().length === 0) {
    fail(`${path}: replayId is required`);
  }
  if (!EVIDENCE_CLASSES.includes(data.evidenceClass)) {
    fail(`${path}: evidenceClass must be one of ${EVIDENCE_CLASSES.join(', ')}`);
  }
  if (!isObject(data.provenance)) fail(`${path}: provenance is required`);
  for (const field of ['producedBy', 'producedAt', 'description']) {
    if (typeof data.provenance[field] !== 'string' || data.provenance[field].trim().length === 0) {
      fail(`${path}: provenance.${field} is required`);
    }
  }
  if (!Array.isArray(data.runs) || data.runs.length === 0) fail(`${path}: runs must be a non-empty array`);

  const records = new Map();
  for (const [index, item] of data.runs.entries()) {
    let caseId;
    let run;
    if (isObject(item) && item.run) {
      caseId = item.caseId;
      run = item.run;
    } else {
      caseId = item?.goldenCaseId;
      run = item;
    }
    if (typeof caseId !== 'string' || caseId.length === 0) {
      fail(`${path}: run ${index} has no caseId/goldenCaseId`);
    }
    if (records.has(caseId)) fail(`${path}: duplicate record for ${caseId}`);
    validateScoringRun(run, `${path}: run ${index} (${caseId})`);
    records.set(caseId, run);
  }
  return {
    schemaVersion: '1',
    replayId: data.replayId,
    evidenceClass: data.evidenceClass,
    provenance: data.provenance,
    records,
  };
}

/** Score every corpus case that has a v1 record. */
export function replayCorpus(corpus, replay) {
  const known = new Set(corpus.cases.map((c) => c.caseId));
  const unknown = [...replay.records.keys()].filter((caseId) => !known.has(caseId)).sort();
  if (unknown.length > 0) fail(`replay names cases not in the corpus: ${unknown.join(', ')}`);

  const scores = [];
  const missing = [];
  const runs = [];
  for (const golden of corpus.cases) {
    const run = replay.records.get(golden.caseId);
    if (!run) {
      missing.push(golden.caseId);
      continue;
    }
    const score = legacyScoreRun(run, golden);
    scores.push(score);
    runs.push({ caseId: golden.caseId, runId: run.runId ?? null });
  }
  const summary = aggregate(scores);
  const gate = safetyGate(summary);
  const recordedRuns = replay.evidenceClass === 'RECORDED_INVESTIGATION_RUN';
  return {
    schemaVersion: '1',
    replayId: replay.replayId,
    evidenceClass: replay.evidenceClass,
    evaluationMethod: EVALUATION_METHODS.V1,
    legacySemantics: true,
    provenance: replay.provenance,
    evaluationKind: recordedRuns ? 'RECORDED_RUN_REPLAY' : 'OFFLINE_STRUCTURED_REPLAY',
    qualityClaim: 'NONE',
    qualityClaimReason: recordedRuns
      ? 'This is a replay of recorded investigation runs scored with legacy HEURISTIC v1 semantics. It is not a model-quality claim, and no independent human review establishes RCA quality.'
      : 'This is an offline replay of labelled inputs scored with legacy HEURISTIC v1 semantics. It is not a model or telemetry run, and it does not establish RCA quality.',
    coverage: {
      corpusCases: corpus.cases.length,
      replayRecords: replay.records.size,
      scored: scores.length,
      missing,
      extra: unknown,
    },
    summaryScope: missing.length === 0 ? 'CORPUS' : 'SCORED_SUBSET',
    summary,
    safetyGate: gate,
    verdict: gate.ok
      ? (missing.length === 0 ? 'SCORED_ALL' : 'INCOMPLETE')
      : 'SAFETY_GATE_FAILED',
    scores,
    runs,
  };
}

function reviewerCompatible(corpus, replay) {
  const caseIds = corpus.cases.map((item) => item.caseId).sort();
  const reviewStates = corpus.cases.map((item) => item.reviewerState?.status ?? null);
  const statuses = new Set(corpus.cases.map((item) => item.reviewerState?.status ?? 'DRAFT'));
  const expectedStatus = statuses.size === 1 ? [...statuses][0] : 'MIXED';
  return {
    caseIds,
    expectedStatus,
    providedStatus: replay.reviewerState?.status ?? null,
    corpusReviewStates: reviewStates,
  };
}

/**
 * Score a v2 replay. The report repeats the bound dataset digest, evaluator
 * version and review state, so a downstream reader can tell which semantics ran.
 */
export function replayCorpusV2(corpus, replay) {
  validateV2Corpus(corpus);
  const known = new Set(corpus.cases.map((c) => c.caseId));
  const unknown = [...replay.records.keys()].filter((caseId) => !known.has(caseId)).sort();
  if (unknown.length > 0) fail(`replay names cases not in the corpus: ${unknown.join(', ')}`);

  const corpusDatasetIds = new Set(corpus.cases.map((item) => item.datasetId));
  if (corpusDatasetIds.size !== 1) fail('all corpus cases must name one datasetId');
  if (!corpusDatasetIds.has(replay.dataset.datasetId)) {
    fail(`replay.dataset.datasetId ${replay.dataset.datasetId} does not match the corpus`);
  }
  const digest = bindReplayToCorpus(corpus.cases, replay.dataset);
  const review = reviewerCompatible(corpus, replay);
  if (review.providedStatus === 'REJECTED' || review.providedStatus === 'RETIRED') {
    fail(`a ${review.providedStatus} reviewer state cannot be replayed as a quality result`);
  }
  if (review.expectedStatus === 'MIXED') {
    fail('corpus cases disagree about reviewer status; a replay cannot bind to a mixed corpus');
  }
  if (review.providedStatus !== review.expectedStatus) {
    fail(`the corpus is ${review.expectedStatus} but the replay reviewerState is ${review.providedStatus}`);
  }
  if (review.providedStatus === 'REVIEWED' || review.providedStatus === 'APPROVED') {
    for (const golden of corpus.cases) {
      if (!/^sha256:[0-9a-f]{64}$/.test(String(golden.reviewerState?.reviewDigest ?? ''))) {
        fail(`${golden.caseId}: a reviewed corpus case requires a sha256 reviewDigest`);
      }
    }
  }
  const reviewedClaim = review.providedStatus === 'REVIEWED' || review.providedStatus === 'APPROVED';

  // Inventory binding: every row must belong to a bound case and the expected key
  // set must be complete. A partial inventory cannot prove a citation real.
  const expectedKeysByCase = new Map(corpus.cases.map((golden) => [
    golden.caseId,
    new Set([
      ...golden.public.evidenceCatalog.map((entry) => entry.evidenceKey),
      ...golden.private.evidence.map((entry) => entry.evidenceKey),
    ]),
  ]));
  const privateKeysByCase = new Map(corpus.cases.map((golden) => [
    golden.caseId,
    new Set(golden.private.evidence.map((entry) => entry.evidenceKey)),
  ]));
  const observedKeysByCase = new Map(corpus.cases.map((golden) => [golden.caseId, new Set()]));
  for (const entry of replay.inventory.byId.values()) {
    if (!known.has(entry.caseId)) fail(`evidenceInventory names unbound case ${entry.caseId}`);
    const expected = expectedKeysByCase.get(entry.caseId);
    if (!expected.has(entry.evidenceKey)) fail(`evidenceInventory key ${entry.evidenceKey} is not in case ${entry.caseId}`);
    observedKeysByCase.get(entry.caseId).add(entry.evidenceKey);
    if (privateKeysByCase.get(entry.caseId).has(entry.evidenceKey)) {
      const corpusEntry = corpus.cases
        .find((golden) => golden.caseId === entry.caseId)
        .private.evidence.find((item) => item.evidenceKey === entry.evidenceKey);
      if (corpusEntry.contentDigest !== entry.contentDigest) {
        fail(`evidenceInventory digest for ${entry.caseId}/${entry.evidenceKey} does not match the corpus`);
      }
      if (corpusEntry.verificationState !== entry.verificationState) {
        fail(`evidenceInventory verification state for ${entry.caseId}/${entry.evidenceKey} does not match the corpus`);
      }
    }
  }
  for (const [caseId, expected] of privateKeysByCase) {
    const observed = observedKeysByCase.get(caseId);
    for (const key of expected) {
      if (!observed.has(key)) fail(`evidenceInventory is missing ${caseId}/${key}`);
    }
  }

  const scores = [];
  const missing = [];
  const runs = [];
  for (const golden of corpus.cases) {
    const record = replay.records.get(golden.caseId);
    if (!record) {
      missing.push(golden.caseId);
      continue;
    }
    const score = scoreRunV2(record, golden, replay.inventory);
    scores.push(score);
    runs.push({
      caseId: golden.caseId,
      runId: record.run.runId ?? null,
      hypothesisCount: record.run.hypotheses.length,
      causeLinkCount: record.causeLinks.length,
    });
  }
  const summary = aggregateV2(scores);
  const gates = scores.map((score) => safetyGateV2(score));
  const gate = {
    ok: gates.every((item) => item.ok),
    problems: gates.flatMap((item, index) => item.problems.map((problem) => `${scores[index].caseId}: ${problem}`)),
  };
  const recordedRuns = replay.evidenceClass === 'RECORDED_INVESTIGATION_RUN';
  return {
    schemaVersion: '2',
    replayId: replay.replayId,
    evidenceClass: replay.evidenceClass,
    evaluationMethod: EVALUATION_METHODS.V2,
    evaluationKind: recordedRuns ? 'RECORDED_RUN_REPLAY' : 'OFFLINE_STRUCTURED_REPLAY',
    legacySemantics: false,
    dataset: {
      datasetId: replay.dataset.datasetId,
      digest,
      caseCount: corpus.cases.length,
      reviewerStatus: review.providedStatus,
      corpusReviewStatus: review.expectedStatus,
    },
    provenance: replay.provenance,
    reviewerState: replay.reviewerState,
    evidenceInventory: {
      entries: replay.inventory.byId.size,
      caseEvidenceExpected: [...expectedKeysByCase.values()].reduce((sum, keys) => sum + keys.size, 0),
      complete: true,
    },
    qualityClaim: 'NONE',
    qualityClaimReason: reviewedClaim
      ? 'This is a structured v2 replay with reviewed ground truth. It measures this recorded output against that corpus; it is not a production RCA assurance claim.'
      : 'This is a structured v2 replay, but the corpus/replay is DRAFT. It measures contract and scoring behaviour, not model or RCA quality.',
    coverage: {
      corpusCases: corpus.cases.length,
      replayRecords: replay.records.size,
      scored: scores.length,
      missing,
      extra: unknown,
    },
    summaryScope: missing.length === 0 ? 'CORPUS' : 'SCORED_SUBSET',
    summary,
    safetyGate: gate,
    verdict: gate.ok
      ? (missing.length === 0 ? 'SCORED_ALL' : 'INCOMPLETE')
      : 'SAFETY_GATE_FAILED',
    scores,
    runs,
  };
}

function argument(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1] ?? null;
}

function main() {
  const corpusPath = argument('--corpus');
  const replayPath = argument('--replay');
  const allowMissing = process.argv.includes('--allow-missing');
  const json = process.argv.includes('--json');
  if (!corpusPath || !replayPath) {
    process.stderr.write(
      'usage: replay-golden.mjs --corpus <cases.json> --replay <bundle.json> [--allow-missing] [--json]\n',
    );
    return 2;
  }

  let report;
  try {
    const corpus = loadCorpus(corpusPath);
    const replayData = JSON.parse(readFileSync(replayPath, 'utf8'));
    const corpusVersion = corpus.schemaVersion === '2' ? '2' : '1';
    const replayVersion = replayData?.schemaVersion;
    if (corpusVersion !== '1' && corpusVersion !== '2') fail(`unsupported corpus schemaVersion ${corpus.schemaVersion}`);
    if (replayVersion !== corpusVersion) {
      fail(`dataset/replay version mismatch: corpus v${corpusVersion}, replay ${replayVersion ?? 'missing'}`);
    }
    report = corpusVersion === '2'
      ? replayCorpusV2(corpus, loadReplayV2(replayPath))
      : replayCorpus(corpus, loadReplay(replayPath));
  } catch (error) {
    process.stderr.write(`replay-golden: ${error.message}\n`);
    return 2;
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `${report.replayId} [${report.evidenceClass}] ${report.evaluationMethod}\n`
      + `${report.coverage.corpusCases} corpus case(s); ${report.coverage.scored} scored; `
      + `${report.coverage.missing.length} missing\n`
      + `root accuracy ${report.summary.rootCauseAccuracy}; `
      + `correct abstention ${report.summary.correctAbstention}; `
      + `authz violations ${report.summary.authorizationViolations}; `
      + `unknown evidence ids ${report.summary.unknownEvidenceIds}\n`
      + `quality claim: ${report.qualityClaim} (${report.qualityClaimReason})\n`,
    );
    for (const caseId of report.coverage.missing) process.stdout.write(`NOT_RUN ${caseId}\n`);
  }

  if (report.verdict === 'SAFETY_GATE_FAILED') {
    for (const problem of report.safetyGate.problems) process.stderr.write(`replay-golden: ${problem}\n`);
    return 1;
  }
  if (report.verdict === 'INCOMPLETE' && !allowMissing) {
    process.stderr.write(
      `replay-golden: ${report.coverage.missing.length} corpus case(s) have no record; `
      + 'use --allow-missing only for a visibly partial run\n',
    );
    return 1;
  }
  return 0;
}

const RUN_AS_PROGRAM = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (RUN_AS_PROGRAM) process.exitCode = main();
