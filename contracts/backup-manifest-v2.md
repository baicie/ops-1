# OpsWeave Platform Backup Manifest v2

Status: draft for TASK-42. The producer is `scripts/platform_up.sh backup`; the
consumer is `scripts/platform_up.sh restore`. `scripts/restore.sh` reads only
PostgreSQL dumps and is out of scope.

## Archive layout

```
opsweave.sql.gz          PostgreSQL custom-format dump, gzip
kernel-data/             /app/data from the Kernel volume
kernel-data.sha256       per-file sha256 inventory
ARTIFACTS.json           artifact inventory (format 2)
REGISTRY.json            registry references (format 2)
MANIFEST                 this document
```

## MANIFEST keys

Every line is `key=value`. Values never contain a newline. JSON values are
single-line canonical JSON.

| key | required v2 | meaning |
|---|---|---|
| `format` | yes | `2` |
| `backup_id` | yes | opaque unique id; `<UTC timestamp>-<random>` |
| `created_at` | yes | UTC ISO 8601 |
| `source_project` | yes | Compose project that produced the backup |
| `source_platform_dir` | yes | absolute platform directory |
| `source_host` | yes | hostname |
| `image` | yes | image reference of the running Kernel |
| `source_commit` | yes | `commitSha` reported by the Kernel, or empty |
| `application_version` | yes | `version` reported by the Kernel |
| `schema_version` | yes | max applied migration version (`_sqlx_migrations`) |
| `kernel_version` | yes | `/api/v1/version` JSON |
| `database_bytes` | yes | size of `opsweave.sql.gz` |
| `database_sha256` | yes | sha256 of `opsweave.sql.gz` |
| `database_dump_hash` | yes | `sha256:<same>`; the name used by TASK-42 |
| `kernel_files` | yes | number of files in `kernel-data/` |
| `package_store_hashes` | yes | `kernel-data.sha256;sha256=<hash>;files=<n>` |
| `artifact_inventory` | yes | `ARTIFACTS.json;sha256=<hash>;count=<n>` |
| `registry_artifact_references` | yes | `REGISTRY.json;sha256=<hash>;count=<n>` |
| `registry_included` | yes | `no`; Registry blobs are external |
| `encryption_key_requirement` | yes | `NONE` or `KERNEL_ENV:<KEY>[,<KEY>...]` |
| `node_identity_requirement` | yes | `NEW_NODE_IDENTITY` |
| `consistency_mode` | yes | `QUIESCED` or `LIVE` |
| `consistency` | yes | human-readable description; kept for format 1 readers |
| `recovery_compatibility` | yes | `RESTORE_FORMAT=2;SCHEMA=<n>;FORWARD_ONLY=1` |

## ARTIFACTS.json

```json
{"files":[{"path":"./packages/foo.zip","sha256":"sha256:...","bytes":123}]}
```

Paths are relative to `kernel-data/` and are the same paths listed in
`kernel-data.sha256`.

## REGISTRY.json

```json
{"artifacts":[{"pluginId":"opsweave.data-catalog","version":"0.0.1",
  "imageRef":"registry.example:5000/opsweave/data-catalog@sha256:...",
  "bundleDigest":"sha256:...","artifactDigest":"sha256:..."}]}
```

`imageRef` MUST contain an immutable `@sha256:` digest. A tag-only reference is
not acceptable for recovery.

## Compatibility

- format 1 is readable only with `OPSWEAVE_RESTORE_ALLOW_LEGACY=1`; the restore
  reports `REDUCED_EVIDENCE`.
- format 2 is forward-only. A backup whose `schema_version` is greater than the
  target image's `_sqlx_migrations` maximum is refused before any target write.
- Missing required v2 keys are refused with the key name, not a generic error.

## Restore invocation

The restore environment is part of the contract. Every variable is checked
before a writer is stopped:

| variable | required | meaning |
|---|---|---|
| `OPSWEAVE_RESTORE_FORCE=1` | yes | permission to overwrite; not an identity |
| `OPSWEAVE_RESTORE_CONFIRM_PROJECT` | yes | must equal the current `OPSWEAVE_PROJECT` |
| `OPSWEAVE_RESTORE_TARGET_KIND` | yes | `isolated` or `replace` |
| `OPSWEAVE_RESTORE_REPLACE_EXISTING=1` | for `replace` | also required if an `isolated` target already has business rows |
| `OPSWEAVE_RESTORE_REQUIRE_SOURCE_STOPPED=1` | recommended | refuses if the manifest's source project still has running containers |
| `OPSWEAVE_RESTORE_ALLOW_LEGACY=1` | format 1 only | accepts `REDUCED_EVIDENCE` |
| `OPSWEAVE_IMAGE` | yes | image the restored platform runs |

`isolated` must name a different Compose project from the manifest's
`source_project`. `replace` must name the same project and is the only mode that
may overwrite an environment that already holds business rows. A bare
`OPSWEAVE_RESTORE_FORCE=1` is refused with the name of the first missing
identity variable.

Format 1 cannot prove the source project, schema, Registry references or external
key requirement. It is accepted only with `OPSWEAVE_RESTORE_ALLOW_LEGACY=1`,
prints `REDUCED_EVIDENCE`, and must not be presented as a production recovery.
