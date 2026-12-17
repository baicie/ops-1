# TASK-74: Phase 11 integration baseline

Status: **baseline recorded; no code change.** This is the integration line for
Phase 11B, not a release approval.

## Recorded identity

```text
repository       baicie/ops-1
base             origin/main = 17b2297c0d3a3a89899d2fed84c7514e3f7a8b9a
head             phase11/ai-investigation = c5b098028140a717a4fabdaa589221feb8f1331d
merge base       17b2297c0d3a3a89899d2fed84c7514e3f7a8b9a
branch ahead     60 commits
branch behind    0 commits
pull request     #309, Draft, OPEN
merge state      CLEAN
changed files    149 (34 modified, 115 added)
line counts      15,606 insertions, 163 deletions
```

`origin/main` already contains TASK-60:

- `e6c49837` immutable artifact identity;
- `17b2297c` the merged evidence/NO_GO record.

The Phase 11 branch therefore inherits the immutable artifact contract; TASK-74
does not reimplement it.

## Change classification

| class | files |
|---|---:|
| product code (`apps/`, `packages/`, `plugins/`) | 26 |
| tests | 27 |
| evidence artifacts | 64 |
| documentation | 21 |
| contracts | 5 |
| migrations | 6 |
| CI/tooling | 5 |
| repository metadata (`.gitignore`) | 1 |
| **total** | **149** |

The largest source changes are:

| file | insertions |
|---|---:|
| `apps/kernel/src/investigations.rs` | 1,348 |
| `apps/kernel/src/investigations_tests.rs` | 1,295 |
| `apps/kernel/src/telemetry_query.rs` | 748 |
| `apps/ops-web/src/investigation-panel.tsx` | 238 |
| `apps/kernel/src/entities.rs` | 336 |

The six migrations are additive:

```text
0038_investigation_domain_contract.sql
0039_telemetry_query_budget.sql
0040_investigation_entity_identity.sql
0041_investigation_no_progress.sql
0042_investigation_verification_observation.sql
0043_query_invocation_vocabulary.sql
```

The contracts are the investigation OpenAPI plus the entity-identity,
telemetry-query, golden-case and investigation-report schemas. No generated
source was hand-edited by this record.

## Verified regression baseline at the recorded head

The complete PR matrix at `3c9e93d9` passed; final documentation head
`c5b09802` passed all reported checks after re-running the same matrix:

```text
ci.yml                    47436573589  attempt 1  success
runtime-conformance.yml   47436573491  attempt 2  success
data-foundation.yml       47436573556  attempt 1  success
g12-acceptance.yml        47436573670  attempt 1  success
platform-linux-acceptance 47436573487  attempt 1  success
plugin-lifecycle.yml      47436573598  attempt 1  success
phase11-real-zabbix.yml   47436573490  attempt 1  success
reliability.yml           47436573679  attempt 1  success
typed-pipeline-contracts  47436573488  attempt 1  success
```

Final docs head runs:

```text
phase11-real-zabbix   47444454688  success
platform-linux        47444454693  success
typed-pipeline        47444454710  success
g12-acceptance        47444454711  success
runtime-conformance   47444454726  success
data-foundation       47444454758  success
ci                    47444454790  success
reliability           47444454824  success
plugin-lifecycle      47444454846  success
```

The real-Zabbix evidence at code head `3c9e93d9` recorded seven non-empty
samples (`12, 18, 21, 19, 91, 96, 97`) and uploaded artifact `15894993586`.
That is `REAL_TELEMETRY_VERIFIED`, not a real-model result.

## Integration policy for Phase 11B

- This branch remains the product integration line.
- Short-lived branches may be created from this branch for security, query,
  evidence, provider, evaluation and ingestion work.
- The Draft PR #309 is not merged without explicit authorization; the Roadmap
  Scope Gate and Phase 10 `NO_GO` remain unchanged.
- No force push, squash rewrite or history discard is used to reduce the PR.
- Evidence artifacts remain tracked evidence, not disposable build output.

## Known limits at the baseline

- Real model: `BLOCKED_AUTH`.
- The recorded live investigation has no explicit `EvidenceGap → Query →
  Resolution` sequence yet.
- Zabbix event ingestion is harness-driven, not automatic trigger ingestion.
- The twelve-case corpus ground truth is `DRAFT`; its scoring semantics are
  heuristic where TASK-86 requires structured verification.
- No second connector exists; Prometheus remains an evaluation.
- Phase 10 staging remains blocked by external credentials/capacity.

## TASK-75/76/77 security slice

Committed as `c1a1e0ae`; the exact-SHA real-Zabbix workflow passed again at
`20336d27` after the deterministic provider stopped supplying a model-authoritative
`queryId`.

```text
gate state        c1a1e0ae — Kernel/web/contracts/ci-gate green
real Zabbix       20336d27, run 47500857457, attempt 1, success
artifact          15924483768
dynamicQuery      VERIFIED
query samples     12, 18, 21, 19, 91, 96, 97
realModel         BLOCKED_AUTH
```

Verified counterexamples on PostgreSQL:

- Run A naming same-incident Run B is refused before any budget reservation;
  both runs keep zero query/outbound counters and no Evidence is written.
- Mixed `metricRefs` and unknown/oversized intent fields are refused by the typed
  parser before a plugin call.
- A source in another workspace is refused even when the account is a member of
  both workspaces.
- An unauthorized item or the wrong host for a bound item is refused.
- A cancelled run cannot commit a late query Evidence row.
- Peer-run tests, cross-workspace tests, host/item binding tests and the
  cancellation fence were run with `OPSWEAVE_REQUIRE_TEST_DATABASE=1`.

Known remaining gaps after this slice:

- The query budget is still a conservative single-call reservation, not a
  `RESERVED → EXECUTING → CONSUMED/RELEASED` settlement machine.
- The real path still labels `realModel=BLOCKED_AUTH`; the deterministic HTTP
  provider is not a model.
- Entity HTTP routes and source metadata synchronization are not yet mounted.
- The explicit EvidenceGap → Query → Resolution lifecycle is not yet complete.

## TASK-86 structured evaluation slice

Committed as `a1ba1e53` and corrected in `068fbd1a`.

```text
contracts      golden-case.v2 + golden-replay.v2
evaluator      STRUCTURED_V2; v1 retained as explicitly labelled HEURISTIC_V1
tests          47/47 across v2 + v1 evaluation suites
contracts      24 schemas, examples valid
ci wiring      ci.yml + g12-acceptance path filters
```

The v2 evaluator rejects prose-only cause matching, arbitrary evidence UUIDs,
foreign-incident citations, digest mismatch, malformed replay metadata, absent
coverage treated as 100%, empty-run abstention, and over-budget execution. It
does not yet have a live v2 corpus or evidence-inventory exporter; those remain
TASK-87/88 work and must not be represented as a quality baseline.
