# TASK-54: the production Maven build is offline-first

Baseline `main` = `b1ab1f46`, 2026-11-29. Both paths below were run on this machine.

## What was wrong with the shape

`scripts/build-plugins.sh` runs `mvn -B -U ... package`, always online. The offline
check (`verify-offline-maven.sh`, TASK-33) ran **after** it. So the sequence proved
"the repository is warm" and then never used that fact: every production build still
contacted Central, and therefore every production build could still fail on a 429.

TASK-33's own document said this:

> A cold cache still resolves from Central — that is what the online build above it
> is for.

That was accurate about what it proved and silent about what it left open.

## Why `-U` cannot simply be dropped

`-U` is load-bearing for the retry, and the reason is measured, not assumed. Run
`45001045124`:

```
attempt 1 failed with a 429
the retry ran 16 seconds later and failed immediately with
  was not found in ... during a previous attempt. This failure was cached in the
  local repository and resolution is not reattempted until the update interval of
  central has elapsed or updates are forced
```

Maven had memoised the **failure**. A retry without `-U` is not a retry. So the
online path keeps it, unchanged.

## The order implemented

| step | command | when |
|---|---|---|
| 1 | `mvn -o -B -f <pom> -DskipTests package` | always, first |
| 2 | `mvn -B -U <resilience flags> -f <pom> ...` | only if step 1 failed |
| 3 | fail, naming the offline miss first | only if step 2 failed |

Step 2 is the same command that has been running, deliberately: this change adds a
fast path, it does not alter what happens on a cold repository.

## Measured, both directions

**Warm repository** — the common case in CI after a cache restore:

```
$ bash scripts/ci/maven-build-offline-first.sh
maven: built offline; the local repository was complete
```

**Empty repository** — the cold case, driven with `MAVEN_REPO_LOCAL=$(mktemp -d)`:

```
maven: the offline build did not complete; falling back to the online path
  offline: [FATAL] Non-resolvable parent POM for dev.opsweave:hello-java:0.0.1:
           ... spring-boot-starter-parent:pom:3.3.5 (absent): Cannot access central
           ... in offline mode and the artifact ... has not been downloaded from it before
maven: built online; run scripts/ci/build-closure.sh to refresh the closure
```

The offline failure is **printed before** the online success. That matters: a build
that succeeds after an offline miss is a build that contacted Central, and a reader
who does not see that cannot tell a warm run from a cold one.

## The counterfactuals

`tests/ci/maven-build-offline-first.test.sh`, **8/8**, with a stub `mvn` deciding
which attempt succeeds:

| case | expectation |
|---|---|
| warm repository | builds offline, exit 0 |
| warm repository | the online path **never runs** |
| cold repository | falls back, exit 0 |
| cold repository | both attempts recorded, in that order |
| both fail | exit 1 |
| both fail | the offline miss is named first |
| online attempt | carries `-U` |
| offline attempt | does **not** carry `-U` |

The first two are the point of the task: before this, the online path ran
unconditionally. The last two are the regression guard — dropping `-U` from the
retry path would re-open the 429 memoisation, and adding it to the offline path
would defeat the purpose.

## Where it runs

All three workflows that build this POM, as the brief requires:

- `data-foundation.yml` (with its own selftest step)
- `plugin-lifecycle.yml`
- `runtime-conformance.yml`

`verify-offline-maven.sh` (TASK-33) is kept. It is no longer the only offline signal
— it asserts the repository is complete **after** a build that already proved it —
but removing it would remove the check that catches a regression where the build
starts calling Central again while still succeeding.

## What this does not claim

- **Not a cold bootstrap.** An empty repository still needs Central. This makes the
  warm case skip the network; it does not make a cold machine work. That is TASK-53.
- **No cost measurement yet.** The brief asks for cold/warm/snapshot durations and a
  cache hit rate compared against the current scheme. Those need CI runs over time
  and are not measured here.
- **`retry_on_registry_fault` is untouched.** The online fallback is a single attempt;
  the retry wrapper still lives in `build-plugins.sh` and this script does not wrap it.
  Whether the offline-first path should also be retried is a question this task does
  not answer — an offline failure is not transient, so it is not retried.
