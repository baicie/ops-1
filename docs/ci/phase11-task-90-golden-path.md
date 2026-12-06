# TASK-90 — complete golden path

Status: **Scenario A PASS on a real isolated Zabbix 7.0 stack. Scenario D PASS
on two real telemetry sources.** Scenario B (real model + real telemetry) has a
committed exact-SHA CI artifact at `b89369dd`, but its verdict is
`TASK82_REAL_MODEL_PARTIAL`: the model answered, ran four attested queries and
cited all four query Evidence rows, then left an unresolved gap. Scenario C
(real automatic alert + real model) is not separately asserted as PASS. No
reviewed golden dataset exists, so `RCA_QUALITY` remains `NOT ESTABLISHED`.

## Scenario A — real telemetry + deterministic provider

GitHub Actions `phase11-real-zabbix` run
[`47570352140`](https://github.com/baicie/ops-1/actions/runs/47570352140),
attempt 1, exact head `716b0b2c…`, succeeded. Artifact
`task70-real-zabbix-716b0b2c…`.

The provider is `tests/ci/task90/scenario_a_provider.mjs`. It is explicitly a
deterministic HTTP provider, not a model: it reads only the Kernel's bounded
transcript and the ids the Kernel already committed, and returns the closed JSON
decision protocol. The Kernel owns identity, authorization, budget, query
transport, attestation and Evidence.

The independent assertion
`tests/ci/task90/assert_scenario_a.mjs` verified the recorded run
`b7ba527e-5502-443f-b118-ad2f0af0540e`:

| link | value |
|---|---|
| first hypothesis | `d87d6c9e-55d8-4697-8545-23f6ef186f5c` (revision 1) |
| EvidenceGap | `9f87d23f-86ae-4ce6-afa1-2e47debaaf0d` |
| gap resolution | `RESOLVED` / `GAP_EVIDENCE_ATTESTED` |
| bound query invocation | `2a4e3651-2b59-47df-b617-ae766c763cc4` |
| query fingerprint | `sha256:d44adb671c…` |
| attested Evidence | `ad2a3a60-131f-4c12-91c2-6dec62dd2666` |
| revised hypothesis | `33aaf217-7a1a-490f-acc7-b1385d22841f` (revision 2, predecessor named) |
| verification records | 4 |
| report snapshot | present |

The assertion refuses a `TEST_FIXTURE` adapter, a missing revision chain, an
unbound query, an unresolved gap, a missing citation, or a hypothesis that claims
to be a human verdict. The run's human verdict is written by the operator, not by
the provider.

## Browser review of the real lifecycle

The same real stack is rendered by Chromium before teardown. Run
[`47595157578`](https://github.com/baicie/ops-1/actions/runs/47595157578),
attempt 1, head `7522fc75…`, captured the 1440 and 390 browser screenshots (in
the run artifact `task70-real-zabbix-…`, not tracked in git) from the Scenario A
run `561be31f-3d12-4080-88fd-faa70587d7ee`. The spec selects that run explicitly,
requires a `RESOLVED` gap with resolved-evidence text, a gap/query/revision trace
row, and no horizontal overflow. It is not a hand-seeded fixture: the page reads
the run the Kernel recorded.

## What is still missing

- **Scenario B:** a real-model CI artifact exists
  (`phase11-real-zabbix` run `47682053774`, exact head `b89369dd`, artifact
  `task70-real-zabbix-b89369dd095901d800fcc1d638c346ce0d50599d`), but its
  verdict is `TASK82_REAL_MODEL_PARTIAL`. The model used four attested queries,
  cited 4/4 query Evidence rows, and then reported an unresolved gap. That is a
  legitimate real-model result, not a complete diagnosis, so Scenario B is not
  a full PASS.
- **Scenario C:** automatic Zabbix trigger ingestion, RECOVERY and the real-model
  path are each verified, but no committed artifact asserts the combined
  automatic-trigger-to-real-model-RCA chain as one Scenario C run. Do not claim
  Scenario C until that artifact exists.
- **Scenario D:** PASS in the separate dual-source run
  (`docs/ci/phase11-task-90-scenario-d.md`; latest CI run `47597865500` at
  `8ecc8702`). It is deterministic-provider evidence, not a model run.
- Automatic ingestion (TASK-83) is verified separately; the Acceptance run also
  proves a fresh Zabbix PROBLEM event becomes an Incident and initial Evidence
  through the Kernel poller, and a real RECOVERY event attaches to the same
  Incident.
