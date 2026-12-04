# TASK-71: golden fault dataset and deterministic RCA evaluation

Status: **corpus, schema and deterministic scorer implemented; no evaluated run
record exists yet, so there is no baseline number.**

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
- `scripts/ci/eval-golden.test.mjs`: 10 counterfactuals over the scorer.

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

## Verification

```
node --test scripts/ci/eval-golden.test.mjs
10 tests, 10 pass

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
cost, not zero.

## First real baseline (2026-12-04)

A real kernel (`target/debug/opsweave-kernel`) was started against PostgreSQL
`opsweave_eval`; a workspace and membership were created through the API, an incident
and one `OPERATOR_ASSERTED` evidence row were written, and the **test fixture provider**
ran a bounded investigation over HTTP. The returned `InvestigationRun` was scored with
`scripts/ci/eval-golden.mjs`:

```
gc1:cpu-saturation  root=false  recall=0.00  precision=1.00  coverage=0.00
                    unsupported=0.00  abstain=true  tools=2  authz=0
1 case; root accuracy null; recall 0; authz 0; unknown evidence ids 0
```

`root accuracy null` is the aggregate mean over one boolean, not a pass. The run
reported `SUCCEEDED` with one `SUPPORTED` hypothesis, but its statement was about the
*shape of the record* ("N evidence rows, none contradicting"), not a CPU cause; the
corpus expects a cause. The scorer therefore says the fixture does not answer this
case, which is the correct outcome and the first evidence that the metric is not
vacuous. `abstain=true` reflects that this hypothesis has no `CONTRADICTED`/`SUPPORTED`
match against the corpus's causes.

This is `FIXTURE_ONLY`: no real Zabbix and no model. It is a harness/dataset baseline,
not a quality claim about a model.

## Not claimed

- Only one case has a baseline, and that baseline is a **failure to answer** it.
  The other eleven cases have no run.
- Ground truth for the cases is marked `DRAFT`; it has not been reviewed by a
  second human, and the fault-injection drill references are placeholders to be
  bound to real drill records.
- The scorer checks citation id *shape*; proving the id exists requires the Kernel
  readback that the acceptance harness must perform during replay.
- No replay runner is wired to the Kernel/fixture provider yet.
