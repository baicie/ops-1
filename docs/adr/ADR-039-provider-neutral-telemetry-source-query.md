# ADR-039: provider-neutral telemetry source query and connector-owned aggregation

- **Status**: Accepted
- **Date**: 2026-12-06
- **Baseline**: `2429bd72`
- **Depends on**: ADR-015 (evidence attestation), ADR-034 (bounded telemetry query gateway), ADR-038 (typed QueryResult)
- **Phase**: 11B, TASK-85
- **Amends**: ADR-034's Zabbix-only transport boundary and ADR-038 D5's RAW-only connector rule

## Problem

ADR-034 defined the bounded query gateway while Zabbix was the only telemetry
connector. Its first transport serialized Zabbix item ids to an upstream-shaped
request, and ADR-038 made every connector RAW-only because the Zabbix history API
does not execute aggregation or re-bucketing.

A second connector must not require a provider-specific branch in the Kernel.
The Kernel needs one request vocabulary that names only the registered source,
trusted entities, registered metric references, a bounded time window,
resolution, aggregation and limits. The connector must resolve those references
through its own deployment-owned templates and construct the provider request.
At the same time, a connector that genuinely supports aggregation may execute
it; a connector that does not must say `UNSUPPORTED`, not return raw samples
under an AVG/MIN/MAX label.

## Decision

### D1 - one canonical envelope, no provider query language

`contracts/schema/telemetry-source-query.v1.schema.json` defines the request and
collection envelope shared by every `telemetry.source.v1` connector:

```
QueryRequest {
  schemaVersion, signalKind,
  entityRefs, metricRefs,
  window, aggregation, resolutionSeconds,
  limits, deadlineMs
}
```

The request contains no URL, credential, SQL, PromQL, label selector, provider
method or arbitrary document. The Kernel constructs it from a validated
`QuerySpec`; the model never supplies the envelope. `telemetry-source-query/v1`
is the connector transport contract. It is not the public model-facing
`QuerySpec` or `QueryResult` contract.

### D2 - existing authorities remain the only authorities

The source id is resolved from the Telemetry Source Registry. Credential and
endpoint references remain behind the existing binding and Node data proxy.
The Gateway still enforces user, workspace, plugin and instance scope. The
plugin performs the outbound read, and evidence still traverses v2 attestation,
Kernel content verification and the Evidence writer. No Kernel Prometheus HTTP
client, Prometheus query parser or second authorization path is introduced.

### D3 - connector-owned template resolution and label scope

The connector maps each `metricRef` to a deployment-registered metric template.
Prometheus templates name a bounded expression, an entity label, fixed selector
labels and display metadata. The connector appends the trusted entity matcher
from `entityRefs`; the request cannot append or replace a matcher, particularly
one that widens workspace or entity scope. Unknown metric references are
`UNSUPPORTED`, not turned into an ad hoc query.

The connector retains the source queries it actually issued in signed Evidence
provenance. The Kernel's model-facing projection does not expose provider query
text.

### D4 - bounds and effective behavior are explicit

The Kernel validates the window, allowed aggregation, resolution, series, point,
byte and deadline bounds before an outbound call. The connector may narrow the
window or raise the step to stay within the same limits, but records the
effective range, resolution and aggregation. A narrower effective range is
`PARTIAL`; an unsupported aggregation is `UNSUPPORTED`. The Kernel never
relabels raw points as an aggregation the connector did not execute.

`effectiveAggregation` and `effectiveResolutionSeconds` are signed connector
claims. The Kernel validates that they are within the requested and supported
semantics; that check does not mathematically prove the provider computed the
function correctly.

Zabbix remains RAW-only. Prometheus may execute RAW, AVG, MIN and MAX because its
registered templates and range API support them. RAW uses the registered selector
as a range query. AVG/MIN/MAX use `avg_over_time`, `min_over_time` or
`max_over_time` over the connector's effective resolution; evaluation timestamps
remain the provider's returned sample timestamps. This is a per-connector
capability, not a change to the meaning of the shared QueryResult.

### D5 - result and absence semantics remain typed

The connector returns the canonical series shape. Matrix and instant-vector
sources are both accepted. `EMPTY`, `NO_DATA`, `PARTIAL`, `UNKNOWN`,
`UNAVAILABLE`, `TIMEOUT` and `UNSUPPORTED` remain distinct. A measured zero is
`value: 0`. Prometheus `NaN`, `+Inf` and `-Inf` become `value: null` with
`absenceReason` `NOT_A_NUMBER`, `POSITIVE_INFINITY` or `NEGATIVE_INFINITY`;
they never become zero. The Kernel normalizer independently rejects an
unexplained null, out-of-window points, unbound entities, extra series/points
and digest/schema mismatches.

### D6 - Evidence still binds the real execution

The connector signs the exact collection bytes with the existing v2 attestation
envelope. The signature covers the source, workspace, incident, collection
identity, content digest and collection time. The Kernel verifies the signature,
writes the Evidence and only then normalizes the stored bytes into the typed
model-facing QueryResult. A digest mismatch, missing attestation or invalid
schema never falls back to a hand-built result.

### D7 - `/collect` compatibility, `/query` as the shared capability

The Zabbix connector keeps its existing provider-specific `/collect` endpoint
for historical callers and adds `/sources/{id}/query` as the canonical adapter.
Prometheus implements the same `/query` capability. This lets the Kernel use one
transport without forcing a breaking change on the first connector's public API.

## Acceptance

The isolated `task85-real-prometheus.yml` workflow starts a real Prometheus
server, a controlled exporter, PostgreSQL, the Kernel, Node runtime, Gateway and
the shipped OCI Prometheus connector. Run
[`47555331465`](https://github.com/baicie/ops-1/actions/runs/47555331465)
completed success at PR head `0750cdac`, merge ref
`1722f9b7de493b5f87d90f00e6f09eaa2e91d594`; artifact
`task85-real-prometheus-1722f9b7de493b5f87d90f00e6f09eaa2e91d594` recorded
workspace `d7634a7e-477b-4941-889a-9995a675589a`, source
`a82d3888-08ce-49e9-8f74-449969f51d0c`, incident
`4e3c1219-f67a-4c31-a69d-211240f199b8`, investigation
`4f14b9e2-8dcf-45f6-ab7e-7cc7763fae00`, Evidence
`5eb08365-2fc0-4467-8c1b-1acd1e2f2181`, and query Evidence
`071e4e13-7e01-4b92-8a61-2c8e18b7433d`. It exercised:

- a real range query returning a CPU series, an actual zero and two
  multi-series rows;
- signed Evidence with a byte-identical readback and a v2 attestation;
- digest-mismatch refusal, source failure, empty-window `EMPTY`, series and point
  budgets, and a deterministic HTTP provider driving `query_metrics` through
  the Kernel.

The provider is `DETERMINISTIC_HTTP_PROVIDER`; `realModel` is `NOT_RUN`. This is
connector and Gateway acceptance, not a real-model investigation.

## Consequences

- Adding a telemetry connector now means implementing the capability and its
  registered metric mapping, not editing a Kernel provider branch.
- A source's aggregation capability is visible in signed effective semantics;
  unexpected provider behavior becomes `UNSUPPORTED` or `PARTIAL` rather than a
  fabricated success.
- The envelope is additive for Zabbix callers. The existing `/collect` consumer
  can migrate independently.
- Historical Evidence and the Zabbix `/collect` endpoint remain readable and
  supported during rollback; the connector's signed effective claims are not
  rewritten.

## Rollback

Keep `/collect` for Zabbix and stop routing new connector queries through
`/query`. Do not delete or reinterpret existing Evidence; signed bytes retain
their original meaning. A rollback that drops the second connector must leave
the source registry entry and historical Evidence intact.
