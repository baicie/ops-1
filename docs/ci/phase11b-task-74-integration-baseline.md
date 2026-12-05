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
