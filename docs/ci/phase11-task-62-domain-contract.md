# TASK-62: investigation domain contract

Status: **contract + additive persistence + read surface implemented; write paths are
not wired yet.**

Base: `phase11/ai-investigation` at `954430a5a530d98f660e15e3e293bc5f3e0ca57b`.

## What was added

- `contracts/openapi/investigation-v1.yaml`: `EntityReference`, `EvidenceGap`,
  `Verification`, `ReportSnapshot`; run responses now carry `evidenceGaps`,
  `verifications`, `reportSnapshot`.
- `apps/kernel/migrations/0038_investigation_domain_contract.sql`:
  three additive tables with database guards for same-run hypotheses/invocations and
  same-incident evidence.
- `apps/kernel/src/investigations.rs`: views and loaders for the three objects.
- `docs/adr/ADR-033-investigation-domain-contract.md`: decisions and boundaries.

## Verification

Real PostgreSQL 17.10, throw-away database `opsweave_task62_test`, migrations applied
through `crate::db::migrate`:

```
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task62_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
43 passed; 0 failed
```

The three new counterfactuals:

```
a_gap_can_only_be_resolved_by_evidence_from_its_run_incident ... ok
a_verification_must_name_an_invocation_from_the_same_run ... ok
a_report_snapshot_is_one_per_run_and_requires_a_digest ... ok
```

The existing 43 investigation tests also ran against migration 0038 and stayed green.

Contract validation:

```
python3 tests/contract/validate_contracts.py
contract validation passed (17 schemas, 6 examples)
```

Compile:

```
cargo check -p opsweave-kernel
Finished dev profile
```

## Update: hypothesis gap codes now materialise as gap rows

A hypothesis's own `gap_codes` are inserted into `investigation_evidence_gaps`
as `OPEN` rows (reason code = the code, priority 1..5, bounded to 8 per
hypothesis). They are still not Evidence: a row records the missing signal, not
an observation.

```
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task62_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
54 passed; 0 failed
```

The new test `a_hypothesis_gap_code_becomes_a_queryable_gap_row` asserts the gap is
returned by the run view with its status, reason code and hypothesis id.

## What is NOT implemented

- No tool writes EvidenceGap or Verification yet. The tables and guards exist; the
  agent loop still records `gap_codes` on hypotheses. TASK-65/66 must write these
  objects through the backend, not let the model choose a result.
- No ReportSnapshot is generated automatically. The review path still reads the run;
  a snapshot must be produced by the report builder before it can be shown/approved.
- No standalone endpoint creates/lists gaps or verifications; they are embedded in the
  investigation run response.
- EntityReference is a schema shape only. It is not an Entity authority; TASK-64 owns
  identity and temporal topology.

These are recorded gaps, not claims of completion.
