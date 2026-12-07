# TASK-88: real-model RCA benchmark

Status: **HARNESS IMPLEMENTED. TASK-87 IS EXCLUDED BY THE OWNER (2026-12-07),
SO NO REVIEWED CORPUS OR QUALITY BENCHMARK IS CLAIMED IN THIS ROUND.**
No real benchmark result exists. The twelve TASK-71 cases remain
`reviewerState.status = DRAFT`, so this task cannot measure quality yet; the
runner refuses to start rather than report a number over unreviewed answers.

The runner is `scripts/ci/benchmark-golden.mjs`, its contract is
`contracts/schema/golden-benchmark.v1.schema.json`, and its refusal
counterfactuals are `scripts/ci/benchmark-golden.test.mjs` (12 tests).

## What a benchmark must bind

One manifest names everything a later reader needs to decide whether two scores
are comparable:

| binding | where |
|---|---|
| dataset id, version, corpus path, sha256 corpus digest, exact case ids, reviewer status | `dataset` |
| structured evaluator version and scorer commit | `evaluator` |
| provider id, configured model, adapter, prompt version, query-policy version, harness commit, fixed parameters and budgets | `investigator` |
| repetitions per case and every run's replay path + sha256 | `repetitions`, `runs` |

The manifest never carries expected answers. Ground truth stays in the corpus
`private` section, which the evaluator holds; only `public` fields may be shown
to an investigator.

## Refusal rules

The runner exits 2 instead of producing a partial or unreviewed measurement when:

- `dataset.reviewerStatus` is not `REVIEWED`/`APPROVED`;
- any bound corpus case is not that same status or has no `sha256` review digest;
- the manifest digest differs from the corpus digest recomputed by
  `corpusDigest()`;
- any case has fewer or more runs than `repetitions.perCase`, or a repetition
  number is missing/duplicated;
- a replay file's bytes do not match the manifest digest, or its dataset id,
  digest, case set or reviewer state differs;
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

## Still blocked

`TASK-87` needs an independent, named human reviewer, a per-case decision, a
review time and a `reviewDigest` derived from that review record. A machine
converter or the evaluating model cannot supply it. Until that exists:

- `RCA_QUALITY` remains `NOT ESTABLISHED`;
- this document makes no accuracy, latency or cost claim;
- `qualityClaim` in every report is `NONE`.

Once a reviewed corpus exists, the first run is one real configured model, fixed
prompt/budget/parameters, with every raw run retained and repeated for the
critical cases. The manifest above is the artifact that binds those runs; a
later reader must not compare scores across different manifest bindings without
saying so.
