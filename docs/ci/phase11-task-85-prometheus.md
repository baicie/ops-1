# TASK-85: Prometheus second connector

Status as of 2026-12-06: **implemented and accepted by the isolated
real-Prometheus CI workflow.** The Docker-backed harness was not run in the
local authoring workspace because its Docker daemon is unavailable; the
recorded acceptance is a GitHub Actions run on a Linux runner.

This record is not a release certification and does not claim a real model
investigation. It records what changed, which boundaries were reused, and the
actual acceptance evidence.

## Scope

- A separate `plugins/prometheus-source` OCI connector, not a Kernel collector.
- The existing `telemetry.source.v1` capability, source registry, credential
  reference/endpoint binding, Node data proxy, Gateway authorization, v2
  evidence attestation, and Kernel Evidence writer.
- A provider-neutral `telemetry-source-query/v1` envelope shared by Zabbix and
  Prometheus. The Kernel sends metricRefs/entityRefs/window/aggregation/
  resolution/limits and receives canonical series/points/outcomes.
- Registered metric templates only. The model cannot submit PromQL, label
  matchers, selectors, URLs, credentials or an arbitrary query language.
- Fixed label matchers from deployment configuration plus the trusted entity
  label. A caller-supplied label matcher is never appended by the connector.
- Bounded window, resolution, series, points, bytes, response size and deadline.

## Files

- `contracts/schema/telemetry-source-query.v1.schema.json`
- `plugins/prometheus-source/backend/prometheus.mjs`
- `plugins/prometheus-source/backend/server.mjs`
- `plugins/prometheus-source/backend/storage.mjs`
- `plugins/prometheus-source/backend/prometheus.test.mjs`
- `plugins/prometheus-source/backend/server.test.mjs`
- `plugins/prometheus-source/backend/storage.test.mjs`
- `plugins/zabbix-source/backend/zabbix.mjs` (canonical adapter)
- `apps/kernel/src/telemetry_query.rs` (provider-neutral transport/normalizer)
- `apps/kernel/src/investigations.rs` (Gap resolution uses canonical fields)
- `.github/workflows/task85-real-prometheus.yml`
- `tests/ci/task85_real_prometheus.sh`
- `tests/ci/task85/{exporter.mjs,prometheus.yml,docker-compose.prometheus.yml,provider.mjs}`

## Semantics

Prometheus `matrix` and `vector` results are both parsed. Empty successful
results are `EMPTY`. NaN, `+Inf` and `-Inf` remain null points with explicit
absence reasons and never become `0`. A real `0` remains `0`. Invalid queries,
source failures, timeouts and unsupported results keep distinct outcomes.
`effectiveAggregation` and `effectiveResolutionSeconds` are signed with the
collection so the Kernel never relabels an unsupported raw result as AVG/MIN/MAX.

## CI acceptance

Workflow run
[`47559810422`](https://github.com/baicie/ops-1/actions/runs/47559810422)
completed **success**. It tested PR head
`9cacad6b4fdc9596a1609643d4c6a5ae8a23a984`; the Actions merge ref was
`dc7053e66a4680ed3591fb2aa68873c80358f4b3`. Artifact:
`task85-real-prometheus-dc7053e66a4680ed3591fb2aa68873c80358f4b3`
(artifact id `15949637042`).

Artifact `task85-run-summary.json` records:

| field | value |
|---|---|
| source | `REAL_PROMETHEUS` |
| exporter | `CONTROLLED_EXPORTER` |
| provider | `DETERMINISTIC_HTTP_PROVIDER` |
| realModel | `NOT_RUN` |
| workspaceId | `11bad1a3-7212-4db8-9431-5fa74e3263c2` |
| sourceId | `25b87d19-3b42-4e83-b221-42674c75ff3f` |
| incidentId | `acf9e754-89be-4e4b-b269-8b84fd3e0f7c` |
| investigationRunId | `b069b8e3-ca2c-40f5-a677-b178c6e770c1` |
| evidenceId | `e231ddbd-2b54-4196-8809-851bb84fc381` |
| queryEvidenceId | `a1a889c3-374a-4a20-97f5-b36d0cec6a13` |

The workflow starts:

1. PostgreSQL and a real `prom/prometheus:v2.55.1` container.
2. A repository-owned controlled exporter with real metrics, including a real
   zero, a multi-series metric and a controlled CPU gauge.
3. The real Kernel and Node runtime, a signed OCI connector bundle and the
   Prometheus source through the Gateway.
4. The controlled exporter through a 10-minute real Prometheus query.

It checks:

- actual zero, CPU matrix data and two multi-series rows;
- v2 attestation and byte-identical Evidence content;
- digest-mismatch refusal;
- source-failure classification without fabricated points;
- series and point budgets;
- empty-window `EMPTY`;
- deterministic HTTP provider calling `query_metrics` through the Kernel and
  writing Prometheus Evidence.

The accepted query returned `OK` with four series: the controlled CPU series
(value 41 at this scrape), the dedicated zero gauge (`value: 0`, not null), and
two `multi_series` rows with values 1 and 2.
The Evidence bytes read back after Kernel storage were byte-identical to the
attested content and the digest recomputed. The wrong-entity probe returned
`EMPTY` with no points; the source-failure probe returned `UNAVAILABLE` with no
points; the series budget kept one real series and reported `PARTIAL`; and the
point budget raised the real query step to at least 600 seconds and recorded
that change. A forged content digest was refused before trusted Evidence could
be written. The deterministic provider's `query_metrics` invocation completed
`OK` and wrote Evidence for the actual-zero series.

The signed query envelope now carries the Kernel-generated `queryId` and
`queryFingerprint`; the Kernel refuses a missing or altered identity instead of
re-labelling a valid signature as this request's result.

Counterexample coverage is split by the boundary each test can actually prove:

| case | evidence |
|---|---|
| correct query, actual zero, no data, multiple series, series/point budgets, source failure, digest mismatch | real-Prometheus CI run above |
| unauthorized or unbound entity | Kernel PostgreSQL test `a_query_cannot_name_an_item_outside_the_trusted_binding_or_another_host`; connector HTTP test rejects non-HOST/empty entities and ignores injected `query`/`selectorLabels` fields |
| cross-workspace source/collection access | plugin server tests; Kernel cross-workspace query test |
| NaN, `+Inf`, `-Inf`, timeout, invalid query, matrix/vector | Prometheus unit tests (no fabricated points, no zero substitution) |
| real zero vs absent | both the real CI query and Rust normalizer tests |

The provider is explicitly `DETERMINISTIC_HTTP_PROVIDER`; it is not a real
model.

## Local verification

Local Docker is unavailable (`docker info` fails to connect to the daemon), so
the real-container harness is **NOT_RUN locally**. The remote CI run above is
the real-container execution. These local commands were run against the code
before the documentation-only closeout:

```text
cargo test -p opsweave-kernel telemetry_query::tests
27 passed

OPSWEAVE_TEST_DATABASE_URL=postgres://postgres@127.0.0.1/task85_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel investigations::tests
84 passed

node --test plugins/prometheus-source/backend/prometheus.test.mjs \
  plugins/prometheus-source/backend/server.test.mjs
22 passed

node --test plugins/zabbix-source/backend/zabbix.test.mjs \
  plugins/zabbix-source/backend/server.test.mjs
54 passed

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
passed

cargo fmt --all -- --check
passed

python3 tests/contract/validate_contracts.py
25 schemas, 7 examples, passed
```

The local checks also include the gate contract, path integrity, L0 action
pinning, plugin identity, and the staged change-scope review.

## Gaps

- The real container is CI-only in this workspace; no local Docker execution is
  claimed.
- The CI harness uses a repository-owned controlled exporter, not a production
  Prometheus installation.
- No arbitrary PromQL, Logs or Traces.
- No real-model run.
- The connector does not automatically enroll a source; source enrollment
  remains deployment configuration through the Kernel registry, consistent with
  the Zabbix path.
