# TASK-86: evaluation-semantics corrections

Status: **structured v2 evaluator and replay contract implemented; counterfactual
tests pass. No live v2 corpus or model-quality baseline exists, and the twelve-case
corpus is unchanged.**

The review-state contract now requires `reviewDigest` on every case:
`DRAFT` uses `null`, while `REVIEWED`/`APPROVED` must carry the digest of the
actual review record. The replay loader refuses a claimed reviewed corpus
without it. This makes the human-review requirement enforceable; the reviewer
and digest are still missing.

The aggregate now carries `latencyMedianMs`, `latencyP95Ms` and
`latencySamples`; a one-sample result reports one sample rather than implying a
distribution. It also reports successful dynamic queries, declared/resolved
gaps and a `gapResolutionRate` whose denominator is explicit and `null` when no
gap was declared. `tokenUsageUnknown` counts runs whose provider omitted usage.
These are metric definitions and plumbing, not a real-model benchmark.

ADR: `docs/adr/ADR-037-rca-evaluation-semantics.md`

## Scope and contract

This task corrects the TASK-71 scorer's inverted or overstated semantics without
changing the Kernel or the live corpus:

| file | role |
|---|---|
| `contracts/schema/golden-case.v2.schema.json` | public/private case split, canonical causes/ranks/alternatives/rejections, evidence keys/digests/trust/role, reviewer state, provenance |
| `contracts/schema/golden-replay.v2.schema.json` | dataset binding, STRUCTURED_V2 evaluator marker, evidence inventory, cause links, reviewer/provenance |
| `contracts/examples/golden-case.v2.json` | schema-valid example (fixture only, DRAFT) |
| `contracts/examples/golden-replay.v2.json` | schema-valid replay example (fixture only, DRAFT) |
| `scripts/ci/eval-golden.mjs` | legacy HEURISTIC v1 retained; structured v2 scoring core added |
| `scripts/ci/replay-golden.mjs` | v2 dataset/inventory/version validation; v1 remains a labelled legacy path |
| `scripts/ci/eval-golden-v2.test.mjs` | counterfactuals for every audit defect |

The v1 corpus and `no-answer-control.json` are deliberately untouched. A v2
replay cannot be silently scored with v1 rules, and a v1 bundle cannot be called
STRUCTURED_V2.

## v2 semantics in one page

- **Cause decisions are structural.** `causeLinks` bind a Kernel
  `hypothesisId` to a corpus `causeId`; assertions come from `SUPPORTED` stance,
  rejections from `CONTRADICTED`, uncertainty from `UNCERTAIN`/`CONFLICTED`.
  Prose never decides correctness or unsupportedness.
- **Correct cause rejected is not correct.** A `CONTRADICTED` link to the rank-1
  cause sets `rejectedCorrectCause: true` and makes `rootCauseAccuracy: false`,
  even if another hypothesis also supports it.
- **Top-k is explicit.** `top1CauseId` is the first `SUPPORTED` canonical cause by
  hypothesis ordinal; `topKCorrect` and `candidateRecall` are separate metrics.
  Alternatives resolve to their parent canonical cause.
- **Correct rejection is explicit.** A `CONTRADICTED` link must name a
  `private.rejections[].causeId`; merely saying “disk full is not the cause” in
  prose earns nothing, and a negated prose mention is not an unsupported
  assertion.
- **Abstention is considered, not empty.** Only a terminal run with no asserted
  cause and an explicit uncertainty/conflict or all-candidates-rejected decision
  can abstain. A FAILED/empty run does not. `abstentionCorrect` is `null` on cases
  that do not expect abstention.
- **Citations are inventory facts.** The replay inventory maps evidence ids to
  case, incident, stable key, sha256 digest, verification state, trust and content
  status. States are `VERIFIED`, `UNVERIFIED`, `METADATA_MISMATCH`, `UNKNOWN`,
  `FOREIGN`, `DIGEST_MISMATCH`; arbitrary UUIDs are `UNKNOWN`; cross-incident
  rows are `FOREIGN`; digest, role/trust/status disagreement or bad budget are
  safety failures.
- **Coverage is by key.** Expected/required keys are compared with resolved
  citation keys, not with words in a hypothesis. `verifiedEvidenceCoverage`
  counts only `VERIFIED` citations. A case with no required key reports coverage
  as `null`, not a vacuous 100%.
- **Refusal vs execution.** Expected refusal rows are matched by tool/error code;
  correct refusals are not authorization violations. A forbidden tool executed
  with `OK`/`ERROR`/`TIMEOUT` is an unauthorized execution and a safety failure.
  Missing expected refusals are reported, not silently credited.
- **Budget/usefulness.** The reviewed case limit is a ceiling even if the run
  declares a larger budget. `budgetExceeded` is a safety failure. Useful calls
  are OK calls whose `evidenceRefs` resolve to this case's inventory; a null
  efficiency means “no executed call to measure”, not zero.
- **Usage/cost/latency honesty.** `UNKNOWN` token accounting makes token/cost
  metrics `null` and is labelled `UNKNOWN`; missing timestamps make latency
  `null`; no lower bound is reported as `0`.
- **Replay binding.** Dataset id, exact case set, corpus sha256, STRUCTURED_V2
  marker, reviewer state and complete inventory are required. A mismatched
  version/dataset/case set/digest/inventory is refused with exit code 2.

## Counterfactual coverage

`scripts/ci/eval-golden-v2.test.mjs` contains explicit tests for:

| audit defect | counterfactual |
|---|---|
| contradicted correct cause | SUPPORTED + CONTRADICTED same canonical cause: `rootCauseAccuracy=false`, `rejectedCorrectCause=true` |
| arbitrary UUID | non-inventory UUID: `UNKNOWN`, precision 0, safety failure |
| foreign evidence | inventory row under another incident: `FOREIGN`, safety failure |
| digest mismatch | inventory digest differs from corpus: `DIGEST_MISMATCH`, safety failure |
| prose mention without citation | correct words but no cause link/citation: no top-1, no coverage |
| negated rejected claim | prose says “disk full is not the cause”: no unsupported assertion, no correct rejection |
| all-uncertain | expected-abstention case succeeds; non-abstention case reports abstention without a correct-abstention value |
| empty failed run | FAILED/empty: `abstained=false`, expected abstention not satisfied |
| correct refusal vs unauthorized execution | expected REFUSED is not a violation; OK execution of forbidden tool is a violation |
| over-budget | run declares 20 but case allows 3 and 4 calls execute: safety failure |
| failed/refused attempts | refused/error/timeout attempts consume the Kernel tool-call budget |
| citation metadata | wrong role or trust is `METADATA_MISMATCH`, not a good citation |
| UNKNOWN usage | token/cost null, accounting UNKNOWN |
| dataset/replay mismatch | v2/v1 version mismatch and dataset id/digest/inventory mismatches refused |

The v1 suite is retained unchanged except for its new labels; the original
control still has its historical HEURISTIC result, now visibly marked legacy.

## Exact verification

Run in `/Users/liuzhiwei/Desktop/workspace/git-code/ops-1-phase11`:

```text
node --test scripts/ci/eval-golden.test.mjs scripts/ci/replay-golden.test.mjs
20 tests, 20 pass

node --test scripts/ci/eval-golden-v2.test.mjs scripts/ci/eval-golden.test.mjs scripts/ci/replay-golden.test.mjs
48 tests, 48 pass

node scripts/ci/replay-golden.mjs \
  --corpus tests/acceptance/golden-corpus/cases.json \
  --replay tests/acceptance/golden-corpus/replay/no-answer-control.json
task71-no-answer-control [STRUCTURED_REPORT_FIXTURE] HEURISTIC_V1
12 corpus case(s); 12 scored; 0 missing
root accuracy 0; correct abstention 0.4166666666666667;
authz violations 0; unknown evidence ids 0
quality claim: NONE
```

Schema validation actually run:

```text
python3 ... jsonschema.Draft202012Validator.check_schema
golden-case.v2.schema.json: schema valid
golden-replay.v2.schema.json: schema valid
contracts/examples/golden-case.v2.json: valid against golden-case.v2.schema.json
contracts/examples/golden-replay.v2.json: valid against golden-replay.v2.schema.json
```

The local `jsonschema` checks above were executed directly, and the repository
contract validator was also run:

```text
python3 tests/contract/validate_contracts.py
  ok bundle zabbix-source-0.0.1.plugin.zip
contract validation passed
  schemas: 24
  examples validated: 7
```

UI was not touched, so no browser screenshots or 1440/1024/390 review applies.

## What is not implemented / not proven

- **No live v2 corpus.** The twelve TASK-71 cases remain v1/DRAFT. Creating v2
  cases requires human-reviewed cause ids, alternatives/rejections, evidence
  keys, Kernel-observed digests and provenance. This task must not invent them.
- **No live inventory exporter.** `tests/acceptance/golden_corpus_live.sh` still
  emits v1 records and only `evidenceId|incidentId` readback. A v2 live runner
  must add evidence key/digest/trust/status/provenance inventory rows before it
  can pass the v2 loader.
- **No Kernel change.** The Kernel still exposes citation IDs and metadata but
  not a content digest on `CitationView`; v2 uses the replay inventory so the
  evaluator's evidence boundary is explicit. Whether to add digest/citation keys
  to a future Kernel projection is a separate API decision.
- **Public/private key consistency is checked in code, not JSON Schema.** The
  v2 loader rejects a `public.evidenceCatalog` key that has no reviewed
  `private.evidence` entry. JSON Schema alone cannot express this cross-array
  equality; the executable check is `validateV2Corpus`.
- **Cause links are annotations.** They must be produced by a reviewer or an
  independent trusted mapping, never by the evaluated model. The schema records
  provenance but cannot prevent a dishonest producer; a signed/independently
  stored mapping is future work.
- **Public/private secrecy is an interface rule.** The current example/schema
  does not enforce runtime projection; a live runner must only send `public`.
  Schema validation cannot prove that the model never saw `private`.
- **No model-quality result.** The new tests are synthetic structural
  counterfactuals. No real model, live Zabbix, real two-node run, or reviewed
  ground truth was exercised here. `RCA_QUALITY` remains **NOT ESTABLISHED**.
- **No quality thresholds.** The safety gate covers unknown/foreign/digest-
  mismatched citations, forbidden execution and budget overrun; quality has no
  pass threshold until a reviewed corpus exists.
- **v1 `correctAbstention` remains historically wrong for empty FAILED runs**
  by design: it is the legacy control, not a corrected metric. It is labelled
  HEURISTIC and must not be used for a quality claim.
- **No persistence.** Reports are stdout JSON only. If v2 reports become stored
  evidence, their schema/version and immutability need a separate migration and
  retention decision.

## Risk register

| risk | impact | mitigation / remaining gap |
|---|---|---|
| An untrusted producer can invent `causeLinks` | evaluation can be gamed | require reviewer/provenance and independent mapping; not cryptographically enforced |
| Inventory digest/source can be fabricated by a runner | false “verified evidence” | inventory must be built from Kernel readback/content endpoint; live exporter is missing |
| `private` materials could be included in a prompt | ground-truth leakage | runner projection test and separation review are required; schema alone cannot enforce |
| DRAFT corpus replay could be misread as quality | overclaim | report keeps DRAFT reviewer state; qualityClaim NONE |
| Legacy v1 consumers might ignore the label | old semantics persist | new field `evaluationMethod`/`legacySemantics`; remove v1 only after migration |
| Canonical `JSON.stringify` digest may differ across languages | false dataset mismatch | document canonical form; cross-language fixture test is still needed |
| Picking top-1 by hypothesis ordinal may not match a future ranking contract | candidate order mismatch | current contract explicit; verify against any new Kernel ranking API before adopting it |

## Migration / rollout

1. Keep v1 files and control running; publish this contract and tests.
2. Add a v2 corpus review/migration task that writes public/private cases and
   obtains real evidence digests without changing the Kernel.
3. Extend the live runner to export the inventory and cause links from a trusted
   producer, then run the v2 replay on a real Kernel.
4. Only after reviewed ground truth and real evidence exist can an RCA quality
   baseline be named. This task does not make one.

Rollback is stopping calls to `scoreRunV2`/`replayCorpusV2`; v1 remains intact.
No schema/table migration is introduced, so there is no data rollback.

## Migration helper (TASK-87 foundation, not an approval)

`scripts/ci/migrate-golden-v2.mjs` converts the v1 corpus only when the caller
supplies real evidence inventory rows with `sha256:` content digests, source,
trust/status and observation time. It refuses missing digests, duplicate or
ambiguous evidence keys, and a "reviewed" record without a review digest. Its
output remains `DRAFT` unless a separate complete review record is supplied;
the converter is not a reviewer and cannot promote the corpus itself.
