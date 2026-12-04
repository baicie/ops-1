# TASK-70: real Zabbix AI Ops Golden Path — execution plan

Status: **RUN. `REAL_TELEMETRY_VERIFIED` against Zabbix 7.0.32.** The runnable
runner is `tests/ci/task70_real_zabbix.sh`; the workflow is
`.github/workflows/phase11-real-zabbix.yml`; the result is recorded in
`docs/ci/phase11-task-70-real-zabbix-runner.md` and the committed proof bundle
`artifacts/phase11/task70-real-zabbix-linux-8c0b64cc/`.

The fault was a labelled controlled trapper drill, not a physical CPU fault. The
run used real Zabbix Event/history and a deterministic HTTP provider for the
live `query_metrics` selection; no real model was called.

## Prerequisites (all required)

| item | why it is required |
|---|---|
| Linux host with Docker Engine + Compose | Kernel, PostgreSQL, Node and the plugin run as containers |
| Zabbix Server 6.x with a known `hostid` and one numeric item | the source of real telemetry; a fixture is not this |
| Zabbix Source plugin bundle (`build-zabbix-plugin.sh`) | the only collector; no second implementation is allowed |
| a workspace-bound `secretref` for the Zabbix API token | the plugin must resolve credentials itself |
| Chromium | the operator's own view of the timeline |
| optional: a real model credential | without it the run must be labelled `TEST_FIXTURE` |

## Sequence, with the exact observation each step must produce

1. **Fault injection.** Drive a controlled CPU load on the test service. Record the
   real start time and the real cause in a drill record (this is the corpus ground
   truth, not a model's answer).
2. **Zabbix observes.** Confirm the item's `history.get` shows the spike in the same
   window.
3. **Event ingest.** `POST /api/v1/telemetry/events` with the automation principal.
   Observe: incident created, `source=ZABBIX`, the natural key is the Zabbix
   problem id.
4. **Automatic collection.** Observe one job, one collection, one `METRIC_SNAPSHOT`
   evidence row with `SOURCE_ATTESTED` and a Kernel-computed digest.
5. **Start investigation.** Observe a `PostgreSQL` persisted run with
   `adapter=TEST_FIXTURE` (or `HTTP_OPENAI_COMPATIBLE` only if a real credential is
   configured).
6. **Evidence gap.** Observe at least one `evidenceGaps` row whose `requiredSignal`
   is not in the initial collection.
7. **Dynamic query.** Observe a `query_metrics` invocation, a reserved query budget,
   and a new attested evidence row. A `QUERY_TRANSPORT_NOT_WIRED` here means the
   transport is not wired; a `NO_DATA`/`EMPTY` here means the source answered.
8. **Hypothesis + verification.** Observe a hypothesis citing only real evidence ids,
   and a verification whose `invocationId` is the query that produced them.
9. **Report.** Observe `reportSnapshot.contentDigest` over the returned bytes.
10. **Human review + verdict.** Review the investigation, then sign the incident
    verdict through the existing flow. The investigation's review must not create a
    verdict.

## Acceptance labels — choose one, never blend

- `FIXTURE_ONLY`: steps 3–9 ran against a fixture upstream. This is what the current
  branch can prove.
- `REAL_TELEMETRY_VERIFIED`: steps 1–3 and 7–8 ran against a real Zabbix server, with
  a deterministic provider. The dynamic query must return the controlled sample in
  its evidence body; an empty `OK` does not qualify.
- `REAL_MODEL_VERIFIED`: step 9's hypotheses were produced by a real model, on real
  telemetry.
- `END_TO_END_REAL_VERIFIED`: all of the above plus steps 10 in a real browser.

## What must be captured

- fault-injection drill record (time, cause, injection method);
- Zabbix `history.get` response for the window;
- incident id, event id and source id;
- every tool invocation with its authorization predicate;
- the query budget before/after;
- evidence digest and attestation envelope;
- the report snapshot digest;
- the human verdict and review ids;
- a Chromium screenshot of the timeline at 1440 and 390.

## Current gap

The transport and the evidence write now have a live Kernel + plugin run at exact
SHA `8c0b64cc` (run `47434249249`, attempt 1). The run proves a real Zabbix
Event/history, a live `query_metrics` call, real samples and a verified evidence
body. It does **not** yet record an explicit `EvidenceGap` row before the query:
both investigation records contain zero gaps. It also remains
`REAL_MODEL_READINESS = BLOCKED_AUTH`. Those two facts keep the golden path from
being a complete `END_TO_END_REAL_VERIFIED` claim, even though the telemetry and
dynamic-query label is supported.
