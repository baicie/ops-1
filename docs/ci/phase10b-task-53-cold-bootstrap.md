# TASK-53: cold bootstrap from a verified snapshot

Baseline `main` = `69a24cfb`, 2026-11-30. Every number below was produced on this
machine by the command named beside it.

## The claim this task tests, stated precisely

> A fresh, empty Maven local repository + one snapshot + `mvn -o` produces the build
> artifact, with no other dependency input and no fallback to Central.

That is narrower than "the repository is air-gapped", and the narrower claim is the
one that was tested. What still comes from outside the snapshot:

| input | source | in scope here |
|---|---|---|
| JDK, Maven | the image | no |
| Node / pnpm dependencies | `pnpm install` | no |
| Docker base images | the daemon | no |
| **Maven artifacts** | **the snapshot** | **yes** |

The brief is explicit that a Java Maven offline success must not be described as a
whole-repository air-gapped result, and this document does not.

## The chain

```
build closure (TASK-52, 400 artifacts, proven by an offline build)
  -> snapshot  (content-addressed tar, every hash checked against the closure)
  -> fresh empty repository
  -> restore
  -> verify every hash again, in the restored repository
  -> mvn -o, with an UNREACHABLE mirror configured
  -> the artifact
```

## Measured

**Building the snapshot** — `scripts/ci/snapshot-maven-repo.sh`:

```
/var/folders/.../repo-38b804a9d20dbab2b678382c46813c40b01919472fc036a34263ccaaf3722454.tar
sha256=38b804a9...  artifacts=400  bytes=53617664
```

51 MiB. The name is the content hash: two snapshots of the same repository have the
same name, and a changed snapshot cannot keep the old one.

**The cold build** — `scripts/ci/cold-bootstrap-verify.sh`:

```
cold bootstrap: restored 400 artifact(s) into an empty repository, built offline
artifact: plugins/hello-java/target/hello-java-0.0.1.jar (20058375 bytes)
```

**Offline is enforced, not promised.** `-o` is Maven's promise not to resolve
remotely; to make the promise checkable the build also points at an unreachable
mirror (`https://127.0.0.1:1/nonexistent`). A build that ignored `-o` would fail
visibly instead of succeeding quietly.

| case | result |
|---|---|
| snapshot restored, unreachable mirror, `-o` | **BUILD SUCCESS, 2.934 s** |
| no snapshot, `-o` | **`Non-resolvable parent POM … spring-boot-starter-parent:pom:3.3.5 (absent)`** |
| one artifact tampered, then `--verify` | **1 mismatched, exit 1** |

The second row is the important one for trust: without the snapshot the build
**fails** rather than silently reaching Central. A cold machine that has no snapshot
must not look like a cold machine that has one.

## Safety properties, each with the failure it prevents

| property | prevents |
|---|---|
| archive is named by its content hash | a changed snapshot keeping a trusted name |
| every artifact verified against the closure before and after restore | a tampered repository becoming a trusted snapshot |
| `*.lastUpdated` / `resolver-status.properties` refused | restoring a *failed download* so Maven skips a real fetch |
| no `..` or absolute path in the archive | a restore writing outside the target |
| size limit (512 MiB) | unpacking an absurd archive |
| the target repository is checked EMPTY first | "restoring" into a repository that already had the answer |

The last one matters for the test's credibility: a restore into a repository that was
already warm would pass every hash check and prove nothing.

## Counterfactuals

`tests/ci/cold-bootstrap.test.sh`, **4/4**, on synthetic archives so the suite needs
no 51 MiB fixture:

| case | expectation |
|---|---|
| a missing snapshot | refused |
| an archive containing `..` | refused |
| an archive containing an absolute path | refused |
| an empty archive | refused |

Each runs before any extraction, so a refusal cannot have had side effects.

## Why not an OCI snapshot or a Nexus

The brief asks for this evaluation explicitly. Measured sizes:

| option | cost | verdict |
|---|---|---|
| GitHub Actions cache | already in use; evicts, not content-addressed | insufficient alone — an eviction means a cold build with no input |
| Actions artifact upload | 51 MiB per run, retained per policy | **not chosen**: the artifact is per-run, not a named trusted input |
| content-addressed tar | 51 MiB, reproducible name, no service | **chosen** |
| OCI blob | needs a registry and auth for a 51 MiB input | over-scoped for one Java plugin |
| Nexus / Artifactory | a service to run, back up and secure | **forbidden by the brief for this size** |

The tar is the smallest thing that provides content addressing and a verifiable
restore. If the closure grows past what a runner can hold, the OCI option becomes
the next step — this document does not claim it never will.

## What is still open

- **No CI integration.** The snapshot is not uploaded or restored by any workflow.
  Doing that needs a decision on where it lives (release asset, OCI, cache) which the
  brief defers until the cost measurement exists.
- **No cost measurement.** The brief asks to compare cold bootstrap, warm build,
  snapshot transfer, cache hit rate and wasted runner minutes. This machine has no
  runner and the numbers would not be comparable; recording them from a laptop would
  repeat the "number from a different sample" mistake this project has already made.
- **Not the other two workflows.** `plugin-lifecycle.yml` and
  `runtime-conformance.yml` build the same POM and would use the same snapshot; they
  are not wired to it.
