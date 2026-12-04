# Phase 11 product closeout — layered readiness

This is the TASK-73 closeout record. It is deliberately **not** a release approval.
Every verdict below is tied to an artifact or a missing one; no number is invented.

## Deliverables and where they are

| deliverable | artifact | state |
|---|---|---|
| Updated capability matrix | `docs/roadmap/phase11-capability-matrix.md` | present; reconciled with TASK-62/63/64/66 |
| ADRs | `docs/adr/ADR-033` (domain), `ADR-034` (query gateway), `ADR-035` (entity identity) | present |
| Query Gateway Contract | `contracts/schema/telemetry-query.v1.schema.json` | present; METRIC only |
| Agent Harness Design | matrix §6 + `docs/ci/phase11-status-97546b54.md` (no-progress withdrawn) | **partial**; the refactor is not complete |
| Dynamic Evidence Acquisition Design | `docs/ci/phase11-task-67-tool-discovery.md` | present; transport + evidence write, no live run |
| Entity Relationship Contract | `contracts/schema/entity-identity.v1.schema.json` | present; no HTTP routes |
| RCA Report Contract | `contracts/schema/investigation-report.v1.schema.json` | present; projection, not an RCA engine |
| Golden Dataset Schema | `contracts/schema/golden-case.v1.schema.json` + 12-case corpus | present; no replay baseline |
| UI Acceptance Evidence | `docs/ci/phase11-task-69-investigation-ux.md`; `task69-panel-screenshots` CI job | **partial**: 1440/390 with gaps/verifications at head `24064942`; other states not captured |
| Real Telemetry Evidence | — | **NONE**; no real Zabbix |
| Real Model Evidence | — | **NONE**; no real credential or call |
| Evaluation Baseline | `scripts/ci/eval-golden.mjs` | scorer present; **no baseline number** |
| Security Report | matrix §Provider Risks, TASK-67/66 docs | partial; no live boundary run |
| Known Limitations | this document, §Known limitations | present |

## Layered verdicts

### PLATFORM_READINESS — **NOT READY for release**

Phase 10 code is certified and TASK-60 merged (`e6c49837`), but the first post-merge
staging run `47300204745` used the new digest path and was denied by GHCR
(`RELEASE_IDENTITY`), and main verification `47300203696` reports
`code VERIFIED / staging FAILED / release BLOCKED`. TASK-56/57 remain
`BLOCKED_AUTH`; **RELEASE = NO_GO**.

### OBSERVABILITY_READINESS — **NOT READY**

The Zabbix metric collector, host/item inventory, bounded `history.get`, SSRF
controls and v2 attestation exist and pass their fixture/OCI tests. **No real Zabbix
server was contacted**, no trigger/event ingestion exists, and TASK-70's real Golden
Path is not run. Fixture success is not observability readiness.

### INVESTIGATION_READINESS — **PARTIAL, NOT READY**

Implemented and tested: Incident/Evidence/Human Verdict authority; bounded
InvestigationRun; hypotheses/citations; TASK-62 gaps/verifications/report snapshots;
TASK-64 source-native entities and bounded topology; TASK-67 gated query tool,
plugin transport and shared Evidence writer; TASK-71 corpus/scorer.

Missing: TASK-65 harness refactor (the no-progress slice was withdrawn after it broke
established budget acceptance), TASK-68's actual causal ranking/verification engine,
TASK-69's workspace UX, a live query Gateway/plugin boundary run, and any evaluated
baseline. The 52/52 local investigation tests and green `g12-acceptance` prove the
existing paths, not the missing ones.

### REAL_MODEL_READINESS — **BLOCKED**

The OpenAI-compatible adapter exists, but no real model was called
(`REAL_MODEL_VERIFIED` is not claimed). Six of the eight TASK-66 provider risks remain
open: output-token cap, single-response token-budget overshoot, `tool_calls` protocol,
429 deadline recovery, late response after cancellation, and error redaction. TASK-66
fixed only the unbounded body and the missing-usage-as-zero defects.

## Known limitations

- Query Gateway entity scope is not enforced beyond source workspace/incident.
- QueryResult is relayed plugin JSON; it is not normalized into the contracted
  series/point/usage shape.
- No HTTP entity routes, no Zabbix host/item sync, no topology UI.
- No replay runner, no golden baseline; ground truth is `DRAFT`.
- No TASK-72 connector; Prometheus is only a candidate.
- No two-node automation rebind; no real-model acceptance; no new Phase 11 UI
  screenshots.

## Bottom line

### Gate state at head `3a111c41`

On PR #309, the following workflows completed **success** on that head:
`ci.yml`, `runtime-conformance.yml` (attempt 2; attempt 1 hit the Maven
`dependency:list` 600 s timeout that has intermittently affected other runs),
`data-foundation.yml`, `g12-acceptance.yml`, `platform-linux-acceptance.yml` and
`reliability.yml`. Inside `ci.yml`, `task69-panel-screenshots`, `spec-coverage`,
`ci-governance`, `acceptance`, `golden-path`, `legacy-regression` and `ci-gate`
all pass. `full TypeScript lifecycle` was still running when this line was
written; it is the only check not yet concluded.

Green CI does not change any verdict below: the real Zabbix path and a real model
run are still absent, which is what `NOT READY` and `BLOCKED` name.

**Phase 11 is not complete and is not release-ready.** The branch has real contracts,
additive migrations, bounded budgets, a query transport, a deterministic report
projection and a golden corpus with a deterministic scorer. It does not have a real
telemetry Golden Path, a real model result, a completed harness/RCA engine, a
workspace UX, a second source, or an evaluation baseline. The Roadmap Scope Gate is
unchanged, and this branch does not enter the 0.1.0 release line.
