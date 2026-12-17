# Phase 11 product closeout — layered readiness

This is the TASK-73 closeout record. It is deliberately **not** a release approval.
Every verdict below is tied to an artifact or a missing one; no number is invented.

## Integration checks on 2026-12-17

The investigation decision records use ADR-043 through ADR-049 to keep their
identifiers distinct from the release, cluster and Ops decisions. The ingestion
fix uses the existing event identity and a database savepoint for each event.
Replaying an old event after closure cannot create a recurrence. There is no
additional migration for this fix. Benchmark callers must check the exit status
documented in [ADR-047](../adr/ADR-047-rca-evaluation-semantics.md).

- `cargo test --offline --locked -p opsweave-kernel -p opsweave-opsctl -- --test-threads=1` passed 523 Kernel and 8 CLI tests on an isolated PostgreSQL instance with database tests required.
- The five Node suites covering evaluation, v2, replay, benchmark and migration passed 75 tests.
- The TASK-79 harness initially captured light colors under both theme labels. The new CSS assertion reproduced the failure. Both harnesses now run the Ops Web theme initialization before mounting. The TASK-69 and TASK-79 Playwright suites passed 13 and 4 checks with installed Chrome and fixture responses. The 1440, 1024 and 390 matrices covered both locales and both themes. These runs exercise the UI against fixtures. Live provider, real-model and site acceptance were outside this integration check.

## Deliverables and where they are

| deliverable | artifact | state |
|---|---|---|
| Updated capability matrix | `docs/roadmap/phase11-capability-matrix.md` | present; reconciled with TASK-62/63/64/66/78/79/83/85/86/89 |
| ADRs | `docs/adr/ADR-043` (domain), `ADR-044` (query gateway), `ADR-045` (entity identity), `ADR-046` (verification/ranking), `ADR-048` (typed QueryResult), `ADR-049` (provider-neutral source query) | present |
| Query Gateway Contract | `contracts/schema/telemetry-query.v1.schema.json`; `contracts/schema/telemetry-source-query.v1.schema.json` | present; METRIC only; TASK-78 typed normalization; TASK-85 provider-neutral connector transport with explicit effective aggregation/resolution |
| Agent Harness Design | matrix §6 + `docs/ci/phase11-status-97546b54.md` (no-progress withdrawn) | **partial**; the refactor is not complete |
| Dynamic Evidence Acquisition Design | `docs/ci/phase11-task-67-tool-discovery.md`; `artifacts/phase11/task70-real-zabbix-linux-8c0b64cc/task70-query-investigation-run.json`; `docs/ci/phase11-task-85-prometheus.md` | present; live Zabbix query and real-Prometheus connector/Gateway acceptance, each through a deterministic HTTP provider |
| Entity Relationship Contract | `contracts/schema/entity-identity.v1.schema.json` | TASK-79 adds scoped read routes, explicit temporal `asOf`, metric bindings and fixture-backed source sync |
| RCA Report Contract | `contracts/schema/investigation-report.v1.schema.json` | present; deterministic assessments/ranking, not a causal-proof engine |
| Golden Dataset Schema | `contracts/schema/golden-case.v1.schema.json` + 12-case corpus | present; offline replay boundary and live 12-case Kernel replay |
| UI Acceptance Evidence | `docs/ci/phase11-task-69-investigation-ux.md`; `task69-panel-screenshots` and `task79-entity-screenshots` CI jobs; `apps/ops-web/src/Investigations.tsx` | **implemented, matrix partial**: standalone `/app/investigations` list/detail, provider and budget controls, recorded fact-only execution trace, hypothesis revision history, required loading/empty/partial/failed/cancelled/unavailable-provider/missing-evidence/permission-refused/long-timeline states; entity context with host/source/metric/relation/asOf states; 1440/1024/390 x light/dark x en/zh-CN for the relevant matrices |
| Real Telemetry Evidence | `docs/ci/phase11-task-70-real-zabbix-runner.md`; `tests/ci/task70_real_zabbix.sh`; Linux run `47561080060` (SHA `3558cbf5`, attempt 1); artifact `task70-real-zabbix-3558cbf5459a806ec7ff86f5ed361a631fb806d6`; historical run `47434249249` | **REAL_TELEMETRY_VERIFIED on Linux**: real Zabbix 7.0.32 Event/history, attested Evidence, live `query_metrics` with seven non-empty samples, deterministic investigation, human verdict, 1440/390 captures; no explicit `EvidenceGap` row |
| Second Telemetry Source | `docs/ci/phase11-task-85-prometheus.md`; `.github/workflows/task85-real-prometheus.yml`; `tests/ci/task85_real_prometheus.sh`; GitHub Actions run `47561077668` | **REAL_VERIFIED**: real Prometheus 2.55.1 plus controlled exporter, Kernel/Node/Gateway/OCI connector, actual zero, multi-series, budgets, failures and attested Evidence; deterministic provider, `realModel=NOT_RUN` |
| Real Model Evidence | `docs/ci/phase11-task-82-real-model.md`; `tests/ci/task82/assert_real_model_run.mjs`; `tests/ci/task90/assert_scenario_c.mjs`; `.github/workflows/phase11-real-zabbix.yml` | **REAL_MODEL_PARTIAL in CI**: dispatch run `47682053774` at `b89369dd` (investigation `7d340581`, 4/4 query Evidence cited) and run `47695969759` at `f53d70c6` (Scenario C: poller Incident `ea1130b1`, real-model investigation `a8e7872f`, 2 successful queries, human verdict `CONFIRMED`). Both runs used Magpie `new-api` `deepseek-v4.1-flash` (reported `deepseek/deepseek-v4.1-flash`), both ended `PARTIAL` with unresolved gaps. No v2 corpus or quality benchmark yet. |
| Evaluation Baseline | `scripts/ci/eval-golden.mjs` + `scripts/ci/replay-golden.mjs` + `tests/acceptance/golden_corpus_live.sh`; `artifacts/phase11/golden-corpus-live-2881ade3/` | **live 12-case TEST_FIXTURE baseline**: 12 scored, root accuracy 0, citation coverage 0.3333, correct abstention 0.5833, authz 0, unknown ids 0, 14/14 citations read back; no model quality baseline |
| Golden Dataset (TASK-87 removed) | `tests/acceptance/golden-corpus/cases.json`; `scripts/ci/migrate-golden-v2.mjs` | **REVIEWER DESIGN REMOVED (2026-12-07)**. The 12 cases remain v1; the v2 migrator writes public/private cases and provenance, with no reviewer state, review digest or approval gate. A v2 corpus still needs real evidence inventory rows and cause mappings before a benchmark can run. |
| Security Report | matrix §Provider Risks, TASK-67/66 docs, TASK-70 run log | partial; live source/plugin boundary and secret checks passed, provider-boundary risks remain |
| Known Limitations | this document, §Known limitations | present |

## Layered verdicts

### QUERY_SECURITY — **IMPLEMENTED, PARTIAL ACCEPTANCE**

TASK-75/76/77 established Kernel-owned run identity, trusted incident/source/entity
scope, atomic per-run query reservation, a shared absolute deadline and a commit
fence for late query results. Database counterexamples cover peer-run,
cross-incident, cross-workspace, ended-run and cancellation cases. The recorded
real-Zabbix run used seven non-empty samples. TASK-78 now normalizes only
Kernel-verified Evidence bytes. The remaining limit is deployment scope: the
entity graph can show broader metadata than the `automation_metric_hosts` query
grant, so it never widens query authority.

### RCA_QUALITY — **NOT ESTABLISHED**

The deterministic scorer can evaluate a structured run, and the 12-case corpus,
offline replay boundary and live Kernel replay are wired into CI. The live
12-case `TEST_FIXTURE` baseline scores root accuracy `0`, correct abstention
`0.5833`, citation coverage `0.3333`, authorization violations `0`, and
`qualityClaim: NONE`. The structural no-answer control scores abstention
`0.4167`. Neither is a model-quality baseline; the corpus is still v1.

The human-reviewer design was removed from the dataset contract on 2026-12-07:
no `reviewerState`, `reviewers`, `reviewedAt`, `reviewDigest` or reviewer gate
remains. A case is bound by dataset id/version, its public/private content and
the corpus digest. `TASK-88` now has a fail-closed benchmark harness
(`scripts/ci/benchmark-golden.mjs`,
`contracts/schema/golden-benchmark.v1.schema.json`) that binds dataset
version/digest, scorer commit, prompt and query-policy versions, harness commit,
one model, fixed parameters and every repetition's replay digest, and refuses a
missing repetition, a tampered replay, a fixture adapter or a mixed-model run.
It remains `HARNESS_COMPLETE / NOT_EXECUTED`: the twelve cases are v1, and no
live v2 evidence inventory or retained per-case real-model runs exist yet.

### PRODUCT_ACCEPTANCE — **PARTIAL**

The scenario acceptance on this branch covers a real Zabbix event through
Evidence, dynamic query, deterministic investigation, operator verdict and closure,
plus 1440/390 browser captures. TASK-80/81's explicit gap/query/resolution and
revision lifecycle is implemented and exercised by deterministic provider/database
tests, not by the recorded real-Zabbix run. The standalone Investigation Workspace,
entity context and recorded execution trace are implemented.

Scenario A (real telemetry + deterministic provider through the full
hypothesis → gap → query → resolution → revision → report lifecycle) is **PASS**
on run `47570352140` at `716b0b2c`, and the same real run was rendered in
Chromium at 1440/390 in run `47595157578`; see
`docs/ci/phase11-task-90-golden-path.md`. It does not cover a real-model
investigation or a v2 RCA baseline. TASK-83 adds automatic Zabbix trigger
ingestion, a separate telemetry-to-Evidence chain. The second telemetry source is a connector
and query acceptance (TASK-85). Scenario D is now **PASS** on a real Zabbix + real
Prometheus dual-source bounded investigation (run `47589569184`); see
`docs/ci/phase11-task-90-scenario-d.md`. Scenarios B/C remain blocked by missing
model authorization.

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
measurement. TASK-83 adds automatic Zabbix trigger-to-Event ingestion and real
RECOVERY on Linux run `47576698663`; Scenario A adds the explicit Gap loop on
`47570352140`. A real model and two-node instance failover remain open; this is
real collection, ingestion, recovery and transport, not production observability
readiness.

### INVESTIGATION_READINESS — **PARTIAL, NOT READY**

Implemented and tested: Incident/Evidence/Human Verdict authority; bounded
InvestigationRun; hypotheses/citations; TASK-62 gaps/verifications/report snapshots;
TASK-64 source-native entities and bounded topology; TASK-67 gated query tool,
plugin transport and shared Evidence writer; TASK-71 corpus/scorer/replay runner.

Now implemented and verified: TASK-65's budget-safe no-progress stop (`STOPPED` /
`NO_PROGRESS`), TASK-68's bound correlation/direct verification and deterministic
`CORRELATED` candidate ranking, TASK-78's trusted typed QueryResult projection,
TASK-79's scoped Entity API/temporal topology, TASK-80/81's explicit
`DECLARE_HYPOTHESIS -> DECLARE_GAP -> query -> RESOLVE -> REVISE_HYPOTHESIS`
lifecycle, TASK-83's event/correlation identity separation plus automatic trigger
ingestion, and TASK-86's structured v2 evaluation semantics. A live `query_metrics` boundary run against real Zabbix
through the deterministic HTTP provider remains the event-to-verdict telemetry
proof; TASK-85 adds a second-connector query/Evidence proof against real
Prometheus.

Still missing: a production Prometheus deployment, a real-model RCA run, and an
evaluation baseline with a v2 ground-truth corpus. Scenario A closes the recorded
real-Zabbix Gap/query/resolution/revision loop through a deterministic provider;
TASK-83 adds automatic trigger-to-Event ingestion and real RECOVERY; TASK-84 adds
physical-contention telemetry; TASK-85 adds a second connector. The standalone
`/app/investigations` workspace, entity context and execution trace exist and
reuse the shipped panel.

### REAL_MODEL_READINESS — **REAL_MODEL_PARTIAL**

The TASK-82 CI run (`47682053774`, exact head `b89369dd`) called a real model
through the OpenAI-compatible adapter and the real Zabbix path. The provider
reported `deepseek/deepseek-v4.1-flash`; the run made four successful
`query_metrics` calls, wrote four attested Evidence rows and cited all four in
the final answer. The independent assertion checks reported usage, model
identity, query budget and citation ownership. The model left an unresolved
gap and the investigation ended `PARTIAL`; that is why this is not a complete
RCA or a quality claim. No v2 corpus or real-model benchmark exists yet.

## Known limitations

- Query Gateway entity scope remains deployment-bound to the source's
  `automation_metric_hosts`; TASK-79's entity graph does not itself widen a
  metric query.
- TASK-78 normalizes verified query results into the contracted typed
  series/point/usage shape and keeps raw provider JSON out of the model context.
  The real Zabbix acceptance was not rerun at this slice; live two-node
  verification of the typed projection remains open.
- TASK-79 adds scoped entity read routes and a minimal Investigation Workspace
  entity context. A scheduled entity sync, a full topology editor and a live
  Zabbix metadata run remain open.
- TASK-83 separates Event identity from `correlationKey` and adds a bounded
  automatic trigger poller; its real Linux run (`47576698663`) ingested a fresh
  PROBLEM event, a real RECOVERY event onto the same Incident, and a deduplicated
  repeat.
- TASK-84's isolated cgroup/quota CPU-contention harness passed its Linux run
  (`47556434293`, attempt 1, head `dc5fa6e3`, artifact
  `task84-physical-fault-95fc9bbfb4aec6bce05e5b8cd7fd7dcde2072f57`); it is a
  test-only physical-contention observation, not a production or hardware-failure
  drill. TASK-85's Prometheus connector passed its real-container CI acceptance;
  local Docker execution is still unavailable. A v2 corpus and TASK-88's
  real-model benchmark are not complete.
- The live replay runner exercises the real Kernel and deterministic
  `TEST_FIXTURE` provider. It does not call a real model, and its baseline is
  not a golden quality result; the corpus is v1.
- The Prometheus second connector is implemented with a provider-neutral source
  query envelope and registered metric templates. Its real-container CI
  acceptance passed on `3558cbf5`; the connector does not yet run against a
  production Prometheus deployment.
- No two-node automation rebind; no real-model acceptance.

## Bottom line

### TASK-91 layered verdicts at `9d519f16`

This table is the TASK-91 snapshot after TASK-84 (`fd631329`), TASK-85
(`678557dd`) and TASK-83/TASK-90 Scenario A (`57d6da14`) merged into
`phase11/ai-investigation`. It keeps the pre-merge snapshot at `9d519f16` in
history; the reason cells below are updated. The verdicts do not rise: a
real-model run and a v2 RCA corpus are still missing, and TASK-84 is a
test-only physical-contention observation.

| Layer | Verdict | Reason |
|---|---|---|
| `PLATFORM_READINESS` | **NOT READY** | TASK-56/57 remain `BLOCKED_AUTH`; no staging acceptance. |
| `OBSERVABILITY_READINESS` | **PARTIAL** | Real Zabbix collection/query, automatic trigger-to-Event ingestion and real RECOVERY (`47576698663`), TASK-84 physical-contention run (`47556708973`) and TASK-85 real-Prometheus connector (`47561697545`) verified. No production Prometheus deployment, so a higher verdict is not justified. |
| `QUERY_SECURITY` | **IMPLEMENTED, PARTIAL ACCEPTANCE** | Trusted execution context, entity scope, budget/cancellation fence and typed verified result; live entity/binding breadth remains deployment-bound. |
| `INVESTIGATION_READINESS` | **PARTIAL, NOT READY** | Gap/Revision/execution trace implemented; Scenario A proves the real-Zabbix loop with a deterministic provider; TASK-82 proves a real-model query path and ends `PARTIAL` with an unresolved gap. |
| `REAL_MODEL_READINESS` | **REAL_MODEL_PARTIAL** | Real Magpie `new-api` + real Zabbix CI run passed the independent assertion at `b89369dd`; the model itself left an unresolved gap, and RCA quality remains absent. |
| `RCA_QUALITY` | **NOT ESTABLISHED** | Only a TEST_FIXTURE baseline; the corpus is v1 and no v2 corpus or real-model benchmark exists. |
| `PRODUCT_ACCEPTANCE` | **PARTIAL** | Scenario A PASS (`47570352140`); Scenario C chain PASS (`47695969759`, head `f53d70c6`); Scenario D PASS (`47589569184`); TASK-82 real-model runs `47682053774` and `47695969759` both end `PARTIAL`; a v2 corpus is still missing; UX matrix is implemented. |
| `RELEASE_STATUS` | **NO_GO** | Phase 10 external authorization remains outstanding and Phase 11 has unmet product gates. |

### Gate state at `1205d2da` (all workflows green)

On PR #309 at exact head `1205d2da84ad858d23e03155ffe5ff158779e8a8`, all
twelve workflow runs completed **success**: `ci` `47698317577`,
`plugin-lifecycle` `47698317562`, `g12-acceptance` `47698317523`,
`phase11-real-zabbix` `47698317661`, `phase11-physical-fault` `47698317545`,
`task85-real-prometheus` `47698317672`, `task90-scenario-d` `47698317595`,
`data-foundation` `47698317630`, `platform-linux-acceptance` `47698317517`,
`runtime-conformance` `47698317541`, `reliability` `47698317527` and
`typed-pipeline-contracts` `47698317560`. Inside `ci` `47698317577`, all jobs
including `ci-gate` passed.

That green set is a build/test gate, not a release verdict. It does not create a
v2 corpus, a benchmark number, Phase 10 credentials or a release approval.

Later code added a Zabbix boundary fix (`6e78fcc2`: drop sub-second samples past
the requested window instead of returning a sample the Kernel must reject) and
one more real-model dispatch (`47736120378`) failed on
`MODEL_RESPONSE_INVALID` before querying. That is a model-output failure, not a
plugin or Kernel regression; the deterministic `phase11-real-zabbix` PR run on
the same SHA passed.

### Earlier green snapshot at `69756c22` (historical)

On PR #309 at `69756c22`, every check also passed (`ci.yml` run `47581755895`;
`plugin-lifecycle.yml` run `47581755780`; `phase11-real-zabbix.yml`, real-Prometheus,
data-foundation, g12-acceptance, platform-linux-acceptance, reliability, contracts
and the remaining workflows all completed **success**). The only non-success
statuses were the two optional screenshot jobs, which the gate contract marks
fixed and skipped. `conformance` attempt 1 hit the known Maven `dependency:list`
600 s timeout; attempt 2 passed. Inside `ci.yml`, `task69-panel-screenshots`
and `task79-entity-screenshots` completed success on the earlier non-skipped run;
the final run's `spec-coverage`, `ci-governance`, `acceptance`, `golden-path`,
`legacy-regression`, `linux-runtime` and `ci-gate` all pass.

There is now a real-model chain (`f53d70c6`) and a real dual-source run
(`47589569184`), but still no v2 corpus and no real-model
quality baseline. `RCA_QUALITY` and `RELEASE_STATUS` are unchanged.

**Phase 11 is not release-ready.** The branch now has a real Zabbix telemetry
Golden Path, a live bounded query transport with non-empty samples, typed verified
QueryResults, a scoped Entity API with temporal topology, an explicit Gap/Revision
lifecycle, an execution trace, a standalone `/app/investigations` workspace, a real
Chromium entity matrix, deterministic RCA ranking and structured v2 evaluation
semantics. It now also has a real-Prometheus connector/query/Evidence proof
through the shipped OCI plugin and Gateway. It still lacks a real model result, a
production Prometheus deployment, a v2 golden corpus and a real-model RCA
benchmark. Automatic Zabbix trigger ingestion and real RECOVERY are verified
(`47576698663`), Scenario A verifies the real-Zabbix Gap loop with a
deterministic provider (`47570352140`), and Scenario D verifies a real Zabbix +
real Prometheus dual-source investigation (`47589569184`). The Roadmap Scope Gate
is unchanged, and this branch does not enter the 0.1.0 release line.
