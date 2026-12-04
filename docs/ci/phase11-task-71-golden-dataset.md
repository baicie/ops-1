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

## Not claimed

- No investigation run has been replayed against these cases, so
  `rootCauseAccuracy`, recall and the other quality metrics have **no baseline
  value**.
- Ground truth for the cases is marked `DRAFT`; it has not been reviewed by a
  second human, and the fault-injection drill references are placeholders to be
  bound to real drill records.
- The scorer checks citation id *shape*; proving the id exists requires the Kernel
  readback that the acceptance harness must perform during replay.
- No replay runner is wired to the Kernel/fixture provider yet.
