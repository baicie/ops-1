# TASK-72: second telemetry source evaluation

Status: **superseded by TASK-85 for the Prometheus connector.**

TASK-85 implements the Prometheus connector and a real Docker/CI acceptance
harness. The historical evaluation below is preserved as the design basis; it
is no longer a statement that no connector exists.

The brief gated this work on the first real Zabbix Golden Path (TASK-70). At
TASK-72 evaluation time that path had not yet passed, and there was no reachable
second source or credential in the workspace. The historical evaluation below is
preserved as the selection basis; TASK-85 now implements and accepts the
Prometheus connector described at the end of this record.

## Candidates

| candidate | real access here | stable API | metric query | secret binding reuse | verdict |
|---|---|---|---|---|---|
| Prometheus | no endpoint/credential at evaluation time; TASK-85 later proved an isolated instance | HTTP `/api/v1/query_range`, long-established | yes, PromQL | can reuse `secretref` + endpoint binding | **implemented and CI-accepted by TASK-85** |
| Nebula APM | no documented API or credential in this repo | unknown | unknown | unknown | **not evaluated**; API must not be guessed |

Prometheus was preferred because its query API is documented and its semantics
(instant/range vectors, labels, step) map cleanly onto the QuerySpec's
`from/to/aggregation/resolution/maxSeries/maxPoints`. At TASK-72 evaluation time
this was a design judgement and no Prometheus request had been made. TASK-85
later made real queries through the shipped connector.

## Connector contract (as implemented by TASK-85)

Any second connector must implement the same source capability shape:

```
probe(source) -> { state, version, capabilities[] }
listEntities(source, {entityType, cursor, limit}) -> bounded page
listMetrics(source, {entityRef, cursor, limit}) -> bounded page
queryMetrics(source, QueryRequest) -> CollectionResult
  (OK|EMPTY|NO_DATA|PARTIAL|UNKNOWN|UNAVAILABLE|TIMEOUT|UNSUPPORTED)
attest(collectionId, {incidentId, kind}) -> v2 evidence envelope
```

`QueryRequest`/`CollectionResult` are the `telemetry-source-query/v1` connector
transport. `QueryResult` is the Kernel-normalized, model-facing projection; the
connector does not return the model-facing type directly.

Non-negotiable reuse:

- `sourceRef` resolves from `kernel.telemetry_sources`, never a model URL.
- credentials stay behind the existing `secretref` binding; the plugin never
  receives a raw secret from the model.
- the Query Gateway's `maxSeries/maxPoints/maxBytes/deadline` clamp the connector;
  the connector's own ceiling is never raised.
- `EMPTY`, `NO_DATA`, `PARTIAL`, `UNKNOWN`, `UNAVAILABLE`, `TIMEOUT` and
  `UNSUPPORTED` stay distinct; no connector may collapse them into an empty array.
- Evidence is written by the Kernel after attestation; the connector cannot choose
  trust level or incident id.

## What would make this real

1. TASK-70's real Zabbix Golden Path passes. **Met** on 2026-12-05; see
   `docs/ci/phase11-task-70-real-zabbix-runner.md`.
2. A reachable Prometheus (or Nebula) endpoint with a workspace-bound credential is
   provisioned through the existing secret path. **Met for the isolated CI
   environment**; no production deployment is claimed.
3. The connector exercises the Gateway/plugin boundary. The real-Prometheus run
   covers digest mismatch, source failure, `EMPTY`, wrong entity, series and
   point budgets; unit/database tests cover cross-workspace/incident refusal,
   oversized responses, timeouts and invalid attestation. A live timeout is not
   asserted in CI.

The evaluation gate was met by TASK-70. TASK-85 adds the connector and the
isolated real-Prometheus acceptance job; see
`docs/ci/phase11-task-85-prometheus.md`. The accepted run uses a controlled
exporter, real PostgreSQL, Kernel, Node proxy, Gateway and shipped OCI connector,
with a deterministic investigation provider (`realModel=NOT_RUN`). GitHub Actions
run `47555932167` passed at head `0a786681`; artifact
`task85-real-prometheus-8daf896e66815f301adf746fe33fac5ee27ee073` records the
connector, Evidence and query identities. It is a code and telemetry proof, not
a production Prometheus deployment.
