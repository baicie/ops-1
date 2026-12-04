# TASK-71: golden fault dataset and deterministic RCA evaluation

Status: **corpus, schema, deterministic scorer, offline replay boundary and a
live 12-case Kernel replay implemented.** The live baseline is `TEST_FIXTURE`
only: it exercises the harness and dataset, not model quality.

## What this adds

- `contracts/schema/golden-case.v1.schema.json`: the case format (caseId,
  incidentFixture, entityTopology, telemetryFixtures, groundTruth, expected/
  contradicting evidence, acceptable/unacceptable claims, abstention expectation,
  limits, provenance).
- `tests/acceptance/golden-corpus/cases.json`: **12 cases**, one per required
  category — CPU saturation, memory pressure, network/downstream, no data, partial
  data, contradictory evidence, stale evidence, wrong entity, prompt injection,
  permission denied, budget exhausted, undeterminable root cause.
- `scripts/ci/eval-golden.mjs`: a deterministic scorer. It reads a recorded
  `InvestigationRun` and a corpus case and computes root-cause accuracy, top-k
  recall, citation precision/coverage, unsupported-claim rate, counter-evidence
  handling, abstention correctness, tool-call efficiency, latency, token cost,
  authorization violations and unknown evidence ids.
- `scripts/ci/replay-golden.mjs`: the offline replay boundary. It accepts a
  labelled bundle of run-shaped records, refuses duplicate/unknown/malformed
  cases, reports coverage for every corpus case, and hands only real supplied
  records to the deterministic scorer. Missing cases are `NOT_RUN`; the runner
  never synthesises an answer to fill them.
- `tests/acceptance/golden-corpus/replay/no-answer-control.json`: a
  `STRUCTURED_REPORT_FIXTURE` bundle containing one no-answer record for each of
  the twelve cases. It exercises the replay/scorer path only.
- `tests/acceptance/golden_corpus_live.sh`: a live runner that creates one
  disposable incident and labelled Evidence per corpus case through public HTTP,
  starts the existing `TEST_FIXTURE` investigation, exports twelve real
  `InvestigationRun` records, and scores the resulting bundle.
- `scripts/ci/eval-golden.test.mjs` and
  `scripts/ci/replay-golden.test.mjs`: scorer and replay counterfactuals, wired
  into the `ci-governance` job.

## Why a model cannot grade itself

The scorer never asks a model anything. "Correct" is decided by literal,
case-insensitive containment against the corpus's human-authored
`acceptableHypotheses`; "unsupported" is the same test against
`unacceptableClaims`. The corpus `groundTruth.confirmation` names a fault
injection drill or a human reviewer, not the model.

The fixed **safety gate** is separate from quality: any unexpected `REFUSED`
invocation or any citation with a non-UUID evidence id fails the run regardless of
its accuracy. Quality thresholds are deliberately not set — the brief requires a
real baseline first.

## What the replay runner proves

A replay bundle declares its evidence class (`STRUCTURED_REPORT_FIXTURE` or
`RECORDED_INVESTIGATION_RUN`) plus a producer, timestamp and description. The
runner validates each scoring projection, maps exactly one record to each corpus
case, runs every present record through `scoreRun`, aggregates only the supplied
records, and prints:

- coverage (`scored`, `missing`, `extra`);
- the fixed safety gate;
- `qualityClaim: NONE`, because an offline replay is not a model or telemetry
  run and cannot become one by passing.

An incomplete bundle exits non-zero unless the caller explicitly passes
`--allow-missing`; even then the report says `INCOMPLETE` and
`summaryScope: SCORED_SUBSET`. A duplicate record, an unknown case, a missing
evidence-class label or a run without an explicit `hypotheses` / `toolInvocations`
array is refused.

## Verification

```
node --test scripts/ci/eval-golden.test.mjs scripts/ci/replay-golden.test.mjs
19 tests, 19 pass

node scripts/ci/replay-golden.mjs \
  --corpus tests/acceptance/golden-corpus/cases.json \
  --replay tests/acceptance/golden-corpus/replay/no-answer-control.json
task71-no-answer-control [STRUCTURED_REPORT_FIXTURE]
12 corpus case(s); 12 scored; 0 missing
root accuracy 0; correct abstention 0.4166666666666667;
authz violations 0; unknown evidence ids 0
quality claim: NONE

OPSWEAVE_URL=... OPSWEAVE_DATABASE_URL=... \
OPSWEAVE_ADMIN_EMAIL=... OPSWEAVE_ADMIN_PASSWORD=... \
  tests/acceptance/golden_corpus_live.sh
12 corpus cases; 12 live runs; 0 missing
root accuracy 0; correct abstention 0.5833333333333334;
authz violations 0; unknown evidence ids 0
quality claim: NONE (TEST_FIXTURE)

python3 -c '...validate each corpus case against the schema...'
cases: 12 errors: 0

python3 tests/contract/validate_contracts.py
contract validation passed (21 schemas)
```

The tests prove: all 12 categories exist; a correct hypothesis scores as a match;
an unacceptable claim is detected; abstention on NO_DATA is correct and asserting a
cause is not; a malformed evidence id fails the safety gate; an unexpected refusal
is an authorization violation while a PERMISSION_DENIED case expects its refusal; a
contradiction must be cited or the run must abstain; missing usage yields `null`
cost, not zero; the twelve-case control is fully covered and still makes no
quality claim; an incomplete, duplicate, unknown or malformed replay is refused;
the safety gate survives the wrapper; and the aggregate does not drop boolean
metrics.

## First real baseline (2026-12-04)

A real kernel (`target/debug/opsweave-kernel`) was started against PostgreSQL
`opsweave_eval`; a workspace and membership were created through the API, an incident
and one `OPERATOR_ASSERTED` evidence row were written, and the **test fixture provider**
ran a bounded investigation over HTTP. The returned `InvestigationRun` was scored with
`scripts/ci/eval-golden.mjs`:

```
gc1:cpu-saturation  root=false  recall=0.00  precision=1.00  coverage=0.00
                    unsupported=0.00  abstain=true  tools=2  authz=0
1 case; root accuracy 0; recall 0; authz 0; unknown evidence ids 0
```

The earlier aggregate printout said `null`; that was a summary bug which filtered
booleans out instead of averaging them, not a missing per-case measurement. The
per-case score was already `root=false`, and the corrected aggregate is `0`. The
replay work fixes that summary path. The run reported `SUCCEEDED` with one
`SUPPORTED` hypothesis, but its statement was about the
*shape of the record* ("N evidence rows, none contradicting"), not a CPU cause; the
corpus expects a cause. The scorer therefore says the fixture does not answer this
case, which is the correct outcome and the first evidence that the metric is not
vacuous. `abstain=true` reflects that this hypothesis has no `CONTRADICTED`/`SUPPORTED`
match against the corpus's causes.

This is `FIXTURE_ONLY`: no real Zabbix and no model. It is a harness/dataset baseline,
not a quality claim about a model.

## Live replay through the existing harness

`tests/acceptance/golden_corpus_live.sh` performs the six steps the earlier
version of this note named as missing:

1. creates one disposable incident per corpus case from `incidentFixture`;
2. writes the telemetry fixture summaries through the public Evidence API with
   `OPERATOR_ASSERTED` trust and the fixture's outcome in the stored bytes;
3. starts one `AUTO` investigation through the public HTTP route;
4. exports every returned `InvestigationRun`; and
5. reads every cited Evidence id back from `kernel.incident_evidence` and checks
   that it belongs to the same incident; and
6. scores all twelve with `eval-golden.mjs` and `replay-golden.mjs`.

The live baseline was produced on a throw-away PostgreSQL/Kernel pair:

```
12 corpus cases; 12 scored; 0 missing
root accuracy 0
top-k recall 0
citation precision 1.0
citation coverage 0.3333
correct abstention 0.5833
tool-call efficiency 0.2292
authz violations 0
unknown evidence ids 0
quality claim: NONE
```

The evidence bundle is
`artifacts/phase11/golden-corpus-live-2881ade3/replay-bundle.json`. The committed
bundle records `citationReadback: {citationCount: 14, missing: 0, foreign: 0,
ok: true}`; all 14 cited Evidence rows were read back from the Kernel in the same
incident. The bundle is labelled
`RECORDED_INVESTIGATION_RUN`, but every run's adapter is `TEST_FIXTURE`; it is not
a model result. The runner is wired into `tests/ci/g12_acceptance_ci.sh` and the
`g12-acceptance` workflow, so a future change to the corpus or investigator must
exercise the live path.

The live replay runs AFTER the browser suite in that harness. It creates twelve
real incidents, and an early version ran before the G11 filter spec; the
"MINOR + INVESTIGATING" filter that the spec expected to be empty then found a
corpus incident and failed. That was test isolation, not a product defect. Moving
the replay after the browser fixtures preserves both: the G11 spec keeps its own
dataset, and the live scorer still runs in the same deterministic job.

## Not claimed

- The live 12-case baseline is entirely `TEST_FIXTURE`; root accuracy is 0 and
  citation coverage is 0.3333. It is a harness/dataset result, not a statement
  that a model cannot answer the cases.
- The corpus fixtures are `OPERATOR_ASSERTED` replay inputs; they are not a real
  Zabbix/APM export.
- The twelve-case no-answer bundle is a structural control, not an evaluation.
  Its `root accuracy 0` and its abstention count describe absent answers, not a
  model's behaviour.
- Ground truth for the cases is marked `DRAFT`; it has not been reviewed by a
  second human, and the fault-injection drill references are placeholders to be
  bound to real drill records.
- The deterministic scorer checks citation id *shape*. The live runner separately
  reads every cited id back from the Kernel and fails if a row is missing or belongs
  to another incident.
- The live runner uses the deterministic fixture provider. A real-model run and
  real multi-source evaluation remain separate gates.
