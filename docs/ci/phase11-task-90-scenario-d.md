# TASK-90 Scenario D — dual-source bounded investigation

Status: **PASS on two real telemetry sources in one bounded investigation.**
The provider is deterministic, not a model: `realModel = NOT_RUN`.

## Evidence

GitHub Actions `task90-scenario-d` run
[`47589569184`](https://github.com/baicie/ops-1/actions/runs/47589569184),
attempt 1, exact head `024720a5…`, succeeded. Artifact
`task90-scenario-d-024720a5…`.

The run started a real Zabbix 7.0 stack and a real Prometheus 2.55.1 plus
controlled exporter, PostgreSQL, one Kernel, one Node runtime, and both shipped
OCI connectors. Both sources were registered in ONE workspace:

| field | value |
|---|---|
| workspace | `1bb8a6f7-80e6-4608-9918-eaf337f21161` |
| Zabbix source | `a083fa4e-5c9c-4d51-8b9b-00b781cdcffe` |
| Prometheus source | `be8c5ddd-adb4-4cab-aed3-f694be429fd9` |
| incident | `576db084-e79f-42fb-8122-434c3428d92b` |
| investigation run | `3005532e-181d-470d-a68e-3a9cce560893` |
| Zabbix query invocation | `8aed66b2-3b0a-4e86-83cf-2ac96878fe44` |
| Prometheus query invocation | `b1f87a75-cd2a-4bc2-97b8-f6cb100bb92c` |
| Zabbix query Evidence | `ad50fef2-3241-4ef7-b1c7-adc0f489066e` |
| Prometheus query Evidence | `e57a5a7b-33b4-4795-9eb5-b41fe6838636` |
| final hypothesis | cites both Evidence rows |
| report snapshot | present |

`tests/ci/task90/assert_scenario_d.mjs` refused the run until it saw two
successful `query_metrics` invocations with two distinct `sourceRef`s, Evidence
for both, and a FINAL hypothesis citing both. Its counterexample test covers a
single source used twice, a missing Evidence row, a one-source final answer and a
synthetic adapter.

## What this proves

The Kernel's bounded investigation path can carry independent provider-neutral
queries to two different connectors in one run, each under its own
source/entity/metric authorization and budget, with both results written as
attested Evidence and cited together in one report.

## Honest limits

- The provider is deterministic, not a model (`REAL_MODEL_READINESS` remains
  `BLOCKED_AUTH`).
- The sources are isolated test stacks, not production Zabbix/Prometheus.
- This proves dual-source capability, not a production correlation between two
  real monitoring systems.
- Local Docker is unavailable; the real-container run is CI-only.
