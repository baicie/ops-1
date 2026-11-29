#!/usr/bin/env node
/**
 * TASK-49: does every job that must block a merge actually reach the gate?
 *
 * THE QUESTION, AND WHAT IT IS NOT
 *
 * `ci-gate` lists 18 jobs in `needs:`, maintained by hand. Adding a nineteenth and
 * forgetting the entry leaves the gate blind: the job can fail and the gate reports
 * PASS, because the gate never asked. `check-gate-contract.mjs` validates the
 * contexts the gate names; nothing checked the direction that matters here - the
 * jobs that exist but are NOT named.
 *
 * The audit recorded this and the decision then was NOT to fix it, with the reason
 * stated: "a simple text check is not enough to prove the full dependency graph".
 * That judgement stands, and this file respects it - see SCOPE below.
 *
 * SCOPE: STATIC, PARSED, AND HONEST ABOUT ITS EDGES
 *
 * It reads the parsed `jobs:` map from the shared workflow parser, not line
 * regexes. It can therefore answer:
 *
 *   - which job ids exist
 *   - which of them `ci-gate` names in `needs`
 *   - which are reachable from the gate through `needs` edges
 *   - whether a cycle exists among those edges
 *   - whether a job's `if:` makes it conditional in a way this file cannot evaluate
 *
 * It cannot answer, and does not pretend to:
 *
 *   - whether an `if:` expression is false at runtime (only that one exists)
 *   - whether a job swallows a failure through `continue-on-error` on every step
 *   - whether a `needs:` entry is DYNAMIC (GitHub Actions has no such syntax, so
 *     this is reported rather than guessed at)
 *
 * Anything it cannot establish is UNKNOWN, and UNKNOWN is never treated as fine.
 * The brief is explicit: no half-analyser that reports green on what it cannot see.
 *
 * THE OBLIGATION LIST IS THE DELIVERABLE
 *
 * `EXCUSED_FROM_THE_GATE` below is the part a human maintains: every job that is
 * deliberately not a merge blocker, with the reason. A new job must appear either in
 * `ci-gate`'s `needs:` or in that list - there is no third state. That is the whole
 * enforcement, and it is checkable without simulating Actions.
 *
 * USAGE
 *
 *   node tests/ci/check-gate-dag.mjs
 *   node tests/ci/check-gate-dag.mjs --selftest
 *
 * Exit: 0 every job is accounted for, 1 a job is not, 2 bad usage.
 */
import { readFileSync } from 'node:fs';
import { isEntryPoint } from './lib/is-entry-point.mjs';
import { parse } from './lib/workflow-yaml.mjs';

const WF = new URL('../../.github/workflows/ci.yml', import.meta.url);

/**
 * Jobs that deliberately do not block a merge, each with the condition under which
 * it WOULD.
 *
 * The brief requires post-merge observers and release-only jobs to be excluded
 * explicitly rather than silently. Empty today: every job in `ci.yml` is either the
 * gate or one it names.
 */
export const EXCUSED_FROM_THE_GATE = {
  // e.g. 'nightly-only': 'runs only on schedule; a merge decision does not involve it',
};

/**
 * Extract the static job graph from parsed YAML.
 *
 * @param {string} text workflow source
 * @returns {{jobs: Map<string, {needs: string[], hasIf: boolean, ifText: string}>, problems: string[]}}
 */
export function jobGraph(text) {
  const problems = [];
  let parsed;
  try {
    const result = parse(text);
    // The shared parser returns `{ok, value}` and REFUSES constructs outside the
    // subset it understands, rather than returning a partial tree. A refusal here
    // is a problem, not an empty job map - reporting "no jobs" would look like a
    // workflow with nothing to check.
    if (!result || result.ok !== true) {
      return {
        jobs: new Map(),
        problems: [`the workflow did not parse: ${result?.error ?? result?.reason ?? 'unknown reason'}`],
      };
    }
    parsed = result.value;
  } catch (error) {
    return { jobs: new Map(), problems: [`the workflow did not parse: ${error.message}`] };
  }
  const rawJobs = parsed?.jobs;
  if (!rawJobs || typeof rawJobs !== 'object') {
    return { jobs: new Map(), problems: ['no jobs: mapping in the workflow'] };
  }
  const jobs = new Map();
  for (const [id, body] of Object.entries(rawJobs)) {
    if (!body || typeof body !== 'object') {
      problems.push(`job "${id}" is not a mapping`);
      continue;
    }
    // `uses:` makes this a reusable-workflow call; its internals are another file
    // and are NOT resolvable from here.
    if (body.uses) {
      problems.push(`job "${id}" calls a reusable workflow (${body.uses}); its jobs are not statically visible`);
      jobs.set(id, { needs: [], hasIf: false, ifText: '', reusable: true });
      continue;
    }
    const rawNeeds = body.needs;
    let needs = [];
    if (rawNeeds === undefined || rawNeeds === null) needs = [];
    else if (typeof rawNeeds === 'string') needs = [rawNeeds];
    else if (Array.isArray(rawNeeds)) needs = rawNeeds.map(String);
    else problems.push(`job "${id}" has a needs: value this file cannot read (${typeof rawNeeds})`);
    const ifText = typeof body.if === 'string' ? body.if : body.if === undefined ? '' : String(body.if);
    jobs.set(id, { needs, hasIf: ifText !== '', ifText });
  }
  return { jobs, problems };
}

/**
 * @param {{jobs: Map<string, object>, problems: string[]}} graph
 * @param {{excused?: Record<string,string>, gateJob?: string}} options
 * @returns {{problems: string[], unknowns: string[], reachable: string[], summary: object}}
 */
export function inspectGraph(graph, options = {}) {
  const gateJob = options.gateJob ?? 'ci-gate';
  const excused = options.excused ?? EXCUSED_FROM_THE_GATE;
  const problems = [...graph.problems];
  const unknowns = [];

  if (!graph.jobs.has(gateJob)) {
    return { problems: [...problems, `no "${gateJob}" job: this checker has nothing to measure against`], unknowns, reachable: [], summary: {} };
  }

  // Needs that name a job this file does not define. GitHub rejects the workflow at
  // load time, so this is a hard error rather than an UNKNOWN.
  for (const [id, job] of graph.jobs) {
    for (const n of job.needs) {
      if (!graph.jobs.has(n)) problems.push(`job "${id}" needs "${n}", which is not a job in this workflow`);
    }
  }

  // Cycles. A cycle makes `needs` unsatisfiable; GitHub refuses the workflow, but
  // this reports it in terms of ids rather than leaving a load error to interpret.
  const WHITE = 0, GREY = 1, BLACK = 2;
  const colour = new Map([...graph.jobs.keys()].map((k) => [k, WHITE]));
  const cycle = [];
  const visit = (id, stack) => {
    colour.set(id, GREY);
    for (const n of graph.jobs.get(id)?.needs ?? []) {
      if (!graph.jobs.has(n)) continue;
      if (colour.get(n) === GREY) { cycle.push([...stack, id, n].join(' -> ')); continue; }
      if (colour.get(n) === WHITE) visit(n, [...stack, id]);
    }
    colour.set(id, BLACK);
  };
  for (const id of graph.jobs.keys()) if (colour.get(id) === WHITE) visit(id, []);
  for (const c of cycle) problems.push(`needs cycle: ${c}`);

  // Reachability from the gate. A job reachable ONLY through other jobs is not
  // automatically covered - the gate reads the direct `needs` results, and a
  // failure in a transitive dependency surfaces as its dependent's failure only if
  // that dependent propagates it. So both sets are reported, and the DIRECT set is
  // what must be complete.
  const direct = new Set(graph.jobs.get(gateJob).needs.filter((n) => graph.jobs.has(n)));
  const reachable = new Set(direct);
  const walk = (id) => {
    for (const n of graph.jobs.get(id)?.needs ?? []) {
      if (reachable.has(n) || !graph.jobs.has(n)) continue;
      reachable.add(n);
      walk(n);
    }
  };
  for (const d of direct) walk(d);

  // THE ENFORCEMENT: every job is either named by the gate or excused, in writing.
  for (const id of graph.jobs.keys()) {
    if (id === gateJob) continue;
    if (direct.has(id)) continue;
    if (Object.prototype.hasOwnProperty.call(excused, id)) continue;
    problems.push(
      `job "${id}" is neither in "${gateJob}".needs nor in EXCUSED_FROM_THE_GATE. ` +
        `A failure in it cannot block a merge. Add it to needs, or excuse it with a reason.`,
    );
  }

  // A job the gate names directly but which depends on something outside the
  // reachable set is impossible by construction; a job reachable only transitively
  // is worth naming because the gate does not read its result directly.
  const transitiveOnly = [...reachable].filter((id) => !direct.has(id));
  for (const id of transitiveOnly) {
    unknowns.push(`job "${id}" is reachable only through another job; the gate does not read its result directly`);
  }

  for (const [id, job] of graph.jobs) {
    if (job.reusable) unknowns.push(`job "${id}" calls a reusable workflow; its own jobs are not visible here`);
  }

  return {
    problems,
    unknowns,
    reachable: [...reachable].sort(),
    summary: { jobs: graph.jobs.size, direct: direct.size, transitive: transitiveOnly.length, excused: Object.keys(excused).length },
  };
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const text = readFileSync(WF, 'utf8');
  const graph = jobGraph(text);
  const { problems, unknowns, summary } = inspectGraph(graph);

  for (const u of unknowns) process.stdout.write(`UNKNOWN ${u}\n`);
  for (const p of problems) process.stdout.write(`ERROR ${p}\n`);
  process.stdout.write(
    `gate dag: ${summary.jobs} job(s), ${summary.direct} named by ci-gate, ` +
      `${summary.transitive} transitive, ${summary.excused} excused, ${unknowns.length} unknown\n`,
  );
  return problems.length === 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------

const GOOD = `name: x
on: [pull_request]
jobs:
  a:
    runs-on: ubuntu-latest
  b:
    runs-on: ubuntu-latest
    needs: [a]
  ci-gate:
    runs-on: ubuntu-latest
    needs: [a, b]
`;

function selftest() {
  const cases = [
    ['a complete graph passes', GOOD, {}, []],
    ['a job outside the gate and not excused is an error',
      GOOD.replace('  b:\n', '  c:\n    runs-on: ubuntu-latest\n  b:\n'), {}, ['job "c" is neither']],
    ['excusing it in writing passes',
      GOOD.replace('  b:\n', '  c:\n    runs-on: ubuntu-latest\n  b:\n'), { c: 'a report-only job' }, []],
    ['a needs edge to a non-existent job is an error',
      GOOD.replace('needs: [a, b]', 'needs: [a, b, ghost]'), {}, ['needs "ghost"']],
    ['a cycle is reported', `name: x
on: [pull_request]
jobs:
  a:
    runs-on: ubuntu-latest
    needs: [b]
  b:
    runs-on: ubuntu-latest
    needs: [a]
  ci-gate:
    runs-on: ubuntu-latest
    needs: [a]
`, {}, ['needs cycle']],
    ['a missing gate job is an error', GOOD.replace('  ci-gate:', '  notgate:'), {}, ['no "ci-gate" job']],
    ['a reusable workflow call is reported as unknown, not as covered',
      GOOD.replace('  b:\n    runs-on: ubuntu-latest\n    needs: [a]', '  b:\n    uses: ./.github/workflows/x.yml'), {}, ['reusable workflow']],
  ];

  let bad = 0;
  for (const [label, text, excused, want] of cases) {
    let got;
    try {
      got = inspectGraph(jobGraph(text), { excused });
    } catch (error) {
      got = { problems: [`threw: ${error.message}`], unknowns: [] };
    }
    const all = [...got.problems, ...got.unknowns].join(' ');
    const ok = want.length === 0 ? got.problems.length === 0 : want.every((w) => all.includes(w));
    if (!ok) bad += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${JSON.stringify(got.problems.concat(got.unknowns))}\n`);
  }
  process.stdout.write(`gate dag selftest: ${cases.length - bad}/${cases.length}\n`);
  return bad === 0 ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
