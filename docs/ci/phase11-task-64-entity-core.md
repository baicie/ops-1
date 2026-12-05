# TASK-64: entity identity core

Status: **core superseded by TASK-79 for HTTP routes and source sync; this record
documents the original TASK-64 slice.**

## Implemented

- `contracts/schema/entity-identity.v1.schema.json`: Entity, Relationship, Subgraph.
- Migration `0040_investigation_entity_identity.sql`: source-native unique identity,
  temporal relations, workspace/evidence guards.
- `apps/kernel/src/entities.rs`: `resolve_entity`, `declare_relation`,
  `bounded_subgraph`.
- ADR-035.

## Verification

Real PostgreSQL 17.10, throw-away `opsweave_task62_test`, migrations through 0040:

```
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task62_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::entity_identity
1 passed; 0 failed
```

The test proves:

- same workspace + source + nativeId + type returns the same `entityId`;
- the same nativeId in another workspace is a different entity;
- a `DECLARED` `Service → Host` relation is accepted;
- a cross-workspace relation is refused by the database;
- `bounded_subgraph(depth=1)` returns 2 nodes / 1 edge and is not truncated.

Contract validation: 19 schemas, valid JSON Schema.

## Not implemented

- No `/api/v1/entities` routes. The service layer has no HTTP caller yet.
- No Zabbix synchronization job that turns `host.get`/`item.get` into explicit
  `resolve_entity` calls.
- No Ops Web entity/topology page.
- No automatic resolution or LLM-driven merge; this is deliberate.
- `INFERRED` relations are distinguishable in storage but no UI currently renders the
  assertion kind.

The next slice is the explicit Zabbix host/item sync and a read-only bounded subgraph API
for the investigation panel; neither should create a second entity authority.
