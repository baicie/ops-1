# Phase 11 status at `97546b54`

Base: `origin/main` = `17b2297c0d3a3a89899d2fed84c7514e3f7a8b9a`.
Branch: `phase11/ai-investigation` at
`97546b54214b891c00691c8359bfbad455ca764d`.
PR: #309 (draft, research branch; not in the 0.1.0 release line).

This is a status record, not a certification.

## What is on the branch

| task | commit | evidence |
|---|---|---|
| TASK-61 capability audit | `f064d492` | 14-capability matrix + corrected gap analysis |
| TASK-62 domain contract | `212bc0c7` | migration 0038, gaps/verifications/snapshots, 3 new PostgreSQL counterfactuals |
| TASK-63 query core | `0edf0971` | QuerySpec schema, atomic per-run budget (migration 0039), 5 unit + 1 DB test |
| TASK-64 entity core | `b61c76eb` | migration 0040, source-native identity, bounded subgraph, 1 DB test |
| TASK-66 provider slice | `71c34afc` | 256 KiB body bound, UNKNOWN usage, 3 counterfactuals including a real local HTTP provider |
| TASK-67 tool + transport | `a97e3323`, `a5a70c0b`, `97546b54` | gated `query_metrics`, plugin collect/attestation, shared evidence writer |
| TASK-65 no-progress stop | withdrawn | the first implementation stopped the fixture's intentional budget loops; reverted and recorded as a gap |

Local verification at this head: `cargo clippy -p opsweave-kernel --all-targets --
-D warnings` clean; `investigations::tests::` 52/52 on a fresh PostgreSQL; contract
validation 20 schemas; i18n validator OK.

## CI at this head

> **Heads after this record.** `97546b54` was followed by `4e376adb` (this status
> file), `b21842ce` (TASK-65 no-progress stop, since withdrawn after it broke the
> established budget acceptance cases) and later commits. On the later head
> `a7da414e`, `rust`, `contracts`, `web-unit`, `platform-only`,
> `platform-image-build`, `quality-faults`, `conformance`, `legacy-regression` and the
> g13 suites passed; `full TypeScript lifecycle` and
> `runtime-conformance` failed **only** in `verify-dependency-manifest` with
> `could not resolve the dependency set for plugins/hello-java/pom.xml (or it exceeded
> 600s)`, a Maven network timeout. `golden-path`, `linux-runtime`, `acceptance` and
> `ci-gate` were still running. The exact per-head results are in the PR checks, not
> in this sentence.

`rust`, `contracts`, `web`, `web-unit`, `platform-only`, `platform-image-build`,
`runtime-image-build`, all four `g13` suites, `quality-faults`, `legacy-regression`,
`acceptance`, `linux-runtime`, `g12-acceptance` and `platform-linux-acceptance` succeeded
on the previous and current heads. `runtime-conformance` failed **only** in the
`verify-dependency-manifest` step with `could not resolve the dependency set for
plugins/hello-java/pom.xml (or it exceeded 600s)`; that is a Maven network timeout, not
a code failure, and it is being retried. `golden-path`, `full TypeScript lifecycle` and
`ci-gate` were still running when this record was written.

## Not claimed

- No end-to-end Gateway/plugin query acceptance. The transport code exists; the brief's
  cross-workspace, cross-incident, unauthorized-source/entity, oversized-response,
  timeout, partial, real-0-vs-NO-DATA, attestation-failure, digest-mismatch, retry and
  cancellation cases have **not** been run through a live Kernel+plugin.
- No real model call. `REAL_MODEL_VERIFIED` is not claimed.
- Six of eight provider risks remain open (output-token cap, token-budget overshoot,
  `tool_calls` protocol, 429 recovery, late response after cancel, error redaction).
- No HTTP entity routes or Zabbix host/item synchronization.
- No golden fault dataset, second data source, or Phase 11 closeout.

## Verdict

The branch has real contracts, migrations, a bounded query budget and partial provider
hardening. It is **not** a completed Phase 11 product and does not change the release
status of `main`, which remains **NO_GO** for the Phase 10 staging blocker.
