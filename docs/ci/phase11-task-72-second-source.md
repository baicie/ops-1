# TASK-72: second telemetry source evaluation

Status: **superseded by TASK-85 for the Prometheus connector.**

TASK-85 implements the Prometheus connector and a real Docker/CI acceptance
harness. The historical evaluation below is preserved as the design basis; it
is no longer a statement that no connector exists.

The brief gated this work on the first real Zabbix Golden Path (TASK-70). That path
has now passed, so the evaluation gate is met, but there is still no reachable
second source or credential in this workspace. This record therefore does not
claim a second source; it fixes the selection criteria and the connector contract
so a later implementation cannot silently depend on Zabbix semantics.

## Candidates

| candidate | real access here | stable API | metric query | secret binding reuse | verdict |
|---|---|---|---|---|---|
| Prometheus | no endpoint/credential in this workspace | HTTP `/api/v1/query_range`, long-established | yes, PromQL | can reuse `secretref` + endpoint binding | **preferred candidate**, not verified |
| Nebula APM | no documented API or credential in this repo | unknown | unknown | unknown | **not evaluated**; API must not be guessed |

Prometheus is preferred because its query API is documented and its semantics
(instant/range vectors, labels, step) map cleanly onto the QuerySpec's
`from/to/aggregation/resolution/maxSeries/maxPoints`. That is a design judgement,
not a verification: **no Prometheus request was made**.

## Connector contract (design, not implementation)

Any second connector must implement the same source capability shape:

```
probe(source) -> { state, version, capabilities[] }
listEntities(source, {entityType, cursor, limit}) -> bounded page
listMetrics(source, {entityRef, cursor, limit}) -> bounded page
queryMetrics(source, QuerySpec) -> QueryResult (VERIFIED|EMPTY|NO_DATA|PARTIAL|
                                                UNKNOWN|UNAVAILABLE|TIMEOUT)
attest(collectionId, {incidentId, kind}) -> v2 evidence envelope
```

Non-negotiable reuse:

- `sourceRef` resolves from `kernel.telemetry_sources`, never a model URL.
- credentials stay behind the existing `secretref` binding; the plugin never
  receives a raw secret from the model.
- the Query Gateway's `maxSeries/maxPoints/maxBytes/deadline` clamp the connector;
  the connector's own ceiling is never raised.
- `EMPTY`, `NO_DATA`, `PARTIAL`, `UNKNOWN`, `UNAVAILABLE`, `TIMEOUT` stay distinct;
  no connector may collapse them into an empty array.
- Evidence is written by the Kernel after attestation; the connector cannot choose
  trust level or incident id.

## What would make this real

1. TASK-70's real Zabbix Golden Path passes. **Met** on 2026-12-05; see
   `docs/ci/phase11-task-70-real-zabbix-runner.md`.
2. A reachable Prometheus (or Nebula) endpoint with a workspace-bound credential is
   provisioned through the existing secret path.
3. The connector passes the same Gateway boundary tests as Zabbix, including
   cross-workspace/cross-incident refusal, oversized response, timeout, partial,
   attestation failure and digest mismatch.

The evaluation gate was met by TASK-70. TASK-85 adds the connector and the
isolated real-Prometheus acceptance job; see
`docs/ci/phase11-task-85-prometheus.md`. The result is still a code and telemetry
proof, not a production Prometheus deployment.
