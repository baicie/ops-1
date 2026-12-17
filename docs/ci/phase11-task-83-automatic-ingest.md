# TASK-83 — automatic Zabbix trigger ingestion

Status: **implemented and accepted on a real isolated Zabbix 7.0 stack** for the
PROBLEM → Incident → initial Evidence path. A real RECOVERY acceptance is still
open; this record does not claim one.

## Architecture

The chosen path is the existing source plugin's bounded polling, not a webhook.
A webhook would require Zabbix to hold a Kernel-facing credential and would put
the ingress trust decision in a caller-controlled body. Polling keeps the
existing authorities:

1. the Kernel owns a deployment-configured trigger allow-list
   (`OPSWEAVE_AUTOMATION_SOURCES[plugin][workspace][source].eventTriggerIds`);
2. the Kernel issues a short-lived automation principal with `SOURCE_EVENT`;
3. the plugin performs a bounded `event.get` read after a durable checkpoint;
4. the Kernel drops every event whose trigger id is not allow-listed;
5. the surviving Events go through the ONE Event writer, in the same transaction
   that advances the checkpoint; and
6. the existing durable job worker performs the initial collection/attestation.

The plugin never receives a Kernel admin token, and the Event body never chooses
its workspace or source.

## Contract and migrations

- `contracts/openapi/zabbix-source-v1.yaml` adds
  `POST /sources/{sourceId}/events/poll` (`zabbix-events/v1`):
  `afterEventId` → bounded Events with `sourceEventId`, `triggerId`,
  `correlationKey`, `triggerState`, severity, timestamps and `nextCheckpoint`.
  `EMPTY`, `PARTIAL`, `UNAVAILABLE`, `TIMEOUT` and `UNKNOWN` stay distinct.
- `apps/kernel/migrations/0049_event_poll_checkpoint.sql` adds
  `kernel.event_poll_checkpoints` (one cursor per source) and
  `telemetry_sources.automation_event_trigger_ids` (max 32).
- The checkpoint advances only in the transaction that commits the Events. A
  crash before that commit re-reads the same page; the Event writer's
  idempotency key makes the retry safe.
- `SOURCE_EVENT` joins the closed automation operation set; it is accepted only
  for a signed user or an automation principal bound to the same
  workspace/source.

## Acceptance evidence

GitHub Actions `phase11-real-zabbix` run
[`47564976131`](https://github.com/baicie/ops-1/actions/runs/47564976131),
attempt 1, exact head `7767e05022cd088ed82caaada70e1177ed936853`, succeeded.
Artifact `task70-real-zabbix-7767e05022cd088ed82caaada70e1177ed936853`.

The harness created a genuinely new Zabbix PROBLEM event after the Kernel was
running. It did not call the Kernel Event endpoint:

| field | value |
|---|---|
| fresh Zabbix event id | `7` |
| event writer | `kernel-event-poller` (`manualEventCall: false`) |
| poller-created incident | `7185d97f-ffc5-4afc-966c-fb57ef31468e` |
| attested initial Evidence | `c0ae5a4a-5286-4d10-941c-c2d9c11d505b` |
| repeated poll | `events=1, incidents=1` (deduplicated) |
| dynamic query | `VERIFIED`; query Evidence `50e01b39-a2b5-4c0d-b07e-7240527e7dee` |
| real model | `BLOCKED_AUTH` |

`task83-auto-ingest-summary.json` in the artifact records the ids above. The
existing human-verdict chain on the manual automation Event still passed in the
same run; the new automatic chain is a separate Incident.

## Failure modes covered

- A poll failure (`UNAVAILABLE`, `TIMEOUT`) returns an unchanged checkpoint; the
  loop records the error but never advances past unread events.
- A plugin/principal mismatch returns `403`; the Kernel leaves the checkpoint
  untouched and retries after the plugin/poller operation names agree.
- An Event for a trigger outside the allow-list is dropped without becoming an
  Incident.
- An empty allow-list disables automatic ingestion entirely; it never widens to
  "all triggers".
- A duplicate upstream read is deduplicated by the Event writer; the acceptance
  run asserts the count stays at one Event and one Incident.
- Plugin unit tests cover the cursor validation, the two states, the bounded
  page, severity mapping, and the "a failure never moves the checkpoint" rule.

## Gaps

- **No real RECOVERY acceptance.** The poller requests both event values and the
  plugin classifies a RESOLVED row, but no live Zabbix recovery was injected and
  verified in this task.
- The poller is a five-second loop; there is no push/webhook latency claim.
- A large backlog is read over several bounded polls; the acceptance proves one
  fresh event and a deduplicated repeat, not throughput at the 200-event bound.
- No production Prometheus/Zabbix deployment; this is an isolated CI stack.
