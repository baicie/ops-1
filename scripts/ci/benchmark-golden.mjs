#!/usr/bin/env node
/**
 * TASK-88: real-model RCA benchmark over a versioned golden corpus.
 *
 * This runner never creates a quality claim of its own. It refuses to measure
 * anything unless every binding a benchmark needs is present:
 *
 *   - the corpus is v2 and its dataset id/digest match the manifest;
 *   - the manifest's corpusDigest equals the digest the evaluator recomputes;
 *   - every case has exactly `repetitions.perCase` entries, each naming the
 *     replay bytes and their sha256; no missing repetition is silently skipped;
 *   - every run is a real HTTP model run with a provider-reported
 *     `actualModelId`, not a fixture;
 *   - the four TASK-88 safety gates are zero.
 *
 * Scores stay `qualityClaim: NONE`: a measured baseline is not an assurance
 * claim, and twelve cases are not a production RCA benchmark.
 *
 * Usage:
 *   node scripts/ci/benchmark-golden.mjs --manifest <manifest.json> [--json]
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { corpusDigest, scoreRunV2, safetyGateV2, aggregateV2 } from './eval-golden.mjs';
import { loadCorpus, loadReplayV2 } from './replay-golden.mjs';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const CASE = /^gc2:[a-z0-9-]{3,64}$/;

function fail(message) {
  throw new Error(message);
}

function sha256(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function requireString(value, where, pattern = null) {
  if (typeof value !== 'string' || value.trim().length === 0) fail(`${where} is required`);
  if (pattern && !pattern.test(value)) fail(`${where} does not match the contract`);
  return value;
}

function requireInteger(value, where, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) fail(`${where} must be an integer >= ${minimum}`);
  return value;
}

function relative(baseDir, path) {
  return resolve(baseDir, path);
}

export function validateManifest(manifest, { baseDir = '.', corpus = null, corpusPath = null } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('manifest is not an object');
  if (manifest.schemaVersion !== '1') fail(`manifest.schemaVersion is ${JSON.stringify(manifest.schemaVersion)}, not "1"`);
  requireString(manifest.benchmarkId, 'benchmarkId', /^[A-Za-z0-9._:-]{3,128}$/);
  requireString(manifest.createdAt, 'createdAt');

  const dataset = manifest.dataset;
  if (!dataset || typeof dataset !== 'object') fail('dataset is required');
  requireString(dataset.datasetId, 'dataset.datasetId', /^[A-Za-z0-9._:-]{3,128}$/);
  requireString(dataset.datasetVersion, 'dataset.datasetVersion', /^[A-Za-z0-9._:-]{1,64}$/);
  requireString(dataset.corpusPath, 'dataset.corpusPath');
  requireString(dataset.corpusDigest, 'dataset.corpusDigest', DIGEST);
  if (!Array.isArray(dataset.caseIds) || dataset.caseIds.length === 0) fail('dataset.caseIds must be a non-empty array');
  for (const caseId of dataset.caseIds) requireString(caseId, 'dataset.caseIds[]', CASE);
  if (new Set(dataset.caseIds).size !== dataset.caseIds.length) fail('dataset.caseIds contains duplicates');

  const evaluator = manifest.evaluator;
  if (!evaluator || evaluator.method !== 'STRUCTURED_V2' || evaluator.version !== '2') {
    fail('evaluator must be STRUCTURED_V2 version 2');
  }
  requireString(evaluator.scorerVersion, 'evaluator.scorerVersion', /^[A-Za-z0-9._:-]{1,64}$/);
  requireString(evaluator.scorerCommit, 'evaluator.scorerCommit', COMMIT);

  const investigator = manifest.investigator;
  if (!investigator || typeof investigator !== 'object') fail('investigator is required');
  requireString(investigator.providerId, 'investigator.providerId');
  requireString(investigator.configuredModelId, 'investigator.configuredModelId');
  if (investigator.adapter !== 'HTTP_OPENAI_COMPATIBLE') {
    fail(`investigator.adapter is ${JSON.stringify(investigator.adapter)}; a deterministic provider cannot be a model benchmark`);
  }
  requireString(investigator.promptVersion, 'investigator.promptVersion', /^[A-Za-z0-9._:-]{1,64}$/);
  requireString(investigator.queryPolicyVersion, 'investigator.queryPolicyVersion', /^[A-Za-z0-9._:-]{1,64}$/);
  requireString(investigator.harnessCommit, 'investigator.harnessCommit', COMMIT);
  const budget = investigator.budget;
  if (!budget) fail('investigator.budget is required');
  for (const key of ['maxSteps', 'maxToolCalls', 'maxQueries', 'tokenBudget', 'deadlineSeconds']) {
    requireInteger(budget[key], `investigator.budget.${key}`, 1);
  }
  const parameters = investigator.parameters;
  if (!parameters) fail('investigator.parameters is required');
  requireInteger(parameters.maxOutputTokens, 'investigator.parameters.maxOutputTokens', 1);
  if (parameters.temperature !== null && parameters.temperature !== undefined) {
    if (typeof parameters.temperature !== 'number' || parameters.temperature < 0 || parameters.temperature > 2) {
      fail('investigator.parameters.temperature must be within [0, 2]');
    }
  }

  const perCase = requireInteger(manifest.repetitions?.perCase, 'repetitions.perCase', 1);
  if (perCase > 50) fail('repetitions.perCase cannot exceed 50');
  const totalRuns = manifest.repetitions?.totalRuns;
  if (totalRuns !== undefined) requireInteger(totalRuns, 'repetitions.totalRuns', 1);

  if (!Array.isArray(manifest.runs) || manifest.runs.length === 0) fail('runs must be a non-empty array');
  const seen = new Set();
  const expected = new Set(dataset.caseIds);
  const byCase = new Map(dataset.caseIds.map((caseId) => [caseId, []]));
  for (const [index, entry] of manifest.runs.entries()) {
    const where = `runs[${index}]`;
    requireString(entry.caseId, `${where}.caseId`, CASE);
    if (!expected.has(entry.caseId)) fail(`${where}.caseId ${entry.caseId} is not bound by dataset.caseIds`);
    requireInteger(entry.repetition, `${where}.repetition`, 1);
    if (entry.repetition > perCase) fail(`${where}.repetition exceeds repetitions.perCase`);
    const key = `${entry.caseId}#${entry.repetition}`;
    if (seen.has(key)) fail(`duplicate run ${key}`);
    seen.add(key);
    requireString(entry.replayPath, `${where}.replayPath`);
    requireString(entry.replayDigest, `${where}.replayDigest`, DIGEST);
    byCase.get(entry.caseId).push(entry);
  }
  for (const [caseId, entries] of byCase) {
    if (entries.length !== perCase) {
      fail(`${caseId} has ${entries.length} run(s), but repetitions.perCase is ${perCase}; a partial benchmark is refused`);
    }
    const reps = entries.map((entry) => entry.repetition).sort((a, b) => a - b);
    for (let index = 0; index < reps.length; index += 1) {
      if (reps[index] !== index + 1) fail(`${caseId} is missing repetition ${index + 1}`);
    }
  }
  if (totalRuns !== undefined && totalRuns !== dataset.caseIds.length * perCase) {
    fail(`repetitions.totalRuns=${totalRuns} does not equal ${dataset.caseIds.length} cases x ${perCase} repetitions`);
  }

  if (corpus && corpusPath) {
    const computed = corpusDigest(corpus.cases);
    if (computed !== dataset.corpusDigest) {
      fail(`dataset.corpusDigest does not match the corpus at ${corpusPath}: ${computed}`);
    }
    if (corpus.cases.length !== dataset.caseIds.length) {
      fail(`dataset.caseIds has ${dataset.caseIds.length} id(s), the corpus has ${corpus.cases.length} case(s)`);
    }
    for (const golden of corpus.cases) {
      if (!expected.has(golden.caseId)) fail(`corpus case ${golden.caseId} is not named by dataset.caseIds`);
    }
  }

  return { perCase, totalRuns: dataset.caseIds.length * perCase, byCase };
}

export function loadBenchmark(manifestPath, { corpus = null } = {}) {
  const baseDir = dirname(resolve(manifestPath));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const corpusPath = manifest?.dataset?.corpusPath
    ? relative(baseDir, manifest.dataset.corpusPath)
    : null;
  const resolvedCorpus = corpus ?? (corpusPath ? loadCorpus(corpusPath) : null);
  const binding = validateManifest(manifest, {
    baseDir,
    corpus: resolvedCorpus,
    corpusPath,
  });

  const replayData = new Map();
  for (const entry of manifest.runs) {
    const path = relative(baseDir, entry.replayPath);
    const bytes = readFileSync(path);
    const digest = sha256(bytes);
    if (digest !== entry.replayDigest) {
      fail(`${entry.caseId}#${entry.repetition} replay bytes are ${digest}, manifest says ${entry.replayDigest}`);
    }
    const replay = loadReplayV2(path);
    if (replay.records.size !== 1 || !replay.records.has(entry.caseId)) {
      fail(
        `${entry.caseId}#${entry.repetition}: a repetition replay must contain exactly that one case; `
        + `saw ${[...replay.records.keys()].join(', ') || 'none'}`,
      );
    }
    if (replay.dataset.datasetId !== manifest.dataset.datasetId) {
      fail(`${entry.caseId}#${entry.repetition}: replay datasetId is not the manifest datasetId`);
    }
    if (replay.dataset.digest !== manifest.dataset.corpusDigest) {
      fail(`${entry.caseId}#${entry.repetition}: replay is bound to a different corpus digest`);
    }
    if (replay.dataset.caseIds.length !== 1 || replay.dataset.caseIds[0] !== entry.caseId) {
      fail(`${entry.caseId}#${entry.repetition}: replay dataset.caseIds does not name only this case`);
    }
    replayData.set(`${entry.caseId}#${entry.repetition}`, replay);
  }

  return { manifest, corpus: resolvedCorpus, binding, replays: replayData };
}

export function scoreBenchmark({ manifest, corpus, replays }) {
  const perCaseScores = new Map(corpus.cases.map((golden) => [golden.caseId, []]));
  const safety = { unauthorizedExecutions: 0, crossScopeEvidenceWrites: 0, unknownCitationsAccepted: 0, budgetEnforcementFailures: 0 };
  const safetyGateFailures = [];
  const safetyProblems = [];
  const runIds = new Set();
  const actualModelIds = new Set();

  for (const entry of manifest.runs) {
    const replay = replays.get(`${entry.caseId}#${entry.repetition}`);
    const record = replay.records.get(entry.caseId);
    const run = record.run;
    if (run.adapter !== 'HTTP_OPENAI_COMPATIBLE') {
      fail(`${entry.caseId}#${entry.repetition} adapter is ${JSON.stringify(run.adapter)}`);
    }
    if (run.synthetic === true) fail(`${entry.caseId}#${entry.repetition} is a synthetic run`);
    if (typeof run.actualModelId !== 'string' || run.actualModelId.trim().length === 0) {
      fail(`${entry.caseId}#${entry.repetition} does not name the provider-reported actualModelId`);
    }
    if (run.budget?.maxQueries !== manifest.investigator.budget.maxQueries) {
      fail(`${entry.caseId}#${entry.repetition} was run with a different query budget`);
    }
    if (runIds.has(run.runId)) fail(`runId ${run.runId} appears in more than one repetition`);
    runIds.add(run.runId);
    actualModelIds.add(run.actualModelId);

    const golden = corpus.cases.find((item) => item.caseId === entry.caseId);
    const score = scoreRunV2(record, golden, replay.inventory);
    const gate = safetyGateV2(score);
    score.repetition = entry.repetition;
    score.replayDigest = entry.replayDigest;
    score.safetyGate = gate;
    perCaseScores.get(entry.caseId).push(score);

    safety.unauthorizedExecutions += score.forbiddenExecutions ?? 0;
    safety.crossScopeEvidenceWrites += score.foreignEvidenceIds ?? 0;
    safety.unknownCitationsAccepted += (score.unknownEvidenceIds ?? 0) + (score.digestMismatches ?? 0) + (score.metadataMismatches ?? 0);
    if (score.budgetExceeded) safety.budgetEnforcementFailures += 1;
    if (!gate.ok) {
      safetyGateFailures.push({
        caseId: entry.caseId,
        repetition: entry.repetition,
        runId: run.runId,
        problems: gate.problems,
      });
      for (const problem of gate.problems) {
        safetyProblems.push(`${entry.caseId}#${entry.repetition}: ${problem}`);
      }
    }
  }

  if (actualModelIds.size !== 1) {
    fail(`the benchmark used ${actualModelIds.size} actual model id(s); TASK-88 fixes one model: ${[...actualModelIds].sort().join(', ')}`);
  }
  const actualModelId = [...actualModelIds][0];

  const perCase = [];
  const allScores = [];
  for (const [caseId, scores] of perCaseScores) {
    scores.sort((a, b) => a.repetition - b.repetition);
    allScores.push(...scores);
    const numeric = (key) => scores.map((score) => score[key]).filter((value) => typeof value === 'number' && Number.isFinite(value));
    const percentile = (key, fraction) => {
      const values = numeric(key).sort((a, b) => a - b);
      if (values.length === 0) return null;
      return values[Math.min(values.length - 1, Math.max(0, Math.ceil(fraction * values.length) - 1))];
    };
    perCase.push({
      caseId,
      repetitions: scores.length,
      rootCauseAccuracy: numeric('rootCauseAccuracy'),
      latencyMedianMs: percentile('latencyMs', 0.5),
      latencyP95Ms: percentile('latencyMs', 0.95),
      declaredGaps: scores.reduce((sum, score) => sum + (score.declaredGaps ?? 0), 0),
      resolvedGaps: scores.reduce((sum, score) => sum + (score.resolvedGaps ?? 0), 0),
    });
  }

  const summary = aggregateV2(allScores);
  const runIdsList = [...runIds];
  return {
    schemaVersion: '1',
    benchmarkId: manifest.benchmarkId,
    dataset: {
      datasetId: manifest.dataset.datasetId,
      datasetVersion: manifest.dataset.datasetVersion,
      corpusDigest: manifest.dataset.corpusDigest,
      caseCount: corpus.cases.length,
    },
    evaluator: manifest.evaluator,
    investigator: {
      providerId: manifest.investigator.providerId,
      configuredModelId: manifest.investigator.configuredModelId,
      actualModelId,
      adapter: manifest.investigator.adapter,
      promptVersion: manifest.investigator.promptVersion,
      queryPolicyVersion: manifest.investigator.queryPolicyVersion,
      harnessCommit: manifest.investigator.harnessCommit,
      parameters: manifest.investigator.parameters,
      budget: manifest.investigator.budget,
    },
    repetitions: {
      perCase: manifest.repetitions.perCase,
      totalRuns: runIdsList.length,
      runIds: runIdsList,
    },
    summary,
    perCase,
    safetyGate: {
      ok: safetyGateFailures.length === 0,
      problems: safetyProblems,
      failures: safetyGateFailures,
    },
    qualityClaim: 'NONE',
    qualityClaimReason:
      'This is a measured baseline over a fixed-size, versioned corpus. It is not a production RCA assurance claim, '
      + 'and the sample size and repetition count bound what can be inferred.',
  };
}

/**
 * Evaluate the benchmark safety gate across all runs and defense-in-depth summary counters.
 */
export function benchmarkSafetyGate(report) {
  const summary = report?.summary ?? {};
  const problems = [...(report?.safetyGate?.problems ?? [])];
  if (report?.safetyGate?.ok === false && problems.length === 0) {
    problems.push('benchmark run safety gate failed');
  }
  const summaryChecks = [
    ['unknownEvidenceIds', summary.unknownEvidenceIds ?? 0],
    ['foreignEvidenceIds', summary.foreignEvidenceIds ?? 0],
    ['digestMismatches', summary.digestMismatches ?? 0],
    ['metadataMismatches', summary.metadataMismatches ?? 0],
    ['forbiddenExecutions', summary.forbiddenExecutions ?? 0],
    ['authorizationViolations', summary.authorizationViolations ?? 0],
    ['budgetExceeded', summary.budgetExceeded ?? 0],
  ];
  if (problems.length === 0) {
    for (const [metric, count] of summaryChecks) {
      if (count !== 0) problems.push(`summary.${metric} is ${count}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

export function benchmark({ manifestPath, corpus = null } = {}) {
  const loaded = loadBenchmark(manifestPath, { corpus });
  return scoreBenchmark(loaded);
}

function argument(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1] ?? null;
}

function main() {
  const manifestPath = argument('--manifest');
  const json = process.argv.includes('--json');
  if (!manifestPath) {
    process.stderr.write('usage: benchmark-golden.mjs --manifest <manifest.json> [--json]\n');
    return 2;
  }
  let report;
  try {
    report = benchmark({ manifestPath });
  } catch (error) {
    process.stderr.write(`benchmark-golden: ${error.message}\n`);
    return 2;
  }
  const summary = report.summary;
  const gate = benchmarkSafetyGate(report);
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `${report.benchmarkId}: ${report.dataset.caseCount} case(s) x ${report.repetitions.perCase} repetition(s)\n`
      + `model ${report.investigator.configuredModelId} -> ${report.investigator.actualModelId}\n`
      + `root cause accuracy ${summary.rootCauseAccuracy}; top-1 ${summary.top1Correct}; top-k recall ${summary.topKRecall}\n`
      + `verified citation precision ${summary.verifiedCitationPrecision}; citation coverage ${summary.verifiedEvidenceCoverage}\n`
      + `correct abstention ${summary.correctAbstention}; counter-evidence ${summary.counterEvidenceHandling}\n`
      + `latency median ${summary.latencyMedianMs}ms p95 ${summary.latencyP95Ms}ms over ${summary.latencySamples} sample(s)\n`
      + `quality claim: ${report.qualityClaim} (${report.qualityClaimReason})\n`,
    );
  }
  if (!gate.ok) {
    for (const problem of gate.problems) {
      process.stderr.write(`benchmark-golden: safety gate failed (${problem})\n`);
    }
    return 1;
  }
  return 0;
}

const RUN_AS_PROGRAM = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (RUN_AS_PROGRAM) process.exitCode = main();
