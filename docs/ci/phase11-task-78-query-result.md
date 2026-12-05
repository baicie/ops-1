# TASK-78: typed QueryResult normalization

Status: **implemented at the normalizer, evidence-boundary, transport and model
projection layers; exercised with unit, contract and PostgreSQL-backed tests. A
live two-node query has not been rerun for this slice.**

Base: `phase11/ai-investigation` at `9b6984b2`.

## Contract

`contracts/schema/telemetry-query.v1.schema.json` evolves additively:

- `QueryPoint.absenceReason`, non-null exactly when `value` is null.
- `QuerySeries` gains `status`, `entityRef`, `displayName`, `unit` and `labels`;
  `UNSUPPORTED` joins the series outcome vocabulary.
- `QueryResult` retains `effectiveBounds` and adds the task-specified
  `effectiveLimits` name, typed aggregation semantics, `normalizerVersion`,
  `originalPayloadDigest`, `normalizedPayloadDigest`, `sourceAttestationRef`,
  the Kernel-recorded evidence content status and verified trust, and the
  normalizer's supported aggregation set.
- The negative contract checks reject an unexplained null and a numeric zero
  carrying an absence reason, while accepting a real zero and an explained
  absence.

ADR-038 records the trust chain and the decision to refuse non-RAW aggregation
instead of mislabelling raw samples.

## Implementation

`apps/kernel/src/telemetry_query.rs` now owns:

- `normalize_verified_collection`, a pure fail-closed normalizer over the
  plugin collection tied to the exact `contentRef` the Evidence writer verified;
- canonical hashing of the normalized projection, separate from the original
  signed payload digest;
- series/points/window/entity checks, total point and byte bounds, duplicate
  timestamp rejection, source coverage and truncation semantics;
- `into_model_projection`, which emits normalized points only for a VERIFIED
  result whose Evidence is STORED and SOURCE_ATTESTED. Raw `itemId`, `key`,
  provider `samples` and unverified series are not copied into the model result;
- a bounded non-verified result for EMPTY/NO_DATA/PARTIAL/UNKNOWN/UNAVAILABLE/
  TIMEOUT that has no Evidence reference and no synthesized digest.

`apps/kernel/src/investigations.rs` normalizes only after
`append_investigation_evidence` returns the committed row, and it normalizes the
stored bytes read back through the fixity check, not the plugin's collect
response. The projection therefore carries the Evidence id/trust/status the
writer established rather than a plugin claim. The query catalogue now advertises
only RAW aggregation and describes the typed result.

`apps/kernel/src/incidents.rs` returns the stored `EvidenceView` from the
investigation writer instead of only its id. This is an internal signature
change; it lets the gateway read the Kernel-computed digest and verified trust
without a second trust path.

No migration was added. The raw signed collection remains in immutable Evidence
content; the normalized projection is derived and stored with the invocation
result.

## Verification actually run

```
cargo test -p opsweave-kernel --bin opsweave-kernel telemetry_query::tests::
25 passed; 0 failed

OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task78_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
76 passed; 0 failed

cargo test -p opsweave-kernel --bin opsweave-kernel
482 passed; 0 failed

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
Finished

cargo fmt --all -- --check
passed

python3 tests/contract/validate_contracts.py
contract validation passed; schemas: 24; examples validated: 7

node --test server.test.mjs   (plugins/zabbix-source/backend)
25 passed; 0 failed

node --test zabbix.test.mjs   (plugins/zabbix-source/backend)
27 passed; 0 failed
```

The PostgreSQL test writes a real v2 HMAC attestation through the existing
Evidence writer, reads back `SOURCE_ATTESTED`/`STORED` plus the Kernel-computed
digest, then normalizes the verified collection. It asserts a real zero remains
`0.0`, the original digest matches, the Evidence ref is retained, and raw
provider fields are absent from the model projection.

Normalizer counterexamples cover raw metric, real zero, missing point, partial
series/limited coverage, wrong entity, max points, max bytes, out-of-window
sample, duplicate timestamp, unknown unit and digest mismatch. Invalid
attestation is exercised separately by the established Evidence tests
(`g11_evidence`/`g12` suites), not duplicated here.

## Gaps and non-claims

- This slice does not rerun the real Zabbix two-node acceptance; the recorded
  TASK-70 run predates TASK-78. `REAL_LIVE_TASK78` remains `NOT_RUN`.
- No real model call was made. The deterministic provider is not a model.
- Provider-specific series are intentionally kept out of the model projection;
  the typed result is stored with the invocation record through the existing
  result path, while the raw signed bytes remain Evidence content.
- The gateway supports only RAW aggregation because the Zabbix adapter returns
  raw `history.get` samples. AVG/MIN/MAX are refused as unsupported rather than
  silently downgraded.
- Existing historical Evidence rows are not rewritten. Only the new query path
  projects typed telemetry.

## Rollback

Revert the code and additive contract fields; stop serving typed projections
rather than relaying raw plugin JSON to the model. Keep Evidence content intact.
The schema additions can be ignored by older readers, and no migration needs
reversal because none was added.
