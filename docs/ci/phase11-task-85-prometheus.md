# TASK-85: Prometheus second connector

Status as of 2026-12-06: **implemented; real-Prometheus CI acceptance is
defined but has not been run in this local workspace because the Docker daemon
is unavailable.**

This record is not a release certification and does not claim a real model
investigation. It records what changed, which boundaries were reused, and what
must be executed by the isolated workflow.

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

The provider is explicitly `DETERMINISTIC_HTTP_PROVIDER`; it is not a real
model.

## Local verification

Local Docker is unavailable (`docker info` fails to connect to the daemon), so
the real-container harness is **NOT_RUN locally**. Unit/socket tests, Rust
query tests and contract validation are run separately; see the final task
report for exact commands and results.

## Gaps

- Real Prometheus CI result and artifact are not yet available.
- No arbitrary PromQL, Logs or Traces.
- No real-model run.
- The connector does not automatically enroll a source; source enrollment
  remains deployment configuration through the Kernel registry, consistent with
  the Zabbix path.
