# TASK-82: real model provider compatibility and acceptance

Status: **real-model run accepted locally on 2026-12-07 at exact commit
`504cdf2d`; GitHub Actions model run pending.** The
provider was Magpie `new-api` (`deepseek-v4.1-flash`) over HTTPS. It is a real
model, not a deterministic HTTP stub; the evidence and limits below say exactly
what was and was not established.

CI `phase11-real-zabbix` run `47665136157` at `9bcd81ff` passed, but its
artifact is the deterministic-provider path with `realModel=BLOCKED_AUTH`
because the runner has no model credential. It is **not** the TASK-82 CI
acceptance artifact.

## What changed

- The Investigator no longer sends OpenAI `tools`. It sends its own JSON
  Decision Protocol and the tool catalogue as decision metadata. A compatible
  gateway that still returns native `tool_calls` is refused with
  `MODEL_TOOL_CALLS_NOT_SUPPORTED`; it is never coerced into a decision.
- The exact protocol, tool catalogue and zero-authority query menu are embedded
  in the forwarded user message as well as the provider body, because an
  OpenAI-compatible gateway can drop unknown top-level fields.
- The query menu (`queryCatalog`) names only deployment-authorised source,
  entity and metric identities for the run's workspace. It contains no endpoint,
  secret reference or credential; the Kernel re-checks every identity before
  reserving budget or calling the plugin.
- A successful `query_metrics` result is projected into the transcript as a
  `QUERY_RESULT` Evidence row, so the model can cite the observation it caused.
  A real observed `0` stays `0`; `EMPTY`, `NO_DATA`, `PARTIAL`, `UNKNOWN`,
  `UNAVAILABLE` and `TIMEOUT` stay missing observations.
- `maxQueries` is a first-class, validated start budget (1–50). It is written
  with a matching outbound-call ceiling so the two counters cannot disagree,
  and the remaining query budget is projected to the model each turn.
- The provider-reported `response.model` is stored as `actualModelId`, separate
  from the configured alias in `adapterModelId`. It is persisted during progress,
  not only at terminal completion.

## Local acceptance run

Environment: macOS arm64, Docker Desktop, real Zabbix 7.0, real PostgreSQL,
real Node runtime, shipped OCI Zabbix plugin, Chromium. The provider was the
Magpie `new-api` HTTPS endpoint. The API key was read at runtime into an
environment variable; it was not written to the repository, a log, an artifact
or this document.

| field | value |
|---|---|
| provider | `http-openai-compatible-v1` |
| requested alias | `deepseek-v4.1-flash` |
| reported model | `deepseek/deepseek-v4.1-flash` |
| run | `c4b31aad-f740-4b29-9228-10bb6142d5e6` |
| incident | `01704f58-84a8-4f1d-a93d-fd14fa851838` |
| status | `PARTIAL` (the model stated an unresolved gap after four attested queries) |
| prompt tokens | `74398` |
| completion tokens | `9862` |
| usage accounting | `REPORTED` |
| successful query invocations | `4` |
| query Evidence cited by the final answer | `4` / `4` |
| final hypothesis | `405d4a59-7a92-4538-a6ba-c72055a67400` |

Independent assertion:
`tests/ci/task82/assert_real_model_run.mjs` refused the run unless it saw:

- `adapter=HTTP_OPENAI_COMPATIBLE`, not `TEST_FIXTURE`;
- a non-empty `actualModelId` from the provider response;
- non-zero prompt/completion usage marked `REPORTED`;
- at least one successful `query_metrics` with a query fingerprint;
- the Kernel-stored bytes of every query Evidence row: at least one carries a
  numeric observation under the connector's `OK` or the Kernel projection's
  `VERIFIED` outcome;
- `usage.queries <= budget.maxQueries`;
- query Evidence that is `SOURCE_ATTESTED`, `STORED`, and owned by the same
  successful query invocation;
- a final hypothesis that cites a numeric query Evidence row as support; initial
  collection Evidence may be cited alongside it and is never required to have a
  query invocation of its own;
- a report snapshot;
- no hypothesis claiming to be a human verdict.

The same local harness run also executed the real Zabbix path end to end:
automatic trigger ingestion, a fresh PROBLEM Event, an Incident and attested
Evidence, the real model investigation, a human verdict, closure, 1440/390
browser captures, and the cross-workspace refusal browser path. The provider
credential was not found in the Kernel, Node, plugin or upstream logs checked by
the harness. The run that exercised this full chain is the local harness run,
not yet a GitHub Actions artifact.

## Honest limits

- This was a local run. A GitHub Actions run at an exact commit SHA and artifact
  must still be recorded before CI acceptance is claimed.
- The fault is `CONTROLLED_TRAPPER_TELEMETRY`, not a physical CPU measurement.
- One model (`deepseek-v4.1-flash`) was exercised. That is not a multi-provider
  compatibility or production-quality claim.
- No reviewed golden dataset exists yet, so this proves the real-model
  investigation path, not RCA quality. `RCA_QUALITY` remains
  `NOT ESTABLISHED`.
- `REAL_MODEL_READINESS` is verified for this deployment/provider only; it does
  not prove every OpenAI-compatible provider follows the JSON Decision Protocol.

## Verification commands

```bash
cargo test -p opsweave-kernel investigations::tests
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task82_it \
  OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
  cargo test -p opsweave-kernel investigations::tests
cargo clippy -p opsweave-kernel --all-targets --all-features -- -D warnings
node --test tests/ci/task82/assert_real_model_run.test.mjs
node --test scripts/ci/migrate-golden-v2.test.mjs scripts/ci/replay-golden.test.mjs scripts/ci/eval-golden-v2.test.mjs
node tests/ci/check-unwired-tests.mjs --all
node tests/ci/check-spec-coverage.mjs
node tests/ci/check-tracked-png-budget.mjs
bash -n tests/ci/g13a1_gateway_e2e.sh
bash -n tests/ci/task70_real_zabbix.sh
```
