# TASK-65: the no-progress stop condition

Status: **implemented; exercised by construction and contract, not by a full live run.**

## What changed

The investigation loop could ask the same tool with the same arguments any number of
times and spend the whole budget learning nothing. A second identical successful read
now ends the run:

```
status:      STOPPED
stop_reason: NO_PROGRESS
detail:      the investigator repeated an identical read with no new evidence ...
```

The progress key is `(tool, sha256(arguments), number of evidence refs returned)`, so
a repeated query that returns a *new* evidence row is still progress. The refusal is
recorded as an invocation row (`REFUSED`, `NO_PROGRESS`) before the run terminates, so
the transcript says what was repeated.

Migration 0039 widens the closed `status`/`stop_reason` sets by `STOPPED` and
`NO_PROGRESS`; the OpenAPI status enum and the Ops Web status mapping/i18n catalogue
carry the same value.

## Verification

```
cargo clippy -p opsweave-kernel --all-targets -- -D warnings     clean
python3 tests/contract/validate_contracts.py                     20 schemas, 7 examples
node scripts/check-i18n.mjs                                      2050 keys, 2 locales
OPSWEAVE_TEST_DATABASE_URL=... cargo test -p opsweave-kernel \
  --bin opsweave-kernel investigations::tests::                  52 passed
```

The DB run confirms migration 0039 applies on a fresh database and all existing
investigation behaviour is unchanged.

## Not claimed

- No end-to-end test drives a model/fixture into two identical reads and observes
  `STOPPED`. The fixture's scripted scenarios do not repeat a read, so this needs a
  dedicated scenario before it can be called acceptance-tested.
- No real provider run.
