# TASK-66: real model provider hardening

Status: **eight of eight provider risks addressed with counterfactuals.
No real model credential or call was used.**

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

OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task68_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
67 passed; 0 failed

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
Finished

node scripts/check-i18n.mjs
OK — 2081 keys across 2 locales
```

### Risk 3 — per-call output-token ceiling

`Adapter::Http` now carries `investigation_http_max_output_tokens` (default 2048,
bounded 1..16384 via `OPSWEAVE_INVESTIGATION_PROVIDER_MAX_OUTPUT_TOKENS`) and sends
it as `max_tokens` on every request. This is a second bound, not the run-wide token
budget: the run budget is measured after the provider answers.

Counterfactual: a local capturing provider receives `max_tokens: 128` from the test
adapter and the assertion fails if the field is absent or changed.

### Risk 5 — standard `tool_calls` is rejected explicitly

The adapter's protocol remains the JSON Decision Protocol in
`choices[0].message.content`. A response that instead carries
`choices[0].message.tool_calls` is refused with `MODEL_TOOL_CALLS_NOT_SUPPORTED`,
so a future provider switch cannot silently execute a different protocol.

Counterfactual: a real local HTTP provider returns a `tool_calls` message; the
adapter fails with that stable code instead of `MODEL_RESPONSE_INVALID` or an
empty decision.

### Risk 6 — 429 recovery bounded by the remaining deadline

A 429 is retried at most twice, with fixed 250 ms and 500 ms waits. `Retry-After`
is deliberately not read: it would let the provider choose how much of the run's
deadline to spend. If the remaining deadline cannot hold the wait plus a 50 ms
margin, the 429 is returned immediately as `MODEL_REQUEST_FAILED` naming HTTP 429.

Counterfactuals: a local provider answers 429 then a valid decision (two attempts;
success), and a provider answers 429 with a 100 ms remaining deadline (no retry;
failure). Both are real HTTP requests.

### Risk 7 — a late answer after cancellation cannot write hypotheses

The loop already checked cancellation at the start of a turn. A provider turn can
still finish after an operator cancels, so the `FINAL` branch now re-reads the
cancellation flag after the provider answers and before any hypothesis is written.
A late FINAL becomes `CANCELLED` and leaves the already-written hypotheses intact.

Counterfactual: a database-backed cancellation fixture proves the post-provider
check observes the cancellation; the real HTTP S5.8 acceptance covers the
between-step path.

### Risk 8 — provider errors no longer echo transport internals

Transport and stream failures are now stored as fixed sentences instead of
`error.to_string()`, and non-success status is reduced to its numeric code. This
does not make a provider body safe to echo; the adapter never stores that body.

Counterfactual: the 429 failure message contains the status and no URL, credential,
or provider body.

### Risk 4 — per-call cap is bounded by the run's remaining tokens

The provider request's `max_tokens` is now `min(configured output cap, remaining
run token budget)`. A single completion cannot request more output than the run
has left, while the run-wide measurement remains honest if a provider still
reports more usage than requested.

Counterfactual: a local capturing provider receives `max_tokens: 31` when the
configured cap is 128 and 31 tokens remain.

## Still open (not claimed)

| # | risk | state |
|---|---|---|
| — | — | No TASK-66 provider-hardening risk remains open as a code defect. The real-model gate is still `BLOCKED`: no credential was supplied and no real provider answered. |

No real provider was called. `REAL_MODEL_VERIFIED` is not claimed; this is a partial
hardening slice, not a certification of the real-model path.
