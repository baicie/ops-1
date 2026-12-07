-- TASK-83: separate Event identity from alert-instance correlation.
--
-- Zabbix gives a PROBLEM and its RECOVERY different eventids, but both belong
-- to the same trigger/problem instance. The Event table already scoped Event
-- identity by workspace+source+nativeId; Incident dedup kept using nativeId,
-- so a RECOVERY could never name the Incident its PROBLEM created.
--
-- correlationKey is the alert-instance identity. It is optional on the wire and
-- defaults to nativeId, preserving every existing producer and row. The unique
-- partial index below covers active Incidents by the correlation key, so two
-- Events for one alert instance share one active Incident without changing the
-- Event's own idempotency identity.
--
-- Rollback:
--   DROP INDEX kernel.incidents_workspace_source_correlation_idx;
--   DROP INDEX kernel.telemetry_events_correlation_idx;
--   ALTER TABLE kernel.telemetry_events DROP COLUMN correlation_key;
--   ALTER TABLE kernel.incidents DROP COLUMN correlation_key;

ALTER TABLE kernel.incidents
    ADD COLUMN IF NOT EXISTS correlation_key text
        CHECK (correlation_key IS NULL OR length(btrim(correlation_key)) BETWEEN 1 AND 200);

-- Existing automation Incidents have one nativeId and no recorded correlation
-- key. nativeId is the exact fallback the new contract defines, so the backfill
-- states a fact rather than inventing one.
UPDATE kernel.incidents
   SET correlation_key = native_id
 WHERE source_id IS NOT NULL
   AND native_id IS NOT NULL
   AND correlation_key IS NULL;

-- 0028 already made this index partial; replace it with the correlation key so
-- PROBLEM and RECOVERY for one trigger cannot create two active Incidents.
DROP INDEX IF EXISTS kernel.incidents_workspace_source_native_idx;
CREATE UNIQUE INDEX IF NOT EXISTS incidents_workspace_source_correlation_idx
    ON kernel.incidents (workspace_id, source_id, correlation_key)
    WHERE source_id IS NOT NULL
      AND correlation_key IS NOT NULL
      AND status IN ('OPEN','INVESTIGATING','CONCLUDED');

ALTER TABLE kernel.telemetry_events
    ADD COLUMN IF NOT EXISTS correlation_key text
        CHECK (correlation_key IS NULL OR length(btrim(correlation_key)) BETWEEN 1 AND 200);

UPDATE kernel.telemetry_events
   SET correlation_key = native_id
 WHERE correlation_key IS NULL;

CREATE INDEX IF NOT EXISTS telemetry_events_correlation_idx
    ON kernel.telemetry_events (workspace_id, source_id, correlation_key, occurred_at DESC);
