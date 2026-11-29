# TASK-52: the build dependency closure

Baseline `main` = `b1ab1f46`, 2026-11-29. Every number below was produced on this
machine by the command named beside it.

## Why the runtime manifest is not a closure

`tests/ci/fixtures/hello-java-runtime-deps.txt` (TASK-34) records **34** coordinates
from `dependency:list -DincludeScope=runtime`. Measured against that file:

```
grep -c 'maven-plugin|spring-boot-maven-plugin'   ->  0
```

**Zero build plugins.** A machine restored from it cannot run `mvn package`,
because the build needs what the application does not: the parent POM and its BOM
imports, `maven-compiler-plugin`, `maven-jar-plugin`, `maven-resources-plugin`,
`maven-surefire-plugin`, `spring-boot-maven-plugin` and each plugin's own
dependency tree.

The two files answer different questions and both are kept:

| manifest | question | size |
|---|---|---|
| `hello-java-runtime-deps.txt` | what does the application need at run time | 34 coordinates |
| `hello-java-build-closure.txt` | what does `mvn package` need, cold | **400 artifacts** |

## How the closure is built

Not by enumerating coordinates by hand — the brief is explicit, and it is right:
a hand-written list is a guess about what Maven needs.

```
mvn -B -Dmaven.repo.local=<empty> -f plugins/hello-java/pom.xml -DskipTests package
```

An **empty** local repository, populated by the real production target. Whatever
Maven needed to complete it is the closure by construction.

Then the closure is **proven rather than assumed**:

```
mvn -o -B -Dmaven.repo.local=<same> -f ... package
```

Offline against the same repository. Measured on this machine:

```
populating an empty local repository: /var/folders/.../tmp.v6eNLIsloC
proving the closure offline against the same repository
recorded 400 artifact(s) to tests/ci/fixtures/hello-java-build-closure.txt
the closure was proven by an offline build against the same repository
```

## What the manifest records

```
# fingerprint pom=c984abfc... maven=3.9.16 jdk=25.0.3 os=Darwin/arm64 profiles=none args=-B -f ... package
26e82330...  363  aopalliance:aopalliance:pom:1.0  central  aopalliance/aopalliance/1.0/aopalliance-1.0.pom
```

| field | why |
|---|---|
| `sha256`, `size` | a restore can be verified byte for byte instead of trusted |
| `coordinate` | parsed from the repository layout, so a reader can name a file |
| `origin` | from `_remote.repositories`, so a closure from two repositories is not mistaken for one |
| `fingerprint` | POM hash, Maven version, JDK, OS/arch, active profiles and build args — the inputs that decide WHICH closure is correct |

## Deliberately excluded

```
*.lastUpdated, resolver-status.properties
```

These record a **failed or in-progress download**, not an artifact. Restoring one
into a fresh repository tells Maven an artifact is present when it is not — the
"cache failure marker" the brief names. The generator skips them and the verifier
fails if one appears in the manifest.

`_remote.repositories` is read for `origin` and is not itself a dependency.
Credentials are never read and never written.

## Verifying a closure

`scripts/ci/verify-build-closure.sh` checks the three things that make a recorded
closure usable, and optionally verifies every hash:

| check | failure it catches |
|---|---|
| fingerprint | the POM changed; the closure describes a different project |
| parent POM present | a cold build fails at project load |
| ≥4 build plugins present | this is the runtime manifest again, not a closure |
| no failure markers | Maven would skip a real fetch |
| `--verify <repo>` | a missing or tampered artifact |

Measured against the populated repository:

```
verified 400 entries against /var/folders/... (0 missing, 0 mismatched)
```

## The counterfactuals

`tests/ci/verify-build-closure.test.sh`, **8/8**, each a way a plausible-looking
manifest is unusable:

| case | expectation |
|---|---|
| a complete closure | passes |
| no parent POM | fails |
| no build plugins | fails |
| a `.lastUpdated` entry | fails |
| stale POM fingerprint | fails |
| `--verify` with artifacts missing | fails |
| `--verify` with every hash correct | passes |
| `--verify` with a tampered artifact | fails |

The last two are what make `--verify` worth having: a check that only ever failed
would be as useless as one that only ever passed.

## What this does not claim

- **Not a cold bootstrap.** This records the closure and proves it builds offline
  against the repository that produced it. Restoring it onto a **fresh** machine and
  building there is TASK-53, and it is not done.
- **Not multi-platform.** The fingerprint pins `Darwin/arm64` here; a Linux runner
  resolves a different set for some plugins, and the CI step will record its own.
- **Not a snapshot format.** The manifest names artifacts by coordinate and hash; it
  does not package them. Whether GitHub cache, an artifact upload or an OCI blob is
  the transport is TASK-53's decision, and this file deliberately does not pick one.
