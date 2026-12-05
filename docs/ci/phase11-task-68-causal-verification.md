# TASK-68: hypothesis verification and RCA candidate ranking

Status: **implemented and observed on both the deterministic fixture path and a
live HTTP-provider run over real Zabbix; no real model run.**

## What changed

- `investigation_verifications` gained an `actualObservation` field (migration 0042).
- Each cited hypothesis now writes two verifications bound to the real invocation that
  returned the Evidence:
  - a **correlation check**, which can `SUPPORTS` the association and explicitly says it
    is not causal proof;
  - a **direct observation check**, which remains `INCONCLUSIVE` because a read of
    pre-existing telemetry cannot establish a counterfactual or mechanism.
- The run response and report snapshot now carry deterministic `assessments`,
  `mostPlausibleHypothesisId`, and `rankingBasis`.
- Assessment states are closed:

```text
UNVERIFIED  no cited observation
UNSUPPORTED direct verification contradicted the hypothesis
CORRELATED  only association/citation evidence exists
VERIFIED    same-run direct support with Kernel-established evidence trust
```

`mostPlausibleHypothesisId` is omitted when there is no unique strongest candidate.
It remains a candidate, not a Human Verdict.

## What the acceptance proves

The real HTTP fixture acceptance now checks:

```text
S1  2 verifications; 1 SUPPORTS; 1 INCONCLUSIVE
S1  each verification names a real invocation from the run
S1  actualObservation is present
S1  assessment CORRELATED; rankingBasis TEMPORAL_CORRELATION_ONLY
S1  reportSnapshot carries the same assessment
S2  no verification is fabricated without citations
S2  assessment UNVERIFIED; no mostPlausibleHypothesisId
S3  contradiction is counted; candidate remains null
```

Live observation (`2026-12-04T16:59Z`, real Zabbix telemetry, deterministic HTTP
provider, evidence directory `artifacts/phase11/task70-real-zabbix-3b2f49b0/`):

```
run 8f102217-0588-4173-869b-83325982be9a
assessment CORRELATED  basis TEMPORAL_CORRELATION_ONLY
limitationCode CORRELATION_NOT_CAUSATION
mostPlausibleHypothesisId 35e53145-fa67-4eb7-9087-62be11632954
reportSnapshot.contentDigest sha256:f34747df…7485ec40
```

This is the intended ceiling for a read-only investigation: the cited evidence is
real and bound to a real invocation, but the run did not obtain a counterfactual
or a mechanism-level observation, so the hypothesis is a candidate and not a
verified cause.

Commands actually run:

```text
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task68_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
61 passed; 0 failed

OPSWEAVE_URL=... OPSWEAVE_DATABASE_URL=... \
bash tests/acceptance/g12_ai_investigator.sh
219 passed; 0 failed

pnpm --filter @opsweave/ui-tests exec playwright test task69-panel.spec.ts \
  --config task69-visual.config.ts
8 passed
```

## Boundaries

- The writer's direct verification is deliberately `INCONCLUSIVE`; it is not a causal
  proof engine.
- `query_metrics` transport was not exercised against a live Zabbix source in this run.
- No real model or real telemetry evidence exists in this repository at this head.
- The report is a deterministic projection and candidate ranking, not a substitute for
  `TASK-70` or a `REAL_MODEL_VERIFIED` claim.
