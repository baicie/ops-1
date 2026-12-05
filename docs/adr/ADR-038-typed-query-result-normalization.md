# ADR-038: trusted normalized QueryResult

- **Status**: Accepted
- **Date**: 2026-12-05
- **Depends on**: ADR-015 (evidence attestation), ADR-033 (investigation domain), ADR-034 (bounded query gateway), `docs/standards/05-data.md`
- **Phase**: 11 Batch 2, TASK-78

## Problem

TASK-67 wired `query_metrics` to the Zabbix Source Plugin, but the tool result still
relayed the plugin's provider-specific `series` array. That array is not the typed
`QueryResult` promised by `contracts/schema/telemetry-query.v1.schema.json`. Relaying
it has three consequences:

1. The model can treat bytes before Kernel verification as telemetry fact.
2. Provider fields leak into the model context, coupling Kernel behaviour to Zabbix.
3. Raw samples can be labelled with an aggregation the source never executed.

## Decision

### D1 — Normalize only Kernel-verified bytes

The trust chain is:

```
Plugin collection
  -> plugin v2 attestation
  -> Kernel evidence writer + content digest verification
  -> typed normalizer over the stored bytes
  -> Evidence-linked QueryResult
  -> model tool context
```

The normalizer never trusts a plugin-supplied "normalized" field. It receives the
collection parsed from the exact bytes the Kernel just verified, plus the committed
Evidence id and the adapter identity that signed those bytes.

### D2 — Two digests and one normalizer version

The result keeps the raw and normalized payloads separate:

- `originalPayloadDigest`: the `sha256:<hex>` content reference the plugin signed and
  the Kernel verified (also the Evidence content reference).
- `normalizedPayloadDigest`: sha256 over canonical JSON of the normalized
  outcome, series/points, observations, warnings, truncation, effective range
  and limits, aggregation semantics, and observation time.
- `normalizerVersion`: a closed version string.
- `sourceAttestationRef`: the verified adapter id, or null. A plugin body is never
  accepted as proof that attestation happened.

The original provider-specific series stays in immutable Evidence content. It is not
put back into the model-facing result.

### D3 — Missing data and zero are different values

A real measured `0` remains `0.0`. A null sample requires a non-empty
`absenceReason`. NaN, infinity, numeric strings that cannot be parsed, and absent
numeric values never become `0`.

Every point carries `observedAt`, `value`, and `absenceReason`. Provider-specific
`occurredAt` is normalized to `observedAt`; it identifies when the source measured
the value.

### D4 — Outcomes are preserved, not collapsed

Series outcomes are `VERIFIED`, `EMPTY`, `NO_DATA`, `PARTIAL`, `UNKNOWN`,
`UNAVAILABLE`, `TIMEOUT`, or `UNSUPPORTED`. The collection outcome is sealed from the
verified payload, and a stricter series outcome can only make the result less
successful. A result with no usable observation is never `VERIFIED`.

The collection's `OK` maps to `VERIFIED`. `NO_DATA` remains distinct from `EMPTY`.
Clamped, truncated, partially answered, or partly unavailable collections are
`PARTIAL`.

### D5 — Aggregation and resolution are explicit

The Zabbix source returns raw history samples. It does not execute AVG/MIN/MAX or
time resolution. A request for one of those is refused before an outbound call with
`QUERY_AGGREGATION_UNSUPPORTED`; returning raw samples while claiming AVG is not an
allowed success. RAW is the only supported aggregation, and the series' timestamps
remain the source's observation times rather than being re-bucketed.

`effectiveLimits` reports the bounds actually enforced. `truncation` reports whether
the source or normalizer dropped any observation; dropping is never silent.

### D6 — Validation is fail-closed

The normalizer rejects, with stable codes:

- wrong entity or an unbound entity;
- out-of-window samples;
- duplicate series/timestamp identity;
- more series or points than the request allowed;
- a normalized payload over `maxBytes`;
- invalid or unsupported units;
- collection/series/sample shape errors;
- a verified-evidence reference that does not match the committed evidence.

Invalid attestation and digest mismatch are rejected by the existing Evidence writer
before normalization, not worked around here.

### D7 — Model context carries only the typed projection

The `query_metrics` tool result contains the normalized QueryResult plus its committed
`evidenceRef`. It does not contain provider `samples`, `itemId`, `key`, or an
unverified plugin `series` array. A model citation is accepted only through the
existing Evidence citation guard, bound to the real invocation that returned that
Evidence id.

## Consequences

- `telemetry-query.v1.schema.json` evolves additively. New fields are optional for old
  producers and required by the normalizer's own serializer.
- No database migration is needed. Evidence content remains the raw signed payload;
  the normalized projection is derived and persisted with the invocation result.
- Providers that cannot execute a requested aggregation must declare that capability
  and the gateway must refuse the request rather than silently downgrade it.
- Existing Zabbix evidence stays valid and readable; it is normalized only when read
  through the TASK-78 path.

## Rollback

Disable the typed projection in code and continue returning a bounded refusal rather
than raw plugin JSON. Do not delete Evidence content. Historical raw bytes remain
verifiable and immutable; the additive schema fields may be ignored by older clients.
