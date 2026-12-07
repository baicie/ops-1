-- TASK-76: a dynamic query may only read a metric the deployment already
-- authorized for this source and host.
--
-- The model names a metric and an entity. Neither is authority: the Kernel
-- compares them with this deployment-owned binding before it reserves budget or
-- calls the plugin. A missing binding is a refusal, never a fallback.

ALTER TABLE kernel.telemetry_sources
    ADD COLUMN IF NOT EXISTS automation_metric_hosts jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE kernel.telemetry_sources
    DROP CONSTRAINT IF EXISTS telemetry_sources_metric_hosts_object_check;
ALTER TABLE kernel.telemetry_sources
    ADD CONSTRAINT telemetry_sources_metric_hosts_object_check
    CHECK (jsonb_typeof(automation_metric_hosts) = 'object');

COMMENT ON COLUMN kernel.telemetry_sources.automation_metric_hosts IS
    'Deployment-owned item id -> host id binding for dynamic metric queries. Populated from OPSWEAVE_AUTOMATION_SOURCES, never from an Event or model argument.';

-- Rollback:
--   ALTER TABLE kernel.telemetry_sources DROP COLUMN automation_metric_hosts;
