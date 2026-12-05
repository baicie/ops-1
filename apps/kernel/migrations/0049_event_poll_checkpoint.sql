-- TASK-83: a durable, bounded checkpoint for automatic Zabbix Event polling.
--
-- The poller reads events after the last committed upstream id. The checkpoint
-- must advance only after the Kernel has committed every Event in the batch;
-- otherwise a crash between the read and the commit would silently skip an
-- alert forever. This table is the Kernel-owned cursor.
--
-- Rollback:
--   DROP TABLE kernel.event_poll_checkpoints;

CREATE TABLE IF NOT EXISTS kernel.event_poll_checkpoints (
    source_id uuid PRIMARY KEY
        REFERENCES kernel.telemetry_sources(source_id) ON DELETE RESTRICT,
    checkpoint text NOT NULL
        CHECK (checkpoint ~ '^[0-9]{1,32}$'),
    last_observed_at timestamptz NOT NULL,
    last_outcome text NOT NULL
        CHECK (last_outcome IN ('OK','EMPTY','PARTIAL','NO_DATA','UNKNOWN','UNAVAILABLE','TIMEOUT')),
    last_error_code text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE kernel.telemetry_sources
    ADD COLUMN IF NOT EXISTS automation_event_trigger_ids text[] NOT NULL DEFAULT '{}'::text[];

ALTER TABLE kernel.telemetry_sources
    DROP CONSTRAINT IF EXISTS telemetry_sources_event_triggers_check;
ALTER TABLE kernel.telemetry_sources
    ADD CONSTRAINT telemetry_sources_event_triggers_check
    CHECK (cardinality(automation_event_trigger_ids) <= 32);

COMMENT ON COLUMN kernel.telemetry_sources.automation_event_trigger_ids IS
    'TASK-83 deployment-owned Zabbix trigger ids allowed to produce automatic Events. Empty means automatic ingestion is disabled for the source; it never widens to all triggers.';

COMMENT ON TABLE kernel.event_poll_checkpoints IS
    'TASK-83 durable upstream Event cursor. It advances only in the transaction that commits the batch; a crash before commit leaves it behind and the next poll re-reads the same bounded page.';
