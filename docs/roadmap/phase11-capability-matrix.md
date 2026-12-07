# Phase 11 Capability Matrix — TASK-61 Audit

Status: read-only capability audit. This is not a release certification and it does not
authorize Phase 11 implementation.

Audit base: `phase11/ai-investigation` at
`954430a5a530d98f660e15e3e293bc5f3e0ca57b` (same commit as `origin/main` at audit time).
Date: 2026-12-04. Working tree was clean at the start of the audit.

Method: read the required Kernel modules, tests, OpenAPI contracts, Zabbix plugin, Ops Web
investigation model and panel, ADR, and roadmap documents. No tests were executed for this
audit; "acceptance evidence" below means a committed report, script, receipt, or recorded
test result, not a rerun by this audit. No code, contract, or migration was changed.

## Status semantics

| Status | Meaning in this document |
|---|---|
| `REAL_VERIFIED` | The capability has recorded end-to-end acceptance against a real HTTP Kernel and real PostgreSQL, and any external dependency named by the capability was real. |
| `IMPLEMENTED` | The capability exists in production code and has meaningful automated coverage, but the accepted evidence is not a real external end-to-end verification. |
| `PARTIAL` | The core path exists, but a contract, required behavior, or acceptance dimension is incomplete. |
| `FIXTURE_ONLY` | The behavior was exercised only with a deterministic test adapter, local protocol fixture, or test-injected input. This is not real-source verification. |
| `REAL_MODEL_PARTIAL` | A real model answered through the configured provider and passed the protocol/evidence checks, but its own result was not a complete diagnosis (for example an unresolved gap). |
| `BLOCKED` | The code path exists but cannot be exercised without missing credentials or deployment configuration. |
| `NOT_IMPLEMENTED` | No product implementation or acceptance artifact exists. |

## Summary

| # | Capability | Status | Acceptance evidence |
|---|---|---|---|
| 1 | Incident lifecycle and deduplication | `PARTIAL` | Real lifecycle and claim tests; event-ingest contract gaps remain. |
| 2 | Evidence append, content digest, attestation | `REAL_VERIFIED` | Recorded HTTP/PostgreSQL acceptance: trusted evidence 51/0, content 84/0. |
| 3 | Telemetry event ingest | `REAL_VERIFIED` | TASK-83's Kernel poller ingested a fresh real Zabbix PROBLEM event into an Incident with attested Evidence, a deduplicated repeated poll, and a real RECOVERY event onto the same Incident (`47570352140`). |
| 4 | Zabbix collector | `REAL_TELEMETRY_VERIFIED` | Real Zabbix 7.0.32 Event, `history.get`, attested Evidence and automatic trigger-to-Event ingestion on 2026-12-05; the metric fault remains a labelled `CONTROLLED_TRAPPER_TELEMETRY` drill. |
| 5 | Automatic collection and Evidence effect | `FIXTURE_ONLY` | Real job/lease/effect path, but the Event is test-injected and the Zabbix upstream is a fixture. |
| 6 | Investigation run | `REAL_VERIFIED` | Scenario A (`47570352140`) proves the full hypothesis → gap → attested query → resolution → revision → report lifecycle against real Zabbix; Scenario D (`47589569184`) runs one bounded investigation over real Zabbix and real Prometheus; TASK-82 CI (`47682053774`, `b89369dd`) adds a real-model investigation (`7d340581-f611-44cc-8b82-ca04e2dc761d`) with four attested queries and four cited query Evidence rows, ending `PARTIAL` with an unresolved gap; Scenario C (`47695969759`, `f53d70c6`) runs a real model on the poller's automatically ingested Incident (`ea1130b1…`) and records a human `CONFIRMED` verdict, also ending `PARTIAL`. |
| 7 | Hypothesis and supporting/contradicting evidence | `PARTIAL` | Citation guards, explicit EvidenceGap/Query/Resolution, revision history, typed QueryResult, bound verification and deterministic candidate ranking exist; real-model quality remains unmeasured. |
| 8 | Human review and incident verdict | `REAL_VERIFIED` | Recorded real-HTTP review/verdict acceptance; review cannot create a verdict. |
| 9 | HTTP model provider | `REAL_MODEL_PARTIAL` | Real Magpie `new-api` model through the OpenAI-compatible adapter, with `actualModelId` and reported usage; CI runs `47682053774` at `b89369dd` and `47695969759` at `f53d70c6` both ended `PARTIAL` with unresolved model gaps. |
| 10 | Agent budget | `PARTIAL` | Run budgets, a first-class `maxQueries` ceiling, the per-run telemetry-query budget and a live query run exist; the local real-model run exercised reported prompt/completion usage and remained within its query ceiling. The token budget has not been run against multiple providers or a reviewed corpus. |
| 11 | Cancellation | `IMPLEMENTED` | Cancellation observed between steps; the FINAL path re-checks cancellation before any hypothesis write, with a DB-backed counterfactual. |
| 12 | Related context | `PARTIAL` | Only `incident_index`; config-gated, not a general related-context source. |
| 13 | Investigation UI | `IMPLEMENTED` | Real Chromium panel/entity matrices at 1440/1024/390 in light/dark and en/zh-CN, standalone `/app/investigations`, Gap/Revision/execution trace, entity context, query budget and distinct configured-alias/actual-model labels; no reviewed real-model UX baseline exists. |
| 14 | Fault evaluation dataset | `PARTIAL` | Structured v2 evaluator/replay contract and 12-case corpus exist. The committed live baseline is TEST_FIXTURE only and ground truth is DRAFT; no reviewed dataset or model/real-source RCA quality baseline. |
| 15 | Prometheus second source | `REAL_VERIFIED` | Real Prometheus plus controlled exporter through the shipped OCI connector, Kernel, Node proxy and Gateway; actual zero, multi-series, budgets, source failure, wrong entity and digest mismatch are covered (GitHub Actions `47561077668`). Provider is deterministic and `realModel=NOT_RUN`. |

## Implementation progress since the audit

| task | commit | what actually landed | what remains |
|---|---|---|---|
| TASK-62 domain contract | `8d6246a8` | `EvidenceGap`, `Verification`, `ReportSnapshot` schema + additive migration 0038 + same-run/same-incident guards + run view loaders; hypothesis gap codes and cited evidence now materialise Gaps/Verifications; 68/68 investigation tests on a fresh PostgreSQL | no operator-authored gap editing; no cascade beyond the run |
| TASK-63 query core | `813f218f` + TASK-78 | QuerySpec/Result schema, closed signal vocabulary, fingerprint, atomic per-run query budget (migration 0039), typed verified QueryResult, explicit aggregation support | real Zabbix two-node validation of the typed projection remains open |
| TASK-64 entity core | `7a36ae22` + TASK-79 | source-native Entity identity, temporal Relations, bounded subgraph, scoped HTTP API, Zabbix host/item metadata sync, metric bindings and entity-context UI | no live Zabbix metadata run; no scheduled sync; no CMDB/topology editor |
| TASK-78 typed QueryResult | `da4ca6c5` | verified-bytes normalizer, real zero vs absent, distinct EMPTY/NO_DATA/PARTIAL/UNKNOWN/UNAVAILABLE/TIMEOUT, explicit UNSUPPORTED, dual digests, model-safe projection | live two-node real-Zabbix validation not rerun |
| TASK-79 entity API and temporal topology | `9d519f16` | scoped list/detail/relations/subgraph API, explicit `asOf` validity in traversal, Zabbix host/item metadata sync, source-native metric bindings, Investigation Workspace entity context, fixture-backed sync/type tests and browser matrix | no live Zabbix metadata run; sync is an explicit endpoint, not a scheduled job; no CMDB/topology editor |
| TASK-80/81 explicit gap lifecycle | `f68c79ae` + TASK-89 | DECLARE_GAP/REVISE_HYPOTHESIS, Kernel-assigned gap ids, query binding, attested resolution, unresolved gaps in the report, recorded execution trace | real-Zabbix live run has no explicit Gap; quality depends on the model |
| TASK-83 correlation identity and automatic ingest | `bc56881f` + this branch | Event identity vs alert correlationKey, legacy fallback, recovery/human-verdict preservation, additive migrations 0047/0049, bounded `/events/poll`, durable `kernel.event_poll_checkpoints`, `SOURCE_EVENT`, Kernel poller and diagnostics | real Linux run `47564976131` (head `7767e050`): fresh Zabbix PROBLEM `7` -> poller incident `7185d97f…` -> attested Evidence `c0ae5a4a…`; repeated poll stayed at 1 Event / 1 Incident; no RECOVERY acceptance yet |
| TASK-84 physical fault scenario | `dc5fa6e3` | isolated cgroup-quota workload, bounded burners, passive Zabbix Agent cgroup counters, host-side latency/throughput samples, strict evidence verifier and counterexamples, bounded recovery settle; Linux run `47556434293` attempt 1, artifact `task84-physical-fault-95fc9bbfb4aec6bce05e5b8cd7fd7dcde2072f57` | real run passed: 0.5-core quota, fault CPU utilization 0.9983, 100 throttled periods, latency p95 36.70→149.39→41.89 ms, recovery ratios 1.14 latency / 0.985 CPU; not a hardware-failure or production drill; no committed binary proof bundle |
| TASK-86 evaluation semantics | `b6c075da` | structured v2 scorer/replay contract, cause ids/ranks, evidence inventory, reviewer/provenance metadata; v1 explicitly HEURISTIC_V1 | no reviewed non-DRAFT corpus and no real-model benchmark |
| TASK-88 benchmark harness | this branch | benchmark manifest schema, fail-closed runner and 12 refusal tests: dataset version/digest, scorer commit, prompt/query-policy version, harness commit, one model, fixed parameters, every repetition's replay digest; refuses DRAFT corpus, missing/tampered runs, fixtures and mixed models; stricter verified-citation precision, top-k recall, explicit denominators and bound gap resolution | TASK-87 excluded by owner; harness complete, no reviewed corpus, so no real benchmark; `qualityClaim` stays NONE |
| TASK-66 provider slice | `17a59a86` + current branch | 256 KiB body bound; missing usage becomes `UNKNOWN`; output-token cap also capped by remaining run tokens; explicit `tool_calls` rejection; deadline-bounded 429 retry; post-provider cancellation check; error redaction; unit + real local HTTP counterfactuals | all eight listed provider-hardening risks have code/counterfactual coverage; no real model call, so `REAL_MODEL_VERIFIED` remains unclaimed |
| TASK-68 RCA report | `7773db13` + current branch | deterministic `opsweave.investigation-report/v1` projection with sha256 digest; bound correlation/direct verification; deterministic `CORRELATED` candidate ranking; persisted once per run | no counterfactual/intervention engine beyond direct observation; no model-quality RCA |
| TASK-71 golden eval | `859a814a` + current branch | 12-case corpus, `golden-case/v1` schema, deterministic scorer + counterfactuals, offline replay boundary, live Kernel replay through the 12 cases, and a committed TEST_FIXTURE baseline | baseline is fixture-only (root accuracy 0, citation coverage 0.3333); no model or real-source quality baseline; ground truth DRAFT |
| TASK-85 Prometheus second source | this branch | separate Prometheus connector, provider-neutral `telemetry-source-query/v1`, registered templates, bounded template-generated PromQL, canonical QueryResult, unit/socket tests and a successful real-Prometheus Actions run (`47561077668`, head `3558cbf5`) | CI uses a controlled exporter and deterministic HTTP provider; no arbitrary PromQL, production Prometheus deployment or real-model run |
| TASK-90 Scenario C | this branch | `tests/ci/task90/assert_scenario_c.mjs` binds the real-model run to the poller's Incident, not a harness-created duplicate; the harness now retains the run JSON and refuses to claim the chain otherwise | real CI pass (`47695969759`, `f53d70c6`): poller Incident `ea1130b1`, real model `a8e7872f`, two attested queries, human verdict `CONFIRMED`, model still `PARTIAL` with two open gaps |
| TASK-90 Scenario D | this branch | one workspace, one Node runtime, both shipped OCI connectors, one bounded investigation that queries a real Zabbix source and a real Prometheus source, with independent assertion and counterexamples | real dual-source CI pass (`47589569184`); deterministic provider, isolated stacks, no production correlation claim |
| TASK-73/91 closeout | `a26eb20c` + this branch | layered readiness with explicit gaps and current evidence | PLATFORM NOT READY, OBSERVABILITY PARTIAL, INVESTIGATION PARTIAL, REAL_MODEL BLOCKED_AUTH, RCA_QUALITY NOT ESTABLISHED, RELEASE NO_GO |

These are implementation facts, not a release certification. The branch remains a
research branch and does not enter the 0.1.0 release line; the Roadmap Scope Gate is
unchanged.

## 1. Incident Lifecycle and Deduplication

- **Requirement.** An incident is the authoritative record of a failure, with the lifecycle
  `OPEN -> INVESTIGATING -> CONCLUDED -> CLOSED`, no reopening, and natural-key deduplication
  for reported failures. The human rule is in `docs/design/g11-incident/incident-adr.md:111`;
  the automation Event and active-incident identity rules are in
  `docs/adr/ADR-019-event-identity-and-dedup.md:47`.
- **Implementation.** Manual/API creation uses an insert conflict followed by a scoped re-read
  (`apps/kernel/src/incidents.rs:1026`); the first evidence append moves the row to
  `INVESTIGATING` (`apps/kernel/src/incidents.rs:1598`); closure requires a signed verdict
  (`apps/kernel/src/incidents.rs:1809`). Automation ownership uses a row lock and revision
  compare-and-set (`apps/kernel/src/incident_claims.rs:208`). Event ingest deduplicates at the
  Event and active-incident layers (`apps/kernel/src/telemetry_events.rs:240`).
- **API contract.** `POST/GET /api/v1/incidents` and the claim queue/claim/close routes are
  declared in `contracts/openapi/incident-v1.yaml:111`,
  `contracts/openapi/incident-v1.yaml:209`, and
  `contracts/openapi/incident-v1.yaml:558`. The Event endpoint is in
  `contracts/openapi/telemetry-event-v1.yaml:16`.
- **Persistence.** `kernel.incidents` and its status/source/native-key columns are in
  `apps/kernel/migrations/0016_g11_incidents.sql:11`; automation source identity and
  `recurrence_of` are in `apps/kernel/migrations/0026_g13b0_source_registry_and_event_identity.sql:66`;
  the active-state partial unique index is in
  `apps/kernel/migrations/0028_event_automation_identity.sql:33`.
- **Authorization.** Human writes call `require_operator`
  (`apps/kernel/src/incidents.rs:629`); reads require workspace membership and apply the
  role row rule (`apps/kernel/src/scope.rs:82`). Event ingest requires an automation principal
  with `EVENT_INGEST` and a source/workspace match
  (`apps/kernel/src/telemetry_events.rs:166`).
- **Tests.** DB-backed tests cover create replay
  (`apps/kernel/src/incidents_tests.rs:473`), closure invariants
  (`apps/kernel/src/incidents_tests.rs:1207`), claim races
  (`apps/kernel/src/incident_claims.rs:762`), Event retries
  (`apps/kernel/src/telemetry_events.rs:1115`), 64-way concurrent Event creation
  (`apps/kernel/src/telemetry_events.rs:1049`), recurrence
  (`apps/kernel/src/telemetry_events.rs:1234`), and workspace/source isolation
  (`apps/kernel/src/telemetry_events.rs:1309`).
- **Acceptance evidence.** Recorded results include `g12_lifecycle.sh` 88 passed / 0 failed
  (`docs/acceptance/g12-post-merge-hardening.md:146`) and a real Node/OCI chain through
  Event -> Claim -> Investigation -> Verdict -> Close
  (`tests/ci/g13a1_gateway_e2e.sh:447`). The committed release receipt records
  `g13a1-gateway`, `g13b14-claim`, and related jobs as successful in run `47160916511`
  (`docs/ci/evidence/release-receipt-cfdf33e5.json:26`).
- **Missing behavior.** The Event contract requires `409 EVENT_IDEMPOTENCY_CONFLICT` for the
  same key with a different digest (`docs/design/g13-b0/event-contract.md:24`), but the
  existing-event return does not compare `payload_digest`
  (`apps/kernel/src/telemetry_events.rs:190`). A `late=true` PROBLEM still creates an
  automation job (`apps/kernel/src/telemetry_events.rs:393`), contrary to the Event contract's
  "late does not trigger collect" rule (`docs/design/g13-b0/event-contract.md:62`). Rejected
  ingests return before writing the contract's `REJECTED` audit row
  (`docs/design/g13-b0/event-contract.md:72`; accepted-only write at
  `apps/kernel/src/telemetry_events.rs:427`). The OpenAPI incident source enum still names
  only `MANUAL|API` (`contracts/openapi/incident-v1.yaml:699`), while the database and
  automation path create `ZABBIX` incidents
  (`apps/kernel/migrations/0026_g13b0_source_registry_and_event_identity.sql:78`).
- **Reuse strategy.** Keep the existing incident authority, claim queue, closure rules, and
  Event identity. Fix the Event contract behavior and the stale OpenAPI enum rather than
  creating a second incident model or a separate automation incident authority.

## 2. Evidence Append, Content Digest, and Attestation

- **Requirement.** Evidence append is idempotent, cannot raise trust on replay, stores bounded
  bytes with a Kernel-computed digest, serves only fixity-checked bytes, and permits
  `SOURCE_ATTESTED` only after an adapter HMAC verifies. See
  `docs/design/g12-evidence/evidence-content-adr.md:77` and
  `contracts/openapi/incident-v1.yaml:317`.
- **Implementation.** The shared writer validates content and trust before SQL
  (`apps/kernel/src/incidents.rs:1306`); content is inserted in the same transaction as the
  evidence row (`apps/kernel/src/incidents.rs:1583`); the server derives `sha256:<hex>` from
  the bytes it stored (`apps/kernel/src/incidents.rs:2592`); the read path recomputes digest
  and byte length and refuses a mismatch (`apps/kernel/src/incidents.rs:2533`). v2
  attestation verification is in `apps/kernel/src/incidents.rs:2323`; v1 is recognized and
  refused for new writes (`apps/kernel/src/incidents.rs:2383`).
- **API contract.** Evidence list/append and content download are declared at
  `contracts/openapi/incident-v1.yaml:317` and
  `contracts/openapi/incident-v1.yaml:445`. The content response carries
  `X-Evidence-Digest`, `X-Evidence-Bytes`, and `X-Evidence-Content-Type`
  (`contracts/openapi/incident-v1.yaml:472`).
- **Persistence.** `kernel.incident_evidence` and its idempotency tuple are in
  `apps/kernel/migrations/0016_g11_incidents.sql:47`; verified trust and the verdict snapshot
  are in `apps/kernel/migrations/0017_g12_evidence_trust.sql:34`; immutable content is in
  `apps/kernel/migrations/0018_g12_evidence_content.sql:40`; the automation-job effect key is
  in `apps/kernel/migrations/0033_automation_evidence_effect_identity.sql:37`.
- **Authorization.** Append requires operator (`apps/kernel/src/incidents.rs:673`); content
  read reuses the incident predicate (`apps/kernel/src/incidents.rs:830`). Viewer/operator/
  admin handler coverage is in `apps/kernel/src/incidents_tests.rs:3121`.
- **Tests.** The golden attestation vector is tested at
  `apps/kernel/src/incidents_tests.rs:264`; v1 refusal at
  `apps/kernel/src/incidents_tests.rs:2884`; byte-for-byte stored/attested evidence at
  `apps/kernel/src/incidents_tests.rs:2539`; forged/stale/moved attestations at
  `apps/kernel/src/incidents_tests.rs:2940`; replay cannot upgrade trust at
  `apps/kernel/src/incidents_tests.rs:3057`; content immutability at
  `apps/kernel/src/incidents_tests.rs:4122`.
- **Acceptance evidence.** Recorded real-HTTP/PostgreSQL results are
  `g12_trusted_evidence.sh` 51/0 and `g12_evidence_content.sh` 84/0
  (`docs/acceptance/g12-post-merge-hardening.md:144`). The content script covers server
  digest, corruption detection, XSS/SSRF canaries, and post-verdict evidence
  (`tests/acceptance/g12_evidence_content.sh:236`).
- **Missing behavior.** No API-visible gap was found. Residual hardening: only content bytes
  have a database write-once trigger; evidence metadata is protected by the handler, not a
  trigger. Content is inline and bounded to 64 KiB
  (`apps/kernel/src/incidents.rs:82`), so a future large artifact needs an ADR rather than a
  larger `bytea`.
- **Reuse strategy.** Every Phase 11 collector must use this writer and verification path.
  Do not add a second evidence table, a model-computed digest, or a trust field chosen by a
  plugin.

## 3. Telemetry Event Ingest

- **Requirement.** A normalized `PROBLEM`/`RESOLVED` Event enters through
  `POST /api/v1/telemetry/events`, with an automation principal, source/workspace binding,
  canonical payload digest, idempotency, incident dedup, and `late` semantics. See
  `contracts/openapi/telemetry-event-v1.yaml:16` and
  `docs/design/g13-b0/event-contract.md:10`.
- **Implementation.** The handler authenticates the principal and consumes the operation
  (`apps/kernel/src/telemetry_events.rs:160`); validation and digest recomputation are in
  `apps/kernel/src/telemetry_events.rs:61`; the transactional Event/Incident/job write is in
  `apps/kernel/src/telemetry_events.rs:240`.
- **API contract.** The route is registered at `apps/kernel/src/routes.rs:140`. The OpenAPI
  description still says "This is not implemented until G13-B1"
  (`contracts/openapi/telemetry-event-v1.yaml:6`), which is stale on this branch; the request
  schema requires a JSON object payload with at most 64 properties
  (`contracts/schema/telemetry-event.v1.schema.json:59`).
- **Persistence.** `kernel.telemetry_sources`, `kernel.telemetry_events`, and
  `kernel.automation_principals` are in
  `apps/kernel/migrations/0026_g13b0_source_registry_and_event_identity.sql:41`; the Event
  unique key is `(workspace_id, source_id, idempotency_key)`
  (`apps/kernel/migrations/0026_g13b0_source_registry_and_event_identity.sql:113`); the job
  table is in `apps/kernel/migrations/0030_automation_jobs.sql:16`.
- **Authorization.** Only an `owa1`/automation principal with `EVENT_INGEST` is accepted;
  the body's workspace/source must match the principal
  (`apps/kernel/src/telemetry_events.rs:166`). The principal is verified against the stored
  node generation, instance, and source registry (`apps/kernel/src/automation.rs:489`).
- **Tests.** Unit coverage for key stability and digest mismatch is at
  `apps/kernel/src/telemetry_events.rs:1382`; real-PostgreSQL tests cover duplicate retries
  (`apps/kernel/src/telemetry_events.rs:1115`), 64-way distinct-key concurrency
  (`apps/kernel/src/telemetry_events.rs:1049`), out-of-order RESOLVED
  (`apps/kernel/src/telemetry_events.rs:1189`), recurrence
  (`apps/kernel/src/telemetry_events.rs:1234`), and workspace/source scoping
  (`apps/kernel/src/telemetry_events.rs:1309`).
- **Acceptance evidence.** The real Kernel/Node/OCI harness posts an Event and checks
  idempotent replay (`tests/ci/g13a1_gateway_e2e.sh:493`); the release receipt records
  `g13a1-gateway` success (`docs/ci/evidence/release-receipt-cfdf33e5.json:26`). This is a
  synthetic Event generated by the harness, not a real Zabbix trigger.
- **Missing behavior.** Same key plus changed payload is not rejected as
  `EVENT_IDEMPOTENCY_CONFLICT` (`apps/kernel/src/telemetry_events.rs:190`); the request body
  is Rust-deserialized into an optional/arbitrary `Value` and does not enforce the contract's
  required object and property count (`apps/kernel/src/telemetry_events.rs:30`); late
  PROBLEM Events still enqueue collection (`apps/kernel/src/telemetry_events.rs:393`); and
  rejected ingests do not produce the required `REJECTED` audit row. The contract's
  "not implemented" introduction is also stale.
- **Reuse strategy.** Reuse the Event table, key derivation, and durable job handoff. Treat
  the Event payload as display-only metadata, never Evidence, and fix the contract
  enforcement before exposing Event ingest to a real collector.

## 4. Zabbix Collector

- **Requirement.** The Zabbix plugin owns Zabbix-specific registration, credential binding,
  probe, inventory, bounded metric collection, and v2 evidence attestation. The Kernel must
  not learn Zabbix tables or credentials. See
  `contracts/openapi/zabbix-source-v1.yaml:13` and
  `contracts/openapi/zabbix-source-v1.yaml:311`.
- **Implementation.** Source CRUD/probe is in
  `plugins/zabbix-source/backend/server.mjs:476`; hosts/items in
  `plugins/zabbix-source/backend/server.mjs:579`; collection in
  `plugins/zabbix-source/backend/server.mjs:616`; attestation in
  `plugins/zabbix-source/backend/server.mjs:661`. Collection semantics, budgets, SSRF
  protection, 64 KiB evidence snapshots, and signing are in
  `plugins/zabbix-source/backend/zabbix.mjs:453`,
  `plugins/zabbix-source/backend/zabbix.mjs:855`, and
  `plugins/zabbix-source/backend/zabbix.mjs:959`.
- **API contract.** The plugin surface is `/sources`, `/sources/{id}/probe|hosts|items|collect`,
  and `/collections/{id}/attestation` (`contracts/openapi/zabbix-source-v1.yaml:50`).
- **Persistence.** Plugin-owned `zabbix_sources`, `zabbix_source_audit`, and
  `zabbix_collections` are in `plugins/zabbix-source/backend/storage.mjs:95`; collection
  retention is 24 hours with a 500-collection workspace cap
  (`plugins/zabbix-source/backend/storage.mjs:29`).
- **Authorization.** Only Kernel-signed contexts are accepted
  (`plugins/zabbix-source/backend/identity.mjs:65`); operations require plugin scopes and a
  matching workspace/source (`plugins/zabbix-source/backend/server.mjs:251`); automation
  collection and attestation require `SOURCE_COLLECT`/`EVIDENCE_APPEND`
  (`plugins/zabbix-source/backend/server.mjs:661`). Credential references and endpoint
  bindings are enforced at `plugins/zabbix-source/backend/credential-binding.mjs:83`.
- **Tests.** Semantic tests cover probe separation, typed absence, PARTIAL, budget clamping,
  digest stability, SSRF, and 64 KiB bounding
  (`plugins/zabbix-source/backend/zabbix.test.mjs:150`); real-socket automation
  collect/attestation and cross-workspace refusal are in
  `plugins/zabbix-source/backend/server.test.mjs:566`; real-PostgreSQL storage and retention
  tests are in `plugins/zabbix-source/backend/storage.test.mjs:68`.
- **Acceptance evidence.** The contract-only audit was superseded on 2026-12-05 by a real
  Zabbix 7.0.32 run. `tests/ci/task70_real_zabbix.sh` started an isolated Zabbix stack,
  provisioned a real host/item/trigger, pushed a controlled trapper baseline and
  saturation, and drove the existing Kernel/Node/OCI/plugin path. The committed summary
  `artifacts/phase11/task70-real-zabbix-linux-8c0b64cc/task70-run-summary.json` records
  `zabbix=VERIFIED`, `realTelemetry=REAL_TELEMETRY_VERIFIED`, real event `6`, seven
  `history.get` rows, and a live `query_metrics` invocation that wrote Evidence
  `e565ddc2-...` with seven non-empty samples. The fault is labelled
  `CONTROLLED_TRAPPER_TELEMETRY`, not a physical CPU sample. The live run does not create
  an explicit `EvidenceGap` row before the query.
- **Missing behavior.** No `problem.get` or `event.get` ingestion path exists in the plugin:
  the TASK-70 run injected the Event through the existing ingest API after confirming the
  real Zabbix problem event. Automatic trigger-to-Event acquisition is still missing. The
  contract's security schemes name
  cookie and workload bearer only, while automation requests use
  `x-opsweave-automation-context` (`contracts/openapi/zabbix-source-v1.yaml:44`). The plugin
  also permits an empty filtered `itemIds` list to reach `collect`
  (`plugins/zabbix-source/backend/server.mjs:630`), despite the contract requiring at least
  one item (`contracts/openapi/zabbix-source-v1.yaml:342`). Principal-local budget is not
  carried into the plugin's collection policy.
- **Reuse strategy.** Reuse this plugin's source registry, credential binding, SSRF policy,
  bounded `history.get`, and v2 attestation. Add trigger/event acquisition and local budget
  enforcement in the plugin; do not move Zabbix knowledge into the Kernel or add a second
  collector framework.

## 5. Automatic Collection and Evidence Effect

- **Requirement.** A `PROBLEM` Event must create a durable job that performs bounded
  collection, obtains a v2 attestation, and appends Evidence exactly once. Failure must not
  leave a half-written Evidence row, and the operator must be able to claim the automation
  incident. See `docs/design/g13-b0/e2e-acceptance.md:37` and the effect identity ADR at
  `docs/design/g13-b1/b1.6-evidence-exactly-once-adr.md:30`.
- **Implementation.** An accepted PROBLEM Event inserts the durable job in the same
  transaction (`apps/kernel/src/telemetry_events.rs:392`); the worker claims with a
  lease/fence (`apps/kernel/src/automation_worker.rs:109`); collection, attestation, byte
  budget, and Evidence append are in `apps/kernel/src/automation_flow.rs:199`; the shared
  evidence writer re-checks incident workspace/lifecycle under a row lock
  (`apps/kernel/src/incidents.rs:1411`).
- **API contract.** There is no new public endpoint: the Event response carries the
  `automation` view, and the Kernel calls the plugin through the Node data proxy
  (`apps/kernel/src/automation_flow.rs:116`).
- **Persistence.** Job/attempt state is in `apps/kernel/migrations/0030_automation_jobs.sql:16`;
  lease fencing is in `apps/kernel/migrations/0032_automation_job_lease_fencing.sql:33`;
  one Evidence per job is enforced by
  `apps/kernel/migrations/0033_automation_evidence_effect_identity.sql:37`.
- **Authorization.** The worker reloads the stored principal and checks revocation, source
  readiness, node generation, and instance binding
  (`apps/kernel/src/automation.rs:657`); the incident must belong to the principal's
  workspace and be `OPEN` or `INVESTIGATING` (`apps/kernel/src/incidents.rs:699`). Operators
  acquire the service-owned incident through the claim queue
  (`apps/kernel/src/incident_claims.rs:181`).
- **Tests.** Worker tests cover stale fencing, retries, expired/revoked principals, disabled
  sources, and re-enrollment (`apps/kernel/src/automation_worker.rs:669`); effect tests cover
  one Evidence per job, identical content from different jobs, concurrency, receipt recovery,
  post-verdict rejection, and stale leases (`apps/kernel/src/incidents_tests.rs:4972`).
- **Acceptance evidence.** `g13_b16_effect.sh` drives the real worker against PostgreSQL
  (`tests/acceptance/g13_b16_effect.sh:18`); the real Node/OCI fixture harness drives
  Event -> durable job -> collect -> attested Evidence -> claim -> investigation -> verdict ->
  close (`tests/ci/g13a1_gateway_e2e.sh:447`). The release receipt records
  `g13b16-effect`, `g13b17-principal`, and `g13a1-gateway` success
  (`docs/ci/evidence/release-receipt-cfdf33e5.json:26`).
- **Missing behavior.** The harness injects the Event itself
  (`tests/ci/g13a1_gateway_e2e.sh:466`); no audited component polls Zabbix for a real
  trigger. The principal is pinned to one instance/node generation
  (`apps/kernel/src/automation.rs:416`) and the worker routes to that stored instance
  (`apps/kernel/src/automation_flow.rs:280`), with no rebind path for a two-node takeover.
  Collection budget is decremented before every outbound attempt, including retries
  (`apps/kernel/src/automation_flow.rs:258`). No real-Zabbix or two-node acceptance exists.
- **Reuse strategy.** Reuse the durable job, lease/fence, job-scoped Evidence identity, and
  claim queue. Add source/instance rebind and a real trigger source; do not build a second
  scheduler or a second evidence effect system.

## 6. Investigation Run

- **Requirement.** A run is a bounded, idempotent, read-only investigation of one incident,
  with a persisted budget, tool transcript, status, stop reason, and terminal state. The run
  executes inside the start request; there is no queue behind it. See
  `contracts/openapi/investigation-v1.yaml:45`.
- **Implementation.** `start_investigation` resolves the provider, enforces the incident
  predicate, inserts a `RUNNING` row, and executes the bounded loop
  (`apps/kernel/src/investigations.rs:2014`); the loop enforces cancellation, deadline,
  token, step, and tool-call bounds (`apps/kernel/src/investigations.rs:2921`); terminal
  state and stop reason are written by `finish_run`
  (`apps/kernel/src/investigations.rs:1777`).
- **API contract.** `POST/GET /api/v1/incidents/{id}/investigations`,
  `GET .../{runId}`, cancel, and review are declared at
  `contracts/openapi/investigation-v1.yaml:24`,
  `contracts/openapi/investigation-v1.yaml:87`,
  `contracts/openapi/investigation-v1.yaml:103`, and
  `contracts/openapi/investigation-v1.yaml:128`.
- **Persistence.** The provider registry and `kernel.investigation_runs` budget/status columns
  are in `apps/kernel/migrations/0020_g12_ai_investigator.sql:61` and
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:104`; the run idempotency key is
  `UNIQUE (incident_id, idempotency_key)` at
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:177`.
- **Authorization.** Starting requires operator (`apps/kernel/src/investigations.rs:2021`)
  and the incident read predicate before any run row
  (`apps/kernel/src/investigations.rs:2085`). Tool calls re-resolve the scope account on every
  invocation (`apps/kernel/src/investigations.rs:761`).
- **Tests.** Provider/decision parsing is covered in
  `apps/kernel/src/investigations_tests.rs:269`; final-answer outcome and empty-hypothesis
  behavior in `apps/kernel/src/investigations_tests.rs:424`; tool authorization in
  `apps/kernel/src/investigations_tests.rs:579`; timeout behavior in
  `apps/kernel/src/investigations_tests.rs:851`.
- **Acceptance evidence.** The real-HTTP investigator script records 195/0 with the related
  source off and 199/0 with it enabled, S8 skipped only in the one-kernel harness
  (`docs/acceptance/g12-post-merge-hardening.md:148`). Every accepted run used
  `TEST_FIXTURE`; the real HTTP provider is `BLOCKED`
  (`docs/design/g12-ai/investigation-adr.md:351`).
- **Missing behavior.** No real model has produced a run. The run executes synchronously
  inside the request, so a large budget is a long request rather than a durable queued job.
  Provider response size, output-token limits, and unknown usage remain provider risks (see
  below).
- **Reuse strategy.** Reuse the run ledger, idempotency key, budget columns, and bounded loop.
  Do not introduce an agent microservice or a second scheduler before an ADR defines the
  asynchronous semantics, leases, and terminal-write rules.

## 7. Hypothesis and Supporting/Contradicting Evidence

- **Requirement.** An investigation may state hypotheses with a closed stance/confidence
  vocabulary, reasoning, uncertainty, gap codes, and citations to real supporting and
  contradicting Evidence from the same incident. A hypothesis is never a Human Verdict. See
  `contracts/openapi/investigation-v1.yaml:295` and
  `docs/design/g12-ai/investigation-adr.md:169`.
- **Implementation.** Hypotheses and citations are persisted by
  `apps/kernel/src/investigations.rs:2765` and loaded by
  `apps/kernel/src/investigations.rs:2529`. The database citation guard refuses evidence
  from another incident and an invocation from another run
  (`apps/kernel/migrations/0020_g12_ai_investigator.sql:370`). The deterministic fixture
  derives `UNCERTAIN`, `CONFLICTED`, and `SUPPORTED` from the rows it actually read
  (`apps/kernel/src/investigations.rs:1248`).
- **API contract.** The `Hypothesis` and `Citation` schemas are at
  `contracts/openapi/investigation-v1.yaml:278` and
  `contracts/openapi/investigation-v1.yaml:295`; `isHumanVerdict` is pinned to `false`.
- **Persistence.** `kernel.investigation_hypotheses` is at
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:314`;
  `kernel.investigation_hypothesis_evidence` and its trigger are at
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:352`.
- **Authorization.** The citation guard is structural: the cited evidence must belong to the
  run's incident; the tool layer also refuses foreign incidents before reading
  (`apps/kernel/src/investigations.rs:672`). No model-supplied tenant or permission is used.
- **Tests.** Fixture determinism and no-evidence uncertainty are at
  `apps/kernel/src/investigations_tests.rs:244` and
  `apps/kernel/src/investigations_tests.rs:462`; conflict/support citation grouping at
  `apps/kernel/src/investigations_tests.rs:517`; foreign-incident refusal at
  `apps/kernel/src/investigations_tests.rs:1206`; verdict-vocabulary refusal at
  `apps/kernel/src/investigations_tests.rs:1261`; missing-gap refusal at
  `apps/kernel/src/investigations_tests.rs:1296`.
- **Acceptance evidence.** S1-S3 of the real-HTTP script assert supported, no-evidence
  uncertain, and contradicted hypotheses with exact evidence ids
  (`tests/acceptance/g12_ai_investigator.sh:125`); the recorded run is 199/0
  (`docs/acceptance/g12-post-merge-hardening.md:149`). The hypotheses are fixture-generated,
  not model-generated.
- **Missing behavior.** Real-model hypothesis generation is blocked. The live fixture now
  writes `EvidenceGap`, bound `Verification`, deterministic assessments, and a persisted
  `ReportSnapshot`; TASK-69 renders them. The fixture can state only one hypothesis per run;
  the provider parser permits up to five.
- **Reuse strategy.** Reuse the hypothesis/citation schema and state the citation rule as the
  Phase 11 non-negotiable: a model may propose, but only persisted Evidence ids from the same
  incident can support or contradict. Add verification/report artifacts rather than a second
  hypothesis store.

## 8. Human Review and Incident Verdict

- **Requirement.** The human verdict is the only conclusion about the incident: write-once,
  operator-owned, with a considered-evidence snapshot. A review of an investigation is a
  separate `ACCEPTED|REJECTED` judgement and cannot become a verdict. See
  `docs/design/g12-ai/investigation-adr.md:141` and
  `docs/design/g12-ai/investigation-adr.md:169`.
- **Implementation.** The verdict insert requires evidence for `CONFIRMED`/`REFUTED`,
  snapshots the considered set, writes per-row digests, moves the incident to `CONCLUDED`,
  and audits in the same transaction (`apps/kernel/src/incidents.rs:1660`). Review checks
  operator, incident scope, finished status, and inserts once
  (`apps/kernel/src/investigations.rs:2285`).
- **API contract.** Verdict and close routes are at
  `apps/kernel/src/routes.rs:377` and `apps/kernel/src/routes.rs:386`; the review route is at
  `apps/kernel/src/routes.rs:417`.
- **Persistence.** `kernel.incident_verdicts` and `kernel.incident_verdict_evidence` are in
  `apps/kernel/migrations/0016_g11_incidents.sql:71` and
  `apps/kernel/migrations/0017_g12_evidence_trust.sql:134`; review immutability is in
  `apps/kernel/migrations/0021_g12f_schema_claims.sql:87`; verdict write-once is in
  `apps/kernel/migrations/0025_incident_verdict_write_once.sql:42`.
- **Authorization.** Both verdict and review call `require_operator`
  (`apps/kernel/src/incidents.rs:939`, `apps/kernel/src/investigations.rs:2291`); both
  resolve the incident predicate before reads/writes.
- **Tests.** Verdict evidence/write-once is tested at
  `apps/kernel/src/incidents_tests.rs:973`; `INCONCLUSIVE` at
  `apps/kernel/src/incidents_tests.rs:1069`; review cannot create a verdict at
  `apps/kernel/src/investigations_tests.rs:1362`; review update refusal at
  `apps/kernel/src/investigations_tests.rs:1416`.
- **Acceptance evidence.** S6 of the real-HTTP script records the review, checks the verdict
  table gained nothing, checks incident status/revision did not move, and rejects verdict
  vocabulary and a second review (`tests/acceptance/g12_ai_investigator.sh:479`). The run is
  recorded as 199/0 (`docs/acceptance/g12-post-merge-hardening.md:149`). A real Node/OCI chain
  records operator verdict and closure (`tests/ci/g13a1_gateway_e2e.sh:589`).
- **Missing behavior.** Residual DB-owner hardening: the review table has an UPDATE trigger
  but no DELETE trigger; the verdict's evidence-required rule is in the handler, not a
  cross-table constraint. Neither is an API-visible gap.
- **Reuse strategy.** Keep the verdict/review separation exactly. Any Phase 11 report or
  evaluation must link to these records, never substitute a model score or model-written
  verdict.

## 9. HTTP Model Provider

- **Requirement.** An OpenAI-compatible HTTP provider may answer investigations only when the
  deployment configures `baseUrl`, `modelId`, and a credential reference; the provider must
  receive the Kernel's structured decision protocol and must never receive a database secret
  or choose its own endpoint. See `contracts/openapi/investigation-v1.yaml:204` and
  `docs/design/g12-ai/investigation-adr.md:351`.
- **Implementation.** Provider resolution is in
  `apps/kernel/src/investigations.rs:403`; the HTTP request and response parser are in
  `apps/kernel/src/investigations.rs:1485`; the structured decision parser is in
  `apps/kernel/src/investigations.rs:1580`. The credential is read by environment-variable
  name, never stored (`apps/kernel/src/investigations.rs:1502`).
- **API contract.** The provider enum is `TEST_FIXTURE|HTTP_OPENAI_COMPATIBLE`
  (`contracts/openapi/investigation-v1.yaml:467`); `providerId` and the 409
  `MODEL_PROVIDER_NOT_CONFIGURED` response are at
  `contracts/openapi/investigation-v1.yaml:213` and
  `contracts/openapi/investigation-v1.yaml:79`.
- **Persistence.** The provider registry and completeness check are in
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:61`;
  `TEST_FIXTURE` rows cannot carry a URL, model, or credential variable.
- **Authorization.** Only the deployment configuration can create the HTTP provider row
  (`apps/kernel/src/investigations.rs:418`); the request cannot name an arbitrary URL. The
  provider credential variable is resolved at call time and is not logged or returned.
- **Tests.** The closed decision vocabulary is tested in
  `apps/kernel/src/investigations_tests.rs:269`; there is no real HTTP provider integration
  test. The acceptance script deliberately runs S7 as a refusal
  (`tests/acceptance/g12_ai_investigator.sh:502`).
- **Acceptance evidence.** The ADR states the real-model path is `BLOCKED` and has never been
  exercised against a real model (`docs/design/g12-ai/investigation-adr.md:351`); the
  acceptance record says only `test-fixture-v1` is configured and no paid call was made
  (`docs/acceptance/g12-r4-release-readiness.md:128`). Phase 6 records real LLM investigation
  as `BLOCKED_ENV` (`docs/engineering/phase6-report.md:98`).
- **Missing behavior.** There is no real HTTP provider acceptance, no tested standard
  `tool_calls` path, and no proof that a real model follows the JSON decision protocol.
  `http_decide` reads `choices[0].message.content` (`apps/kernel/src/investigations.rs:1551`)
  and does not parse a standard tool-call message.
- **Reuse strategy.** Harden the existing adapter; do not rewrite the provider or add a
  second model gateway. The Phase 11 implementation must first close the eight risks below.

## 10. Agent Budget

- **Requirement.** Every run records the budget it was held to and the spend it incurred:
  steps, tool calls, per-tool timeout, retries, token budget, deadline, and cost basis. A
  token budget is a measurement, not a clamp; it may be exceeded by at most the last turn.
  See `contracts/openapi/investigation-v1.yaml:216` and
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:130`.
- **Implementation.** Budget construction is in
  `apps/kernel/src/investigations.rs:1725`; the loop checks cancellation, deadline, token
  spend, step count, and tool-call count in that order
  (`apps/kernel/src/investigations.rs:2921`); tool timeouts are enforced by `run_bounded`
  (`apps/kernel/src/investigations.rs:1759`); progress is persisted after each step
  (`apps/kernel/src/investigations.rs:1861`).
- **API contract.** `StartInvestigationRequest` carries all overridable ceilings
  (`contracts/openapi/investigation-v1.yaml:216`); `Usage` describes the measured spend and
  the one-turn token overshoot (`contracts/openapi/investigation-v1.yaml:257`).
- **Persistence.** Budget and usage columns are in
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:130`; token overshoot is deliberately
  allowed by the schema comment at
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:186`.
- **Authorization.** The caller cannot silently change the ceiling: out-of-range values are
  refused rather than clamped (`apps/kernel/src/investigations.rs:1920`), and the stored
  budget is returned on every run read (`apps/kernel/src/investigations.rs:2475`).
- **Tests.** The acceptance script overruns step, tool-call, token, deadline, per-tool
  timeout, retry, and idempotency limits separately
  (`tests/acceptance/g12_ai_investigator.sh:342`); the DB test records a token overshoot as a
  measurement, not a clamp (`apps/kernel/src/investigations_tests.rs:1463`).
- **Acceptance evidence.** The recorded 199/0 investigator run includes S5.1-S5.10
  (`docs/acceptance/g12-post-merge-hardening.md:149`). The token spend is fixture-computed,
  not provider-reported.
- **Missing behavior.** A real provider can exceed the token budget by a whole response
  because no per-request output-token bound is sent. TASK-66 now bounds the response body at
  256 KiB and records missing usage as `UNKNOWN`, never zero; the remaining token-budget
  overshoot, `tool_calls` protocol, 429 recovery, late-response-after-cancel and error
  redaction risks are still open. TASK-63 adds a separate per-run telemetry-query budget,
  but the query tool is not wired.
- **Reuse strategy.** Keep the budget columns and pre-operation checks. Add provider-level
  request/response bounds and an explicit usage accounting state before treating the token
  budget as a paid-model control.

## 11. Cancellation

- **Requirement.** Cancellation is cooperative: the operator records a request, and the loop
  observes it at the next step boundary. The response records the request, not necessarily a
  stopped run. See `contracts/openapi/investigation-v1.yaml:103`.
- **Implementation.** The handler records `cancel_requested_at/by` only for a `RUNNING`,
  not-yet-cancelled run (`apps/kernel/src/investigations.rs:2220`); the loop checks the flag at
  the top of each turn and finishes with `CANCELLED` (`apps/kernel/src/investigations.rs:2923`).
- **API contract.** Cancel is `POST .../{runId}/cancel`; a finished run returns
  `INVESTIGATION_NOT_RUNNING` and a second request returns
  `INVESTIGATION_ALREADY_CANCELLED` (`contracts/openapi/investigation-v1.yaml:120`).
- **Persistence.** `cancel_requested_at/by` are columns of `kernel.investigation_runs` with a
  paired-null check (`apps/kernel/migrations/0020_g12_ai_investigator.sql:171`).
- **Authorization.** Cancel requires operator and the incident read predicate
  (`apps/kernel/src/investigations.rs:2225`); a run id outside the incident is not found.
- **Tests.** S5.8 of the acceptance script starts a paced run, cancels it, asserts
  `CANCELLED`, records the instant, rejects a second cancel, and proves the loop stopped well
  before its step ceiling (`tests/acceptance/g12_ai_investigator.sh:409`). The UI race test
  covers a running-to-cancelled refresh (`tests/ui/g12r2-races.spec.ts:218`).
- **Acceptance evidence.** The 199/0 run includes S5.8
  (`docs/acceptance/g12-post-merge-hardening.md:149`).
- **Missing behavior.** The cancel check is only at the top of the loop. A provider call that
  is in flight when cancellation is requested can return a `FINAL` decision, and the code
  then persists that hypothesis before returning success; there is no post-provider cancel
  check before `record_hypothesis` (`apps/kernel/src/investigations.rs:3176`). Real-provider
  late-response behavior is therefore unproven and is a Phase 11 risk.
- **Reuse strategy.** Keep cooperative cancellation and the terminal `CANCELLED` state, but
  add a cancellation re-check after the provider turn and before any hypothesis or terminal
  success write.

## 12. Related Context

- **Requirement.** The investigator may read only a deployment-authorised related-context
  source, under the same incident/workspace predicate as the incident API, and must refuse
  rather than return a fabricated empty page when no source is configured. See
  `apps/kernel/src/investigations.rs:914`.
- **Implementation.** `get_related_context` checks the configured allow-list before reading
  (`apps/kernel/src/investigations.rs:935`), loads the source's declared predicate from
  `kernel.investigation_related_sources`, and only implements `incident_index`
  (`apps/kernel/src/investigations.rs:969`). The query reuses the incident-list predicate
  (`apps/kernel/src/investigations.rs:1008`).
- **API contract.** The tool is one of the five in the invocation enum
  (`contracts/openapi/investigation-v1.yaml:346`); the tool description says it refuses with
  `SOURCE_UNAVAILABLE` when unconfigured (`apps/kernel/src/investigations.rs:1469`).
- **Persistence.** `kernel.investigation_related_sources` seeds only `incident_index` in
  `apps/kernel/migrations/0020_g12_ai_investigator.sql:436`.
- **Authorization.** Two gates: the deployment configuration allow-list
  (`OPSWEAVE_INVESTIGATION_RELATED_SOURCES`) and the incident read predicate
  (`apps/kernel/src/investigations.rs:935`). This is configuration-level enablement, not a
  per-caller source permission.
- **Tests.** The authorisation-before-read test is at
  `apps/kernel/src/investigations_tests.rs:1098`; the cross-owner acceptance case is S8
  (`tests/acceptance/g12_ai_investigator.sh:520`).
- **Acceptance evidence.** The related-source-on run recorded 199/0 with 0 skipped; the off
  run recorded 195/0 and skipped S8
  (`docs/acceptance/g12-post-merge-hardening.md:148`).
- **Missing behavior.** Only the incident index exists; there is no external APM, log, trace,
  topology, or service catalog related-context source. Enablement is deployment-wide, and
  the ADR itself records that this is not a per-caller rule
  (`docs/design/g12-ai/investigation-adr.md:403`).
- **Reuse strategy.** Keep the predicate-first design and add source kinds only through a
  declared source/predicate row and contract. Do not turn this into a generic graph or
  arbitrary query surface.

## 13. Investigation UI

- **Requirement.** The operator must see the investigation as an AI hypothesis, distinct from
  the human verdict, with run status, budget/usage, tool transcript, supporting and
  contradicting citations, uncertainty/gaps, review, and cancellation where permitted. See
  `docs/design/g12-ai/investigation-adr.md:336`.
- **Implementation.** `InvestigationPanel` renders history, adapter/synthetic labels, usage,
  hypotheses, citations, tool outcomes, and review controls
  (`apps/ops-web/src/investigation-panel.tsx:79`). The model maps closed codes to i18n keys
  and never renders a server sentence (`apps/ops-web/src/investigation-model.ts:228`); the
  panel has no verdict control and renders the fixed safety sentence
  (`apps/ops-web/src/investigation-panel.tsx:293`). It is mounted inside Incident Detail
  (`apps/ops-web/src/IncidentDetail.tsx:662`).
- **API contract.** The panel consumes the investigation model and endpoints at
  `apps/ops-web/src/investigation-model.ts:388`; all visible copy uses the i18n catalogue.
- **Persistence.** UI state is not authoritative; runs, hypotheses, reviews, and verdicts are
  read from the Kernel. Late responses are guarded by incident/run/citation identity
  (`apps/ops-web/src/investigation-panel.tsx:94`).
- **Authorization.** Write controls are gated by `canOperate` plus the last read succeeding
  (`apps/ops-web/src/investigation-panel.tsx:169`); start/cancel/review controls disappear
  after a refused or stale read.
- **Tests.** Panel state tests cover synthetic labels, no verdict control, citations,
  no-evidence, conflicted evidence, and review/cancel transitions
  (`tests/ui/g12r2-states.spec.ts:196`); race tests cover late list/citation/review/cancel
  responses and permission loss (`tests/ui/g12r2-races.spec.ts:125`); responsive tests cover
  widths, themes, and locales (`tests/ui/g12r2-matrix.spec.ts:157`).
- **Acceptance evidence.** The recorded visual acceptance documents 21 passed on the final
  panel logic, then 20 passed / 1 failed on a later rerun due to test isolation, plus 28
  responsive locale/theme combinations
  (`docs/design/g12-r2/g12-r2-phase2-visual-acceptance.md:48`,
  `docs/design/g12-r2/g12-r2-phase2-visual-acceptance.md:105`).
  The screenshots were in an untracked `artifacts/g12-r2p2/` directory and are not present in
  this worktree; this audit did not rerun the browser suite.
- **Missing behavior.** The standalone `/app/investigations` route is now a real list/detail
  over the incident and investigation APIs (`apps/ops-web/src/Investigations.tsx`). It
  exposes provider choice and run limits through the Kernel-authorized provider endpoint;
  the UI still has no real-model run to display, only the labelled fixture, and the
  additional state matrix remains 1440-only outside the main 390 captures.
- **Reuse strategy.** The standalone page remains a thin list/detail over the same run model,
  not a second investigation implementation.

## 14. Fault Evaluation Dataset

- **Requirement.** The original vision calls for a replayable golden fault corpus with
  incident labels, ground truth, deterministic replay, and a way to score an investigation
  or RCA without the evaluated model supplying its own answer. The roadmap currently states
  this as missing (`docs/roadmap/0.1.0-original-vision-gap-analysis.md:24`).
- **Implementation.** `contracts/schema/golden-case.v1.schema.json` and the 12-case
  `tests/acceptance/golden-corpus/cases.json` define the corpus; `scripts/ci/eval-golden.mjs`
  scores a run deterministically; `scripts/ci/replay-golden.mjs` validates labelled replay
  bundles; `tests/acceptance/golden_corpus_live.sh` creates each incident and
  `OPERATOR_ASSERTED` Evidence through the public API and runs the existing
  `TEST_FIXTURE` investigator over all twelve cases.
- **API contract.** There is no dataset or evaluation endpoint in
  `contracts/openapi/investigation-v1.yaml`.
- **Persistence.** The corpus and baseline are versioned files, not a new evaluation table.
  The runs they score are ordinary `investigation_runs` and `incident_evidence` rows.
- **Authorization.** Not applicable; no dataset object exists.
- **Tests.** The live replay script is wired into `g12_acceptance_ci.sh`; it asserts that
  every run is `TEST_FIXTURE`, that no unexpected refusal occurred, and that the safety gate
  has zero authorization violations and zero unknown evidence ids.
- **Acceptance evidence.** `artifacts/phase11/golden-corpus-live-2881ade3/replay-bundle.json`
  records 12/12 coverage, root accuracy `0`, citation coverage `0.3333`, correct abstention
  `0.5833`, authorization violations `0`, and `qualityClaim: NONE`.
- **Missing behavior.** A real-model run, reviewed ground truth (all cases are `DRAFT`), and
  a real-source evaluation. The current baseline is `TEST_FIXTURE` only. TASK-84 now carries
  an isolated physical-CPU-contention harness and verifier; its Linux execution passed in
  run `47556434293` (artifact `task84-physical-fault-95fc9bbfb4aec6bce05e5b8cd7fd7dcde2072f57`) and is evidence for this scenario, not for a
  reviewed RCA corpus or release readiness.
- **Reuse strategy.** Build the dataset on existing Incident/Evidence/InvestigationRun/
  Verdict records and their digests. Do not create a second incident or evidence authority;
  the corpus should reference existing Kernel objects and store only evaluation metadata.

## Provider Risks

The brief's eight provider risks appear under TASK-66 "真实源码需要核查的风险"
(spec lines 1084-1093), not inside TASK-61's 14-capability list. They are listed here because
the HTTP model-provider capability remains `BLOCKED` on external credentials even though the
eight code-level safeguards are now covered.

| # | Risk | Current code observation | Phase 11 requirement |
|---|---|---|---|
| 1 | Provider response body has no byte cap | Fixed in TASK-66: the adapter now reads `PROVIDER_RESPONSE_MAX_BYTES` (256 KiB) before parsing and returns `MODEL_RESPONSE_TOO_LARGE` (`apps/kernel/src/investigations.rs` `http_decide_with`). | Verified by a real local HTTP counterfactual. |
| 2 | Missing usage is recorded as zero tokens | Fixed in TASK-66: `usage_from_provider` returns `UNKNOWN` when either counter is absent, and the run persists `tokenAccounting=UNKNOWN`; zero remains a measured value only. | Verified by unit and HTTP counterfactual tests. |
| 3 | Per-call output-token limit is absent | Fixed: `max_tokens` is configured and sent on every request. | Verified by a capturing-provider counterfactual. |
| 4 | One response can exceed the run token budget | Fixed for the request side: `max_tokens` is capped by the run's remaining token budget. The provider-reported usage can still exceed the budget and is recorded honestly; the schema has no clamp. | Verified by a remaining-budget counterfactual. |
| 5 | Standard `tool_calls` is neither parsed nor explicitly rejected | Fixed: `choices[0].message.tool_calls` is refused with `MODEL_TOOL_CALLS_NOT_SUPPORTED`; the JSON Decision Protocol remains the only accepted form. | Verified by a real local HTTP counterfactual. |
| 6 | HTTP 429 has no deadline-aware recovery | Fixed: at most two retries with fixed 250/500 ms waits, only when the remaining deadline can hold the wait; `Retry-After` is ignored. | Verified by two real HTTP counterfactuals. |
| 7 | A late response after cancellation can write a hypothesis | Fixed: the `FINAL` branch re-reads cancellation after the provider answers and before any hypothesis write. | Verified by a DB-backed cancellation fixture. |
| 8 | Provider error text can contain secrets or sensitive URLs | Fixed: transport/stream errors are fixed sentences and non-success uses only the numeric status. | Verified by the 429 failure-message assertion. |

These are review findings and test requirements, not evidence that a real provider has
already exhibited them. The fact that no real provider has been run is itself the reason they
must be tested before `REAL_MODEL_VERIFIED`.

## Roadmap Implications

- Incident, Evidence, Human Verdict, the durable automation effect, the Zabbix metric
  collector, the bounded investigator, and the incident-detail investigation panel already
  exist. Phase 11 work should extend them, not rebuild a parallel domain.
- The remaining high-value gaps are automatic Zabbix trigger acquisition, a real-model run,
  contract repair for Event/Incident/Source, two-node automation rebind, workspace UX, and
  a reviewed RCA evaluation baseline. Real Zabbix metric collection, the legal dynamic query
  transport, verification/report artifacts, and the offline replay boundary now exist.
- The original gap analysis's statements that there is no incident aggregate, no Evidence/
  hypothesis path, no investigation agent, no Human Verdict, and no investigation UI are
  stale on this branch. The precise replacements are recorded in
  `docs/roadmap/0.1.0-original-vision-gap-analysis.md`.
