-- TASK-79: source metadata synchronization into the TASK-64 entity graph.
--
-- A metric binding is source-native: two Zabbix sources may both know an item
-- called `system.cpu.util` and they are different rows. Names are labels, never
-- identity. The binding is additive; stopping the sync leaves the last observed
-- metadata readable, and no row is deleted implicitly.

CREATE TABLE IF NOT EXISTS kernel.investigation_entity_metric_bindings (
    binding_id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL
        REFERENCES kernel.business_workspaces(workspace_id) ON DELETE CASCADE,
    entity_id uuid NOT NULL
        REFERENCES kernel.investigation_entities(entity_id) ON DELETE CASCADE,
    source_ref text NOT NULL CHECK (length(btrim(source_ref)) BETWEEN 1 AND 200),
    native_host_id text NOT NULL CHECK (length(btrim(native_host_id)) BETWEEN 1 AND 300),
    metric_native_id text NOT NULL CHECK (length(btrim(metric_native_id)) BETWEEN 1 AND 300),
    metric_key text NOT NULL CHECK (length(btrim(metric_key)) BETWEEN 1 AND 500),
    display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 300),
    unit text CHECK (unit IS NULL OR length(unit) <= 40),
    value_type text NOT NULL CHECK (value_type IN ('FLOAT', 'INTEGER', 'TEXT', 'UNSUPPORTED')),
    queryable boolean NOT NULL,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    observed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, source_ref, entity_id, metric_native_id)
);
CREATE INDEX IF NOT EXISTS investigation_metric_bindings_entity_idx
    ON kernel.investigation_entity_metric_bindings (workspace_id, entity_id, display_name);
CREATE INDEX IF NOT EXISTS investigation_metric_bindings_source_idx
    ON kernel.investigation_entity_metric_bindings (workspace_id, source_ref, native_host_id);

CREATE FUNCTION kernel.investigation_metric_binding_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM kernel.investigation_entities e
         WHERE e.entity_id = NEW.entity_id
           AND e.workspace_id = NEW.workspace_id
           AND e.source_ref = NEW.source_ref
           AND e.native_id = NEW.native_host_id
           AND e.entity_type = 'HOST'
    ) THEN
        RAISE EXCEPTION 'metric binding % does not name a HOST entity in its source',
            NEW.binding_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER investigation_metric_binding_guard
    BEFORE INSERT OR UPDATE ON kernel.investigation_entity_metric_bindings
    FOR EACH ROW
    EXECUTE FUNCTION kernel.investigation_metric_binding_guard();

COMMENT ON TABLE kernel.investigation_entity_metric_bindings IS
    'TASK-79 source-native metric metadata. The name is not an identity; uniqueness includes source and entity.';

-- Rollback:
--   DROP TRIGGER investigation_metric_binding_guard
--     ON kernel.investigation_entity_metric_bindings;
--   DROP FUNCTION kernel.investigation_metric_binding_guard();
--   DROP TABLE kernel.investigation_entity_metric_bindings;
