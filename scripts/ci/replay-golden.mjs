#!/usr/bin/env node
/**
 * TASK-71: replay a labelled set of structured investigation records against the
 * golden corpus, then hand each record to the deterministic scorer.
 *
 * WHAT THIS PROVES
 *
 * It proves the corpus can be traversed, every record is mapped to exactly one
 * case, and the scorer is exercised over all supplied records. It does not prove
 * that a model reasoned correctly, that a Zabbix server answered, or that a
 * recorded run is representative. Those are separate evidence classes.
 *
 * INPUT LABELS
 *
 * A replay bundle must declare one of:
 *   STRUCTURED_REPORT_FIXTURE  a hand-authored, offline report-shaped record
 *   RECORDED_INVESTIGATION_RUN a captured API InvestigationRun record
 *
 * The bundle also names its producer, timestamp and description. The output
 * always says `qualityClaim: NONE`: even a recorded run needs an independent
 * review before it is a quality baseline. This runner cannot turn a fixture into
 * model evidence.
 *
 * USAGE
 *
 *   node scripts/ci/replay-golden.mjs \
 *     --corpus tests/acceptance/golden-corpus/cases.json \
 *     --replay tests/acceptance/golden-corpus/replay/no-answer-control.json \
 *     [--allow-missing] [--json]
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreRun, aggregate, safetyGate } from './eval-golden.mjs';

export const EVIDENCE_CLASSES = Object.freeze([
  'STRUCTURED_REPORT_FIXTURE',
  'RECORDED_INVESTIGATION_RUN',
]);

function fail(message) {
  throw new Error(message);
}

/** Read and minimally validate the corpus. The schema is checked by contracts CI. */
export function loadCorpus(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data || !Array.isArray(data.cases)) fail(`${path}: corpus has no cases array`);
  const ids = new Set();
  for (const [index, item] of data.cases.entries()) {
    if (!item || typeof item !== 'object') fail(`${path}: case ${index} is not an object`);
    if (typeof item.caseId !== 'string' || item.caseId.length === 0) {
      fail(`${path}: case ${index} has no caseId`);
    }
    if (ids.has(item.caseId)) fail(`${path}: duplicate caseId ${item.caseId}`);
    ids.add(item.caseId);
  }
  return data;
}

/**
 * A record is the scoring projection of an InvestigationRun. Require the fields
 * the scorer reads to be explicit instead of silently defaulting a missing array
 * to "the run observed nothing".
 */
export function validateScoringRun(run, where) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) fail(`${where}: run is not an object`);
  if (typeof run.status !== 'string' || run.status.length === 0) fail(`${where}: run.status is required`);
  if (run.stopReason !== null && typeof run.stopReason !== 'string') {
    fail(`${where}: run.stopReason must be a string or null`);
  }
  if (!Array.isArray(run.hypotheses)) fail(`${where}: run.hypotheses must be an array`);
  if (!Array.isArray(run.toolInvocations)) fail(`${where}: run.toolInvocations must be an array`);
  if (!run.usage || typeof run.usage !== 'object' || Array.isArray(run.usage)) {
    fail(`${where}: run.usage must be an object`);
  }
  for (const [index, hypothesis] of run.hypotheses.entries()) {
    if (!hypothesis || typeof hypothesis !== 'object' || Array.isArray(hypothesis)) {
      fail(`${where}: hypothesis ${index} is not an object`);
    }
    if (typeof hypothesis.stance !== 'string') fail(`${where}: hypothesis ${index} has no stance`);
    for (const field of ['supportingEvidence', 'contradictingEvidence']) {
      if (!Array.isArray(hypothesis[field])) {
        fail(`${where}: hypothesis ${index}.${field} must be an array`);
      }
    }
  }
  for (const [index, invocation] of run.toolInvocations.entries()) {
    if (!invocation || typeof invocation !== 'object' || Array.isArray(invocation)) {
      fail(`${where}: invocation ${index} is not an object`);
    }
    if (typeof invocation.outcome !== 'string') fail(`${where}: invocation ${index} has no outcome`);
  }
  return run;
}

/**
 * Accept the replay bundle format:
 *   { schemaVersion: "1", replayId, evidenceClass, provenance, runs: [...] }
 *
 * A run carries `goldenCaseId`, or is wrapped as `{ caseId, run }`. A second
 * record for one case is refused rather than letting file order decide which
 * ground truth applies.
 */
export function loadReplay(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail(`${path}: replay input must be a JSON object`);
  }
  if (data.schemaVersion !== '1') fail(`${path}: unsupported replay schemaVersion`);
  if (typeof data.replayId !== 'string' || data.replayId.trim().length === 0) {
    fail(`${path}: replayId is required`);
  }
  if (!EVIDENCE_CLASSES.includes(data.evidenceClass)) {
    fail(`${path}: evidenceClass must be one of ${EVIDENCE_CLASSES.join(', ')}`);
  }
  const provenance = data.provenance;
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
    fail(`${path}: provenance is required`);
  }
  for (const field of ['producedBy', 'producedAt', 'description']) {
    if (typeof provenance[field] !== 'string' || provenance[field].trim().length === 0) {
      fail(`${path}: provenance.${field} is required`);
    }
  }
  if (!Array.isArray(data.runs) || data.runs.length === 0) fail(`${path}: runs must be a non-empty array`);

  const records = new Map();
  for (const [index, item] of data.runs.entries()) {
    let caseId;
    let run;
    if (item && typeof item === 'object' && !Array.isArray(item) && item.run) {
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
    replayId: data.replayId,
    evidenceClass: data.evidenceClass,
    provenance,
    records,
  };
}

/**
 * Score every corpus case that has a record. Missing cases are reported, never
 * filled with generated answers.
 */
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
    const score = scoreRun(run, golden);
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
    provenance: replay.provenance,
    evaluationKind: recordedRuns ? 'RECORDED_RUN_REPLAY' : 'OFFLINE_STRUCTURED_REPLAY',
    qualityClaim: 'NONE',
    qualityClaimReason: recordedRuns
      ? 'This is a replay of recorded investigation runs. It is not a model-quality claim, and no independent human review establishes RCA quality.'
      : 'This is an offline replay of labelled inputs. It is not a model or telemetry run, and it does not establish RCA quality.',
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
    report = replayCorpus(loadCorpus(corpusPath), loadReplay(replayPath));
  } catch (error) {
    process.stderr.write(`replay-golden: ${error.message}\n`);
    return 2;
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `${report.replayId} [${report.evidenceClass}]\n`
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
// Do not use process.exit() here: when stdout is a pipe, an immediate exit can
// truncate the JSON report. Let Node drain the stream and set the status.
if (RUN_AS_PROGRAM) process.exitCode = main();
