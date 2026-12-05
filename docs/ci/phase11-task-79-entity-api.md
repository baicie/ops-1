# TASK-79: Entity API and temporal topology

Status: **implemented and locally verified; real Zabbix metadata synchronization was
exercised through deterministic plugin-transport fixtures, not a live Zabbix instance.**

## Scope and assumptions

- taskId: `TASK-79`
- repository: `baicie/ops-1`
- baseSha: `9b6984b230677d31e583d67c1d803137fa6e25d8`
- branch: `phase11/task79-entity-api`
- worktree: `/Users/liuzhiwei/Desktop/workspace/git-code/ops-1-task79`
- initial status: clean
- temporary evidence: `tests/ui/artifacts/task79/` (ignored, not a tracked baseline)
- intended scope: entity contracts/read API, temporal subgraph, source metadata sync,
  metric bindings, Investigation Workspace entity context, tests and this report

The implementation reuses the TASK-64 entity core, migration 0040, the existing
workspace/incident authorization predicate, and the Zabbix plugin's `hosts`/`items`
capability. It does not add a second entity authority, a CMDB editor, or a direct
Kernel-to-Zabbix connector.

## Contracts and migration

- `contracts/openapi/investigation-v1.yaml`: scoped list/detail/relations/subgraph and
  source-sync paths; `asOf` is required for subgraph.
- `contracts/schema/entity-identity.v1.schema.json`: EntityPage, EntityDetail,
  MetricBinding and SourceSyncResult shapes; subgraph carries `asOf`.
- Migration `0048_entity_metric_bindings.sql`: additive source-native metric binding
  table guarded by a trigger that requires a HOST entity in the same workspace and
  source. Rollback comments drop only the additive table/trigger/function.

## Authorization

Every entity read names exactly one of `workspaceId` or `incidentId`.

- `incidentId`: resolved through the same `DataScope` + incident predicate as
  `GET /api/v1/incidents/{id}`; out of scope and nonexistent both return 404.
- `workspaceId`: admitted only through current `business_workspace_members` membership.
- Neither scope returns `ENTITY_SCOPE_REQUIRED`; both returns `ENTITY_SCOPE_AMBIGUOUS`.
- Entity IDs are never accepted as authority. Enumeration inside a permitted scope is
  bounded (max 50) and cursor-signed.
- Source sync requires an operator/admin session and workspace membership. It calls the
  READY plugin instance through the data proxy with a signed user context; it does not
  contact Zabbix from the Kernel or browser.

## Temporal topology

`bounded_subgraph` applies:

```
valid_from <= asOf AND (valid_to IS NULL OR valid_to > asOf)
```

inside the recursive traversal and in the edge projection. A relation created after the
incident cannot be treated as present at incident time. `observed_at` remains provenance;
validity decides membership. All relation kinds/assertion kinds remain the TASK-64 closed
sets, and the response preserves `sourceRef`, `validFrom`, `validTo`, `observedAt` and
`assertionKind`.

## Source synchronization and metric bindings

The sync maps `source_ref = zabbix:<sourceId>`, `native_id = hostId` to `HOST` entities,
then fetches each host's items and upserts bindings keyed by
`(workspace, source, entity, metricNativeId)`. Display names are labels, never identity.
Same-name objects from two sources remain distinct rows. `TEXT`/`UNSUPPORTED` items are
listed as metadata-only; `FLOAT`/`INTEGER` are queryable. A failed inventory read returns
a stable error and does not delete prior metadata.

What the UI calls queryable is the conjunction of the item's numeric type and the
deployment-owned TASK-76 `automation_metric_hosts` binding. Inventory proves existence;
it does not grant query authority.

Verification was **fixture-backed**: no local live Zabbix instance was available. The
Kernel code compiles against the existing plugin contract, and the existing plugin socket
suite (25/25) proves the hosts/items transport and identity boundary. This is not claimed
as a real Zabbix metadata run.

## UI

The Investigation Workspace's existing incident detail pane now contains
`EntityContext`:

- affected host and source-native id;
- related service from the returned counterpart entities;
- source and source state;
- queryable metric rows with value type and unit;
- relation kind, assertion kind, relation source and validity time;
- explicit as-of timestamp.

Loading, empty, error and ready states are distinct; server text is not rendered.
`tests/ui/task79-entity.spec.ts` exercises ready, empty, unlinked and forbidden/error
states and captures 1440/1024/390 in light and dark. Screenshots were manually inspected from
`tests/ui/artifacts/task79/`; the images are intentionally untracked evidence.

## Commands actually run

```
cargo check -p opsweave-kernel --bin opsweave-kernel
OPSWEAVE_TEST_DATABASE_URL=postgres://127.0.0.1:5432/opsweave_task79_entity \
  OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
  cargo test -p opsweave-kernel --bin opsweave-kernel -- --test-threads=1
OPSWEAVE_TEST_DATABASE_URL=postgres://127.0.0.1:5432/opsweave_task79_entity \
  OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
  cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::entity_topology_answers_at_the_requested_instant -- --test-threads=1
pnpm --filter @opsweave/ops-web test
pnpm --filter @opsweave/ops-web typecheck
pnpm --dir tests/ui exec playwright test --config task79-entity-visual.config.ts
python3 tests/contract/validate_contracts.py
node scripts/check-i18n.mjs
node --test plugins/zabbix-source/backend/server.test.mjs
```

Result: 471 passed, 0 failed. The full Kernel suite includes all four entity API
tests, including a fake-plugin HTTP sync that maps a host and two items into one
HOST and two metric bindings (one queryable FLOAT, one metadata-only TEXT).

`pnpm --filter @opsweave/ops-web test`: 8 files, 251 tests passed.

`pnpm --dir tests/ui exec playwright test --config task79-entity-visual.config.ts`:
4 passed; ready, empty/error, unlinked-host, and the 1440/1024/390 × light/dark ×
en/zh-CN matrix.

`python3 tests/contract/validate_contracts.py`: passed (24 schemas).

`node scripts/check-i18n.mjs`: OK; 19 unused-key warnings remain, all outside
the Entity Context keys.

`node --test plugins/zabbix-source/backend/server.test.mjs`: 25 passed.

`node tests/ci/check-spec-coverage.mjs`: the TASK-79 browser spec reports
`COVERED` by `ci.yml` `task79-entity-screenshots`.

`node tests/ci/check-gate-contract.mjs`: 0 problems.

`node tests/ci/check-gate-dag.mjs`: 21 jobs, 20 named by ci-gate, 0 unknown.

`node tests/ci/ci-gate.mjs --selftest`: 93/93 pass.

## Known gaps

- No real Zabbix API call was made in this workspace; deterministic fixture transport is
  the verification level.
- No automatic recurring synchronization job or scheduler was added; the explicit sync
  endpoint is the minimal TASK-79 surface.
- Relations are displayed, not edited, in the Investigation Workspace. There is no CMDB
  editor or full topology canvas, by design.
- The real browser matrix uses a component harness with real component/rendering code and
  deterministic API responses because the local worktree has no seeded Kernel stack.
