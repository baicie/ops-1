# TASK-71: golden fault dataset and deterministic RCA evaluation

Status: **corpus, schema, deterministic scorer and offline replay runner
implemented. One real Kernel fixture-only run (a failure to answer) and one
twelve-case structural no-answer control exist; neither is a real RCA quality
baseline.**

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
18 tests, 18 pass

node scripts/ci/replay-golden.mjs \
  --corpus tests/acceptance/golden-corpus/cases.json \
  --replay tests/acceptance/golden-corpus/replay/no-answer-control.json
task71-no-answer-control [STRUCTURED_REPORT_FIXTURE]
12 corpus case(s); 12 scored; 0 missing
root accuracy 0; correct abstention 0.4166666666666667;
authz violations 0; unknown evidence ids 0
quality claim: NONE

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

## Replaying the corpus through the existing harness

The offline boundary is deliberately separate from the harness. A live replay of
the other 11 cases requires a runner that:

1. creates one disposable incident per corpus case from `incidentFixture`;
2. writes the `telemetryFixtures` through the existing Evidence API, preserving
   `NO_DATA`/`UNKNOWN`/`UNAVAILABLE` labels rather than storing empty values;
3. starts one `AUTO` investigation through the existing HTTP route;
4. exports the returned `InvestigationRun` to the exact run shape `scoreRun`
   accepts; and
5. submits all 12 results to `replay-golden.mjs` as one labelled bundle.

That runner is **not implemented**. The single `gc1:cpu-saturation` fixture run
recorded above is the only live Kernel result, and it is a failure to answer.
Without the runner there is no 12-case evaluation baseline, no model result, and
no basis for an RCA accuracy threshold.

## Not claimed

- Only one case has a baseline, and that baseline is a **failure to answer** it.
  The other eleven cases have no run.
- The twelve-case no-answer bundle is a structural control, not an evaluation.
  Its `root accuracy 0` and its abstention count describe absent answers, not a
  model's behaviour.
- Ground truth for the cases is marked `DRAFT`; it has not been reviewed by a
  second human, and the fault-injection drill references are placeholders to be
  bound to real drill records.
- The scorer checks citation id *shape*; proving the id exists requires the Kernel
  readback that the acceptance harness must perform during replay.
- The replay runner consumes structured records; it does not start the Kernel,
  seed Zabbix, or call a provider. Wiring it to the live harness remains work for
  TASK-70.
