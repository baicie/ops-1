# TASK-66: real model provider hardening (first slice)

Status: **two provider risks fixed with counterfactuals; six remain. No real model
credential or call was used.**

Base: `phase11/ai-investigation` rebased on merged main `e6c49837`.

## Fixed

### Risk 1 — provider response had no byte bound

`http_decide` called `response.text()`, so a provider could make the Kernel allocate
an unbounded body before the token budget was consulted.

Now: a declared `Content-Length` over `PROVIDER_RESPONSE_MAX_BYTES` (256 KiB) is
refused, and the streaming read refuses the first chunk that would exceed the bound.
The failure is `MODEL_RESPONSE_TOO_LARGE`.

Counterfactual: a real local axum server returns `PROVIDER_RESPONSE_MAX_BYTES + 1`
bytes; `http_decide` returns `MODEL_RESPONSE_TOO_LARGE` without parsing.

### Risk 2 — missing usage was recorded as zero

Both `/usage/prompt_tokens` and `/usage/completion_tokens` used `unwrap_or(0)`.
That made "the provider did not report" indistinguishable from "it cost nothing".

Now: `usage_from_provider` returns `UNKNOWN` unless both counters are present. The run
persists `token_accounting` (`REPORTED | UNKNOWN`) and exposes it on `usage`. The Ops
Web panel renders "unknown / budget" and "usage unknown" instead of zero when the
marker is `UNKNOWN`. The existing `costBasis` vocabulary is unchanged.

Counterfactuals:

- unit: all four combinations of present/missing counters;
- real local HTTP provider returning no `usage`: `token_accounting == UNKNOWN`.

## Verification

```
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::a_missing_usage_counter
1 passed
cargo test ... an_answer_without_usage_is_recorded_as_unknown       1 passed
cargo test ... an_oversized_provider_answer_is_refused_before_parsing 1 passed

OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task62_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
51 passed; 0 failed

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
Finished

node scripts/check-i18n.mjs
OK — 2049 keys across 2 locales
```

The local database was recreated because migration 0039 changed after its first
application; editing an applied migration is not a supported path, so the fixture was
rebuilt rather than patched.

## Still open (not claimed)

| # | risk | state |
|---|---|---|
| 3 | per-call output-token limit absent | not fixed; request still sends no `max_tokens` |
| 4 | one response can exceed the run token budget | documented overshoot remains; bounded by the new byte cap only |
| 5 | standard `tool_calls` neither parsed nor explicitly rejected | not fixed; protocol decision still pending |
| 6 | 429 has no deadline-aware recovery | not fixed |
| 7 | a late response after cancellation can write a hypothesis | not fixed |
| 8 | provider error text may contain secrets/sensitive URLs | not fixed |

No real provider was called. `REAL_MODEL_VERIFIED` is not claimed; this is a partial
hardening slice, not a certification of the real-model path. Web unit tests could not
run locally (no `node_modules`); CI is the authority for that change.
