-- TASK-64: minimal entity identity and temporal topology.
--
-- Not a CMDB. The source-native tuple is the identity; same display name in
-- another workspace or from another source is a different entity.

CREATE TABLE IF NOT EXISTS kernel.investigation_entities (
    entity_id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL
        REFERENCES kernel.business_workspaces(workspace_id) ON DELETE CASCADE,
    entity_type text NOT NULL CHECK (entity_type IN (
        'HOST','SERVICE','APPLICATION','INSTANCE'
    )),
    display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 300),
    source_ref text NOT NULL CHECK (length(btrim(source_ref)) BETWEEN 1 AND 200),
    native_id text NOT NULL CHECK (length(btrim(native_id)) BETWEEN 1 AND 300),
    attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT investigation_entity_attributes_object_check CHECK (
        jsonb_typeof(attributes) = 'object'
    ),
    UNIQUE (workspace_id, source_ref, native_id, entity_type)
);
CREATE INDEX IF NOT EXISTS investigation_entities_type_idx
    ON kernel.investigation_entities (workspace_id, entity_type, display_name);

CREATE TABLE IF NOT EXISTS kernel.investigation_entity_relations (
    relation_id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL
        REFERENCES kernel.business_workspaces(workspace_id) ON DELETE CASCADE,
    source_entity_id uuid NOT NULL
        REFERENCES kernel.investigation_entities(entity_id) ON DELETE CASCADE,
    target_entity_id uuid NOT NULL
        REFERENCES kernel.investigation_entities(entity_id) ON DELETE CASCADE,
    relation_kind text NOT NULL CHECK (relation_kind IN (
        'RUNS_ON','CALLS','DEPENDS_ON','BELONGS_TO'
    )),
    assertion_kind text NOT NULL CHECK (assertion_kind IN (
        'OBSERVED','DECLARED','INFERRED'
    )),
    valid_from timestamptz NOT NULL,
    valid_to timestamptz,
    observed_at timestamptz NOT NULL,
    evidence_ref uuid
        REFERENCES kernel.incident_evidence(evidence_id) ON DELETE RESTRICT,
    source_ref text NOT NULL CHECK (length(btrim(source_ref)) BETWEEN 1 AND 200),
    CONSTRAINT investigation_relation_no_self_check CHECK (
        source_entity_id <> target_entity_id
    ),
    CONSTRAINT investigation_relation_time_check CHECK (
        valid_to IS NULL OR valid_to > valid_from
    ),
    CONSTRAINT investigation_relation_observed_evidence_check CHECK (
        assertion_kind <> 'OBSERVED' OR evidence_ref IS NOT NULL
    ),
    UNIQUE (workspace_id, source_entity_id, target_entity_id, relation_kind, valid_from)
);
CREATE INDEX IF NOT EXISTS investigation_relations_source_idx
    ON kernel.investigation_entity_relations (workspace_id, source_entity_id, valid_from DESC);
CREATE INDEX IF NOT EXISTS investigation_relations_target_idx
    ON kernel.investigation_entity_relations (workspace_id, target_entity_id, valid_from DESC);

CREATE FUNCTION kernel.investigation_relation_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM kernel.investigation_entities e
         WHERE e.entity_id = NEW.source_entity_id AND e.workspace_id = NEW.workspace_id
    ) OR NOT EXISTS (
        SELECT 1 FROM kernel.investigation_entities e
         WHERE e.entity_id = NEW.target_entity_id AND e.workspace_id = NEW.workspace_id
    ) THEN
        RAISE EXCEPTION 'relation % crosses a workspace boundary', NEW.relation_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.evidence_ref IS NOT NULL AND NOT EXISTS (
        SELECT 1
          FROM kernel.incident_evidence e
          JOIN kernel.incidents i ON i.incident_id = e.incident_id
         WHERE e.evidence_id = NEW.evidence_ref
           AND i.workspace_id = NEW.workspace_id
    ) THEN
        RAISE EXCEPTION 'relation % cites evidence outside its workspace', NEW.relation_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER investigation_relation_guard
    BEFORE INSERT OR UPDATE ON kernel.investigation_entity_relations
    FOR EACH ROW
    EXECUTE FUNCTION kernel.investigation_relation_guard();
