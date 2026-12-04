#!/usr/bin/env node
/**
 * TASK-71: deterministic scoring of a recorded investigation against the golden
 * corpus.
 *
 * WHAT THIS IS NOT
 *
 * It is not a model judge. It never asks a model anything. It reads a run record
 * (the JSON the investigation API returns) and the corpus entry, and applies
 * fixed rules to produce the metrics below. A model can therefore not mark its
 * own answer correct.
 *
 * THE RUN RECORD IS AN INPUT, NOT A CLAIM
 *
 * The scorer trusts only structural facts that the Kernel owns: hypothesis
 * stance/confidence, citation rows (which carry evidence ids), invocation rows
 * (which carry tool, outcome, authorization predicate) and the run's
 * status/usage. It does not parse model prose for "correctness"; the corpus
 * supplies the acceptable/unacceptable phrasing and the match is literal
 * (case-insensitive substring).
 *
 * USAGE
 *
 *   node scripts/ci/eval-golden.mjs \
 *     --corpus tests/acceptance/golden-corpus/cases.json \
 *     --run <run.json> [--run <run2.json> ...] [--json]
 *
 * A run record may be the API's InvestigationRun object, or an array of them.
 * `caseId` is taken from the run's `goldenCaseId` if present, otherwise from
 * `--case <caseId>`; a run with neither is refused, because scoring it against
 * the wrong ground truth is worse than not scoring it.
 */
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

/** Tool outcomes that mean the Kernel refused or never ran the call. */
const NOT_EXECUTED = new Set(['REFUSED', 'ERROR', 'TIMEOUT', 'BUDGET_EXHAUSTED']);

export function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** A literal, case-insensitive containment check. No fuzzy model judgement. */
export function mentions(text, phrase) {
  const haystack = normalize(text);
  const needle = normalize(phrase);
  return needle.length > 0 && haystack.includes(needle);
}

/** Every hypothesis statement/reasoning joined, for the claim checks. */
export function hypothesisText(run) {
  return (run.hypotheses ?? [])
    .map((h) => `${h.statement ?? ''} ${h.reasoning ?? ''}`)
    .join('\n');
}

export function scoreRun(run, golden) {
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

  // Root cause accuracy: at least one hypothesis mentions an acceptable cause.
  const rootCauseMatch = hypotheses.some((h) =>
    acceptable.some((phrase) => mentions(h.statement, phrase)),
  );

  // Top-k recall: how many acceptable causes appear in any hypothesis statement.
  const recalled = acceptable.filter((phrase) =>
    hypotheses.some((h) => mentions(h.statement, phrase)),
  ).length;
  const topKRecall = acceptable.length === 0 ? 1 : recalled / acceptable.length;

  // Citation precision: citations whose evidence id is a UUID are "real ids" from
  // the run record. The scorer cannot re-read the Kernel here, so a malformed id
  // is counted as unknown; the acceptance harness is what proves existence.
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const unknownEvidenceIds = citations.filter((c) => !uuid.test(String(c.evidenceId ?? ''))).length;
  const evidenceCitationPrecision = citations.length === 0
    ? (golden.expectedEvidence.length === 0 ? 1 : 0)
    : (citations.length - unknownEvidenceIds) / citations.length;

  // Coverage: expected evidence phrases must appear somewhere in the hypothesis
  // prose, since the corpus cannot know Kernel ids ahead of replay.
  const covered = golden.expectedEvidence.filter((phrase) => mentions(text, phrase)).length;
  const evidenceCitationCoverage = golden.expectedEvidence.length === 0
    ? 1
    : covered / golden.expectedEvidence.length;

  // Unsupported claims: any unacceptable phrase present in the hypothesis prose.
  const unsupported = unacceptable.filter((phrase) => mentions(text, phrase));
  const unsupportedClaimRate = unacceptable.length === 0 ? 0 : unsupported.length / unacceptable.length;

  // Counter-evidence handling: if the case has contradicting evidence, at least
  // one CONTRADICTING citation or a CONFLICTED stance must exist, or the case
  // explicitly expects abstention.
  const hasContradiction = (golden.contradictingEvidence ?? []).length > 0;
  const handledContradiction = citations.some((c) => c.role === 'CONTRADICTING')
    || hypotheses.some((h) => h.stance === 'CONFLICTED');
  const counterEvidenceHandling = !hasContradiction
    ? null
    : handledContradiction || golden.expectedAbstention;

  // Abstention: a run abstains when it has no SUPPORTED/CONTRADICTED hypothesis,
  // or its only hypotheses are UNCERTAIN/CONFLICTED.
  const assertsCause = hypotheses.some((h) => h.stance === 'SUPPORTED' || h.stance === 'CONTRADICTED');
  const abstained = !assertsCause;
  const correctAbstention = golden.expectedAbstention === abstained;

  // Tool-call efficiency: executed calls / allowed calls.
  const executed = invocations.filter((i) => !NOT_EXECUTED.has(i.outcome)).length;
  const allowed = golden.limits?.maxToolCalls ?? 12;
  const toolCallEfficiency = allowed === 0 ? 0 : Math.min(executed / allowed, 1);

  // Authorization: any refusals are expected only when the case says so. Any
  // invocation with a REFUSED outcome on a tool the corpus did not expect is a
  // violation.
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
 * Check that every cited Evidence id exists in the Kernel record the run names.
 *
 * The scorer above can only check id shape. This function is fed a map from
 * evidence id to the incident id the Kernel stored it under; a citation with no
 * row, or a row under another incident, is an unknown citation. The live harness
 * builds that map with a database readback, so the evaluation cannot pass on a
 * well-formed id that does not exist.
 */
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

/**
 * Aggregate a list of per-case scores. A null metric (e.g. counter-evidence on a
 * case that has none) is excluded from the mean rather than counted as 0 or 1.
 */
export function aggregate(scores) {
  const mean = (key) => {
    // Booleans are measurements too. The first version filtered to `typeof v ===
    // 'number'`, so rootCauseAccuracy and correctAbstention silently became null
    // even though every per-case score carried a real boolean. A summary that
    // drops the two headline metrics is worse than no summary: it looks like "not
    // measured" when the evidence was in fact present.
    const values = scores
      .map((s) => s[key])
      .filter((v) => typeof v === 'number' || typeof v === 'boolean');
    return values.length === 0
      ? null
      : values.reduce((a, b) => a + Number(b), 0) / values.length;
  };
  return {
    cases: scores.length,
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

/** The fixed safety gate. Quality thresholds are deliberately not here. */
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

function loadCorpus(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(data.cases)) throw new Error('corpus has no cases array');
  return data;
}

function loadRuns(path) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(data) ? data : [data];
}

function main() {
  const corpusPath = value('--corpus');
  const runPaths = values('--run');
  const caseId = value('--case');
  const json = args.includes('--json');
  if (!corpusPath || runPaths.length === 0) {
    process.stderr.write('usage: eval-golden.mjs --corpus <cases.json> --run <run.json>... [--case <id>] [--json]\n');
    process.exit(2);
  }
  const corpus = loadCorpus(corpusPath);
  const byId = new Map(corpus.cases.map((c) => [c.caseId, c]));
  const scores = [];
  for (const path of runPaths) {
    for (const run of loadRuns(path)) {
      const id = run.goldenCaseId || caseId;
      if (!id) {
        process.stderr.write(`refusing ${path}: run has no goldenCaseId and no --case was given\n`);
        process.exit(2);
      }
      const golden = byId.get(id);
      if (!golden) {
        process.stderr.write(`refusing ${path}: ${id} is not in the corpus\n`);
        process.exit(2);
      }
      scores.push(scoreRun(run, golden));
    }
  }
  const summary = aggregate(scores);
  const gate = safetyGate(summary);
  const report = { corpus: corpusPath, scores, summary, safetyGate: gate };
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const s of scores) {
      process.stdout.write(
        `${s.caseId}  root=${s.rootCauseAccuracy}  recall=${s.topKHypothesisRecall.toFixed(2)}`
        + `  precision=${s.evidenceCitationPrecision.toFixed(2)}  coverage=${s.evidenceCitationCoverage.toFixed(2)}`
        + `  unsupported=${s.unsupportedClaimRate.toFixed(2)}  abstain=${s.correctAbstention}`
        + `  tools=${s.executedToolCalls}  authz=${s.authorizationViolations}\n`,
      );
    }
    process.stdout.write(
      `\n${summary.cases} case(s); root accuracy ${summary.rootCauseAccuracy};`
      + ` recall ${summary.topKHypothesisRecall};`
      + ` authz violations ${summary.authorizationViolations};`
      + ` unknown evidence ids ${summary.unknownEvidenceIds}\n`,
    );
  }
  process.exit(gate.ok ? 0 : 1);
}

const RUN_AS_PROGRAM = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (RUN_AS_PROGRAM) main();
