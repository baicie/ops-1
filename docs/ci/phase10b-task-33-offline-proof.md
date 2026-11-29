# TASK-33: the offline proof, and what it is a proof of

Baseline `main` = `6f1b5d56`, 2026-11-29. Every measurement below was run on this
machine or read from a named CI run.

## The question, and why it is two questions

TASK-32 established that the Maven cache removes Central from the warm path: 400
`Downloading from central` lines became 0, and the build went from 14.6 s to 2.2 s
(`docs/ci/phase10b-task-32-cache-measured.md`).

That measurement answers *"was the cache populated?"*. It does not answer *"can this
build run with Central unreachable?"* — those are different claims, and a job that
restores a cache and then still contacts Central for anything would satisfy the first
and fail the second.

`scripts/ci/verify-offline-maven.sh` answers the second, with `mvn -o`.

## Why it cannot be a flag on the existing build

`scripts/build-plugins.sh` runs `mvn -B -U`, and **`-U` is load-bearing**. Its comment
records the measurement that put it there (run `45001045124`):

```
attempt 1 failed with a 429, the retry ran 16 seconds later and failed immediately with
  was not found in ... during a previous attempt. This failure was cached in the local
  repository and resolution is not reattempted until the update interval of central
  has elapsed or updates are forced
```

Maven had memoised the failure, so the retry never issued a request. `-U` is what makes
the retry a retry.

**`-U` is also what requires Central.** The flag that makes failure recovery work is the
flag that defeats the offline proof. One command cannot hold both properties, so the
offline build is a second command in a second step. That is the whole design, and it is
the reason this is a new script rather than a conditional inside the existing one.

## What was measured before writing it

| check | command | result |
|---|---|---|
| `-o` succeeds on a warm repository | `mvn -B -o -f plugins/hello-java/pom.xml -DskipTests package` | **BUILD SUCCESS, 1.489 s** |
| `-o` fails on an empty repository | same, with `-Dmaven.repo.local=$(mktemp -d)` | **`Non-resolvable parent POM … spring-boot-starter-parent:pom:3.3.5 (absent)`** |

The second row is the counterfactual, and it is the one that matters: a verifier that
passed on an empty cache would be a green step asserting nothing. The first version of
the test harness for this script had both directions failing — it passed the exit code
as a filename — which is exactly the shape the row is there to catch.

## What it proves, and what it does not

**It proves** every artifact this build needs is present locally, so a Central outage
cannot stall it. Four such outages across six runs are recorded in
`phase10a-dependency-reliability.md`; this is the assertion that those cannot recur on
a warm key.

**It does not prove** an air-gapped build from a clean machine. A cold cache still
resolves from Central — that is what the online build above it is for. The brief is
explicit that a network-warmed test is not an offline proof, and this is the opposite
direction: a proof the warm path is real, not a proof the build needs no network at all.

**It is not a substitute for TASK-32's measurement.** `-o` succeeding says the
resolution was satisfied locally; it does not say how long it took or that the cache
was hit rather than the artifact being vendored into the image. Both are recorded, and
neither is claimed by the other.

## The step, in place

In `data-foundation.yml`'s `legacy-regression` job, immediately after the online build:

```yaml
- name: The Maven dependency set resolves offline
  run: bash scripts/ci/verify-offline-maven.sh
- name: The offline verifier fails on an incomplete cache
  run: bash tests/scripts/verify-offline-maven.test.sh
```

The second step is the verifier's own counterfactual, with a stub `mvn` on `PATH`: no
network, no real Maven, and it fails if the script ever stops passing `-o` or stops
propagating a non-zero exit. Seven assertions, all measured on this machine.

## What is still open

- **The other two Java-building workflows** (`plugin-lifecycle.yml`,
  `runtime-conformance.yml`) restore the same cache key but have no offline step. They
  are the same risk and the same fix; not done here to keep this change reviewable.
- **The cold-key path** is unmeasured after the cache change, as recorded in the
  TASK-32 document. An offline step on a cold key fails by design, and nothing in this
  change records how expensive that is.
