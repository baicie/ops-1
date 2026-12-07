# TASK-88: real-model RCA benchmark

Status: **HARNESS IMPLEMENTED; NO REAL BENCHMARK RESULT YET.**
There is no human-reviewer gate. The remaining gap is data plumbing: the twelve
TASK-71 cases are still v1, and the live runner does not yet export the v2
per-case evidence inventory and raw runs that the benchmark manifest requires.

The runner is `scripts/ci/benchmark-golden.mjs`, its contract is
`contracts/schema/golden-benchmark.v1.schema.json`, and its refusal
counterfactuals are `scripts/ci/benchmark-golden.test.mjs` (9 tests).

## What a benchmark must bind

One manifest names everything a later reader needs to decide whether two scores
are comparable:

| binding | where |
|---|---|
| dataset id, version, corpus path, sha256 corpus digest, exact case ids | `dataset` |
| structured evaluator version and scorer commit | `evaluator` |
| provider id, configured model, adapter, prompt version, query-policy version, harness commit, fixed parameters and budgets | `investigator` |
| repetitions per case and every run's replay path + sha256 | `repetitions`, `runs` |

The manifest never carries expected answers. Ground truth stays in the corpus
`private` section, which the evaluator holds; only `public` fields may be shown
to an investigator.

## Refusal rules

The runner exits 2 instead of producing a partial measurement when:

- the manifest digest differs from the corpus digest recomputed by
  `corpusDigest()`;
- any case has fewer or more runs than `repetitions.perCase`, or a repetition
  number is missing/duplicated;
- a replay file's bytes do not match the manifest digest, or its dataset id,
  digest or case set differs;
- a run's adapter is not `HTTP_OPENAI_COMPATIBLE`, it is synthetic, or it has no
  provider-reported `actualModelId`;
- a repetition ran with a different query budget, or the set used more than one
  actual model id;
- the same `runId` appears twice;
- the aggregate citation safety gate is non-zero.

Each repetition replay must contain exactly one case, so a single replay cannot
be silently counted as twelve cases.

## Metric denominators

The aggregate carries an explicit denominator for every ratio that can otherwise
look like a vacuous zero:

- `verifiedCitationPrecision` counts only `VERIFIED` citations; unknown,
  foreign, unverified and mismatched citations stay in the denominator;
  `evidenceCitationPrecision` remains as the legacy broader ratio.
- `topKRecall` is separate from `topKCorrect`; `correctAbstention` has
  `abstentionDenominator`; `counterEvidenceHandling` has
  `counterEvidenceDenominator`; `gapResolutionRate` has
  `gapResolutionDenominator`; `unsupportedClaimRate` is `null` when a case
  asserts no causal claim.
- A gap is `RESOLVED` only when the record names both the resolving invocation
  and at least one resolving Evidence id. A status flip is not a resolution.
- Successful dynamic queries are deduplicated by `queryId` (falling back to
  `invocationId`), so retrying one query is not two queries.
- Median and nearest-rank p95 latency report their sample count; one sample is
  reported as one sample.

## Still not executed

The benchmark contract no longer asks for a reviewer. What is still missing is a
v2 corpus with real per-case evidence inventory and retained raw model runs. The
twelve TASK-71 cases are v1 fixtures, and the live replay harness is a
deterministic `TEST_FIXTURE`, not a real-model benchmark. Until that data exists:

- `RCA_QUALITY` remains `NOT ESTABLISHED`;
- this document makes no accuracy, latency or cost claim;
- `qualityClaim` in every report is `NONE`.

Once that v2 inventory exists, the first run is one real configured model, fixed
prompt/budget/parameters, with every raw run retained and repeated for the
critical cases. The manifest above is the artifact that binds those runs; a
later reader must not compare scores across different manifest bindings without
saying so.
