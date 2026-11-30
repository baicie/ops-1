# TASK-43B: an offline failure is classified before it is retried

Baseline `main` = `d0516e3f`, 2026-11-30.

## The defect, reproduced

`scripts/ci/maven-build-offline-first.sh` fell back to the online path on **any**
offline failure. Measured with a deliberate compile error (`class Broken { this is not
java }` appended to `HelloController.java`):

```
$ bash scripts/ci/maven-build-offline-first.sh
[ERROR] ... MojoFailureException ...
exit=0
```

**A compile error was reported as a successful build.** The online fallback re-ran the
same failing build and the script took its exit code from a path that did not
distinguish the two.

On a real network it is worse: the fallback re-downloads and re-compiles before failing
the same way, so every product defect costs a full online build.

## The classification

Small on purpose. It recognises the one family the fallback can actually fix —
dependency resolution — and treats everything else as a failure to report.

| class | triggers on | action |
|---|---|---|
| `DEPENDENCY_MISSING` | `Cannot access` / `Could not resolve` / `was not found in` / `non-resolvable` / `Could not find artifact` | fall back to the online path |
| `PRODUCT_BUILD_FAILURE` | `COMPILATION ERROR` / `Compilation failure` / `MojoFailureException` / `MojoExecutionException` | **fail**, print the Maven evidence |
| `TOOLCHAIN_FAILURE` | `command not found` / `JAVA_HOME` / mvn missing | **fail**, no retry |
| `UNKNOWN` | anything else | **fail**, no retry |

**UNKNOWN is not a cache miss.** The brief is explicit: an unclassifiable failure must
be reported, not retried, because a retry turns one failure into two and hides the
first.

The script does not attempt to cover every Maven message. A classifier that guessed at
text it had not seen would be the same defect one layer up.

## Measured, both directions

| case | before | after |
|---|---|---|
| deliberate compile error | exit 0, online build re-run | **exit 1**, `product defect, not a cache miss` |
| empty local repository | exit 0 (fell back) | exit 0, **`could not resolve the dependency set`** then online |
| warm repository | exit 0 | exit 0, **offline, online never runs** |

## Counterfactuals: 16 assertions

`tests/ci/maven-classification.test.sh`, driven by a stub `mvn`:

| case | expectation |
|---|---|
| warm cache | builds offline; **online path never runs** |
| dependency missing | falls back; the class is named; online ran exactly once |
| **compile error** | fails; named a product defect; **online did NOT run** |
| `MojoFailureException` | fails; no fallback |
| toolchain failure | fails; no fallback |
| unknown failure | fails; says it will not retry |
| both attempts fail | non-zero; the offline reason printed first |
| online attempt | still carries `-U` |

## Six defects in my own test harness

Every one was found by running it, not by reading it. They are recorded because the
pattern is the phase's recurring one — an assertion that does not exercise what it
claims.

| # | defect | how it showed |
|---|---|---|
| 1 | stub pattern `"-o "*` matched a literal prefix | every case classified UNKNOWN |
| 2 | `OFFLINE_MSG=… bash script` does not export to the script's children | the stub always saw an empty message |
| 3 | `online_ran` counted the offline line too | "did not fall back" assertions saw 1 everywhere |
| 4 | `local rc=$?` inside `$(run)` returned empty | every exit code was blank |
| 5 | `set -u` + an unset `ONLINE_RC` aborted `run` before it printed | blank again |
| 6 | the `-U` case's stub exited without printing a reason | it was UNKNOWN, and UNKNOWN correctly does not fall back |

The last one is the instructive one: the test failed for the **right** reason — a stub
that fails silently is unclassifiable — and the fix was to make the stub behave like
Maven rather than to loosen the assertion.

## What this does not do

- **No exhaustive Maven message table.** Four classes, and an explicit UNKNOWN.
- **No retry-count change.** `retry_on_registry_fault` is untouched.
- **No change to the snapshot or cache work** (TASK-52/53/54). This is the
  classification of an offline failure, nothing more.
