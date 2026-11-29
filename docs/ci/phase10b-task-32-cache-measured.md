# TASK-32: the Maven cache, measured

Baseline `main` = `6f1b5d56`, 2026-11-29. Every number below is read from a named
run's job log; none is estimated.

## What was owed

`docs/ci/phase10a-dependency-reliability.md` recorded the cache as **"configured, not
proven"** and named the measurement:

> read the restore output, record hit/miss and the Maven step duration, over enough
> post-cache runs to compare.

This document is that measurement. It also corrects one thing that document assumed.

## The comparison

The cache was added to `data-foundation.yml`'s `legacy-regression` job in `4375c988`
(PR #247, 2026-11-28). The honest pre-cache sample is therefore the last run on a
commit that is an **ancestor** of `4375c988` — a run on a PR head would already carry
the change, and one such run did. Verified by
`git merge-base --is-ancestor <sha> 4375c988`.

| | pre-cache | post-cache | post-cache |
|---|---|---|---|
| run | `45909032659` | `46226426349` | `46228254917` |
| commit | `d355b4f7` | `4236ceca` | `3a3e9465` |
| date | 2026-11-26T23:09 | 2026-11-29T04:51 | 2026-11-29T05:16 |
| Maven `Total time` | **14.621 s** | **2.285 s** | **2.188 s** |
| `Downloading from central` lines | **400** | **0** | **0** |
| `Cache restored from key: setup-java-…-maven-…` | absent | present | present |

The two post-cache samples agree to 0.1 s, so this is not a single lucky run.

## What the numbers mean, and what they do not

**They do mean** the cache works, in the only sense that matters here: the dependency
resolution that used to reach Maven Central 400 times per job now reaches it zero
times. The mechanism the cache exists to remove — a job that fails because Central
answered 429 — is no longer on this job's critical path for a warm key.

**They do not mean** the 429 failures are fixed. A cold key (a POM change, a cache
eviction, a first run on a new dependency) still resolves from Central, and the
`phase10a-dependency-reliability.md` record of four 429s across six runs stands for
that case.

**They do not mean** the acceptance job got 12 s faster. Maven is 14.6 s of a job that
runs for minutes; the saving is real and small. The value is in removing a network
dependency that could cost a full re-run, not in wall-clock.

## The number nobody had

`phase10a-dependency-reliability.md` recorded the lifecycle job as 51 minutes and
explicitly declined to estimate "Maven's share" of it. The share is now known for
this job: **14.6 s of dependency resolution out of a job whose steps span several
minutes.** That is not where the 51 minutes go, and the document's refusal to guess
was right.

## One cache across three workflows — measured

`plugin-lifecycle.yml` (`46116565916`) and `runtime-conformance.yml` (`46116565921`)
both restore `setup-java-Linux-x64-maven-3d305e3e…` — the identical key
`data-foundation` uses. Three workflows, one dependency cache. That is what
consolidating the dependency set was supposed to produce, and it is recorded here as a
measurement rather than as the intention.

## What is still open

- **The cold-key path is unmeasured** after the change. No post-#247 run in the sample
  had a cache miss, so the cost of a miss is still the pre-cache number by inference,
  not by observation.
- **TASK-33/34** (the offline dependency proof) were gated on this measurement. The
  warm path is now shown to work; an offline build still needs its own proof, and the
  brief is explicit that a network-warmed test is not that proof.
