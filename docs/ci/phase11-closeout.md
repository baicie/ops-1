# Phase 11 product closeout — layered readiness

This is the TASK-73 closeout record. It is deliberately **not** a release approval.
Every verdict below is tied to an artifact or a missing one; no number is invented.

## Deliverables and where they are

| deliverable | artifact | state |
|---|---|---|
| Updated capability matrix | `docs/roadmap/phase11-capability-matrix.md` | present; reconciled with TASK-62/63/64/66 |
| ADRs | `docs/adr/ADR-033` (domain), `ADR-034` (query gateway), `ADR-035` (entity identity), `ADR-036` (verification/ranking), `ADR-038` (typed QueryResult) | present |
| Query Gateway Contract | `contracts/schema/telemetry-query.v1.schema.json` | present; METRIC only |
| Agent Harness Design | matrix §6 + `docs/ci/phase11-status-97546b54.md` (no-progress withdrawn) | **partial**; the refactor is not complete |
| Dynamic Evidence Acquisition Design | `docs/ci/phase11-task-67-tool-discovery.md`; `artifacts/phase11/task70-real-zabbix-linux-8c0b64cc/task70-query-investigation-run.json` | present; live run against real Zabbix through a deterministic HTTP provider |
| Entity Relationship Contract | `contracts/schema/entity-identity.v1.schema.json` | TASK-79 adds scoped read routes, explicit temporal `asOf`, metric bindings and fixture-backed source sync |
| RCA Report Contract | `contracts/schema/investigation-report.v1.schema.json` | present; deterministic assessments/ranking, not a causal-proof engine |
| Golden Dataset Schema | `contracts/schema/golden-case.v1.schema.json` + 12-case corpus | present; offline replay boundary and live 12-case Kernel replay |
| UI Acceptance Evidence | `docs/ci/phase11-task-69-investigation-ux.md`; `task69-panel-screenshots` CI job; `apps/ops-web/src/Investigations.tsx` | **implemented, matrix partial**: standalone `/app/investigations` list/detail, provider and budget controls, required loading/empty/partial/failed/cancelled/unavailable-provider/missing-evidence/permission-refused/long-timeline states at 1440; main state also at 390; light/dark and en/zh-CN matrix |
| Real Telemetry Evidence | `docs/ci/phase11-task-70-real-zabbix-runner.md`; `tests/ci/task70_real_zabbix.sh`; Linux run `47434249249` (SHA `8c0b64cc`, attempt 1); `artifacts/phase11/task70-real-zabbix-linux-8c0b64cc/` | **REAL_TELEMETRY_VERIFIED on Linux**: real Zabbix 7.0.32 Event/history, attested Evidence, live `query_metrics` with seven non-empty samples, deterministic investigation, human verdict, 1440/390 captures; no explicit `EvidenceGap` row |
| Real Model Evidence | — | **NONE**; no real credential or call (`REAL_MODEL_READINESS = BLOCKED`) |
| Evaluation Baseline | `scripts/ci/eval-golden.mjs` + `scripts/ci/replay-golden.mjs` + `tests/acceptance/golden_corpus_live.sh`; `artifacts/phase11/golden-corpus-live-2881ade3/` | **live 12-case TEST_FIXTURE baseline**: 12 scored, root accuracy 0, citation coverage 0.3333, correct abstention 0.5833, authz 0, unknown ids 0, 14/14 citations read back; no model quality baseline |
| Security Report | matrix §Provider Risks, TASK-67/66 docs, TASK-70 run log | partial; live source/plugin boundary and secret checks passed, provider-boundary risks remain |
| Known Limitations | this document, §Known limitations | present |

## Layered verdicts

### RCA_QUALITY — **NOT ESTABLISHED**

The deterministic scorer can evaluate a structured run, and the 12-case corpus,
offline replay boundary and live Kernel replay are wired into CI. The live
12-case `TEST_FIXTURE` baseline scores root accuracy `0`, correct abstention
`0.5833`, citation coverage `0.3333`, authorization violations `0`, and
`qualityClaim: NONE`. The structural no-answer control scores abstention
`0.4167`. Neither is a model-quality baseline, and the ground truth remains
`DRAFT` with no second human review.

### PRODUCT_ACCEPTANCE — **PARTIAL**

The scenario acceptance on this branch now covers a real Zabbix event through
Evidence, dynamic query, deterministic investigation, operator verdict and closure,
plus 1440/390 browser captures. It does not cover a real-model investigation, an
automatically acquired Zabbix trigger, a second telemetry source, or an explicit
evidence-gap-to-query sequence. The standalone Investigation Workspace is now
implemented. See the product limitations below.

### RELEASE_STATUS — **NO_GO**

`PLATFORM_READINESS` is blocked on TASK-56/57 (`BLOCKED_AUTH`, GHCR denied for the
digest-pinned staging image). Track B is not on the release line: the Roadmap Scope
Gate is unchanged, and the Phase 11 branch remains a research/product-incubation
branch rather than a 0.1.0 release candidate.


### PLATFORM_READINESS — **NOT READY for release**

Phase 10 code is certified and TASK-60 merged (`e6c49837`), but the first post-merge
staging run `47300204745` used the new digest path and was denied by GHCR
(`RELEASE_IDENTITY`), and main verification `47300203696` reports
`code VERIFIED / staging FAILED / release BLOCKED`. TASK-56/57 remain
`BLOCKED_AUTH`; **RELEASE = NO_GO**.

### OBSERVABILITY_READINESS — **PARTIAL**

The real Zabbix Golden Path has now run against Zabbix 7.0.32 on a GitHub Actions
Linux runner (`47434249249`, attempt 1, exact SHA `8c0b64cc`). The recorded run
produced a real problem Event, a real `history.get` containing the controlled
saturation, a Kernel-verified `SOURCE_ATTESTED` Evidence row, a live
`query_metrics` call that wrote a second attested Evidence row with seven real
samples, a deterministic investigation, an operator verdict/closure, and 1440/390
browser captures. See `artifacts/phase11/task70-real-zabbix-linux-8c0b64cc/`.
Earlier Linux and macOS bundles remain separate environment records.

The fault is a labelled `CONTROLLED_TRAPPER_TELEMETRY` drill, not a physical CPU
measurement. The run does not materialise an explicit `EvidenceGap` before the
query, and automatic Zabbix trigger-to-Event ingestion, a real model and two-node
instance failover remain open; this is real collection and transport, not
production observability readiness.

### INVESTIGATION_READINESS — **PARTIAL, NOT READY**

Implemented and tested: Incident/Evidence/Human Verdict authority; bounded
InvestigationRun; hypotheses/citations; TASK-62 gaps/verifications/report snapshots;
TASK-64 source-native entities and bounded topology; TASK-67 gated query tool,
plugin transport and shared Evidence writer; TASK-71 corpus/scorer/replay runner.

Now implemented and verified: TASK-65's budget-safe no-progress stop (`STOPPED` /
`NO_PROGRESS`), TASK-68's bound correlation/direct verification and deterministic
`CORRELATED` candidate ranking, and a live `query_metrics` boundary run against real
Zabbix through a deterministic HTTP provider.

Still missing: an explicit evidence-gap-to-query sequence in the live
investigation, automatic Zabbix trigger ingestion, a real-model RCA run, a second
source, and an evaluation baseline with reviewed ground truth. The standalone
`/app/investigations` workspace now exists and reuses the shipped panel.

### REAL_MODEL_READINESS — **BLOCKED**

The OpenAI-compatible adapter exists, but no real model was called
(`REAL_MODEL_VERIFIED` is not claimed). TASK-66 now addresses all eight provider
risks with counterfactuals: body bound, unknown usage, per-call output cap,
run-remaining token cap, explicit `tool_calls` rejection, deadline-bounded 429
recovery, late-answer-after-cancellation refusal, and transport-error redaction.
The real-model gate is still `BLOCKED_AUTH`: code hardening is not a real model
result.

## Known limitations

- Query Gateway entity scope is not enforced beyond source workspace/incident.
- TASK-78 normalizes verified query results into the contracted typed
  series/point/usage shape and keeps raw provider JSON out of the model context.
  The real Zabbix acceptance was not rerun at this slice; live two-node
  verification of the typed projection remains open.
- Query Gateway entity scope is still deployment-bound to the source's
  `automation_metric_hosts`; TASK-79's entity graph does not itself widen a
  metric query.
- TASK-79 adds scoped entity read routes and a minimal Investigation Workspace
  entity context. Automatic Zabbix trigger-to-Event ingestion, a scheduled
  entity sync, a full topology editor and a live Zabbix metadata run remain open.
- The live replay runner exercises the real Kernel and deterministic
  `TEST_FIXTURE` provider. It does not call a real model, and its baseline is
  not a golden quality result; ground truth is `DRAFT`.
- No TASK-72 connector; Prometheus is only a candidate.
- No two-node automation rebind; no real-model acceptance. TASK-69 screenshots
  exist for the panel states, and the standalone Investigation Workspace now
  reuses the same panel.

## Bottom line

### Gate state at head `3c9e93d9`

On PR #309, the following workflows completed **success** on that exact head:

```
ci.yml                    47436573589  attempt 1
runtime-conformance.yml   47436573491  attempt 2
data-foundation.yml       47436573556  attempt 1
g12-acceptance.yml        47436573670  attempt 1
platform-linux-acceptance 47436573487  attempt 1
plugin-lifecycle.yml      47436573598  attempt 1
phase11-real-zabbix.yml   47436573490  attempt 1
reliability.yml           47436573679  attempt 1
typed-pipeline-contracts  47436573488  attempt 1
typed-pipeline push       47436566648  attempt 1
```

`runtime-conformance` attempt 1 hit the known Maven `dependency:list` 600 s
timeout before product code ran; attempt 2 passed. Inside `ci.yml`,
`task69-panel-screenshots`, `spec-coverage`, `ci-governance`, `acceptance`,
`golden-path`, `legacy-regression` and `ci-gate` all pass. The real-Zabbix job
uploaded artifact `15894993586` and again proved the seven strict query samples.

Green CI does not change the remaining verdicts: the real model run is still absent,
and the automatic Event path and real RCA quality baseline are still incomplete.

**Phase 11 is not release-ready. The Phase 11 product/engineering closeout is
complete with known limitations.** The branch has a real Zabbix telemetry Golden
Path, a live bounded query transport with non-empty samples, a standalone
`/app/investigations` workspace, deterministic RCA candidate ranking and a
twelve-case fixture evaluation baseline. It still lacks a real model result, an
explicit evidence-gap-to-query sequence in the live run, automatic trigger
ingestion, a reviewed ground-truth corpus and a second source. The Roadmap Scope
Gate is unchanged, and this branch does not enter the 0.1.0 release line.
