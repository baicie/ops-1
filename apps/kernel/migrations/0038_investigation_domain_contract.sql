-- TASK-62: the three objects the investigation domain was missing.
--
-- These extend the existing Incident / Evidence / InvestigationRun / Hypothesis
-- authority. They do not create a second incident, evidence or verdict model:
-- every reference points at the rows migration 0020 already owns.

-- ---------------------------------------------------------------------------
-- 1. EvidenceGap: what the investigation did NOT get.
--
-- A gap is not Evidence. It is the record of a missing observation, and its
-- status is maintained by the backend. `resolved_by_evidence_ids` may only name
-- evidence from the same incident as the run.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kernel.investigation_evidence_gaps (
    gap_id uuid PRIMARY KEY,
    run_id uuid NOT NULL
        REFERENCES kernel.investigation_runs(run_id) ON DELETE CASCADE,
    hypothesis_id uuid
        REFERENCES kernel.investigation_hypotheses(hypothesis_id) ON DELETE CASCADE,
    required_signal text NOT NULL
        CHECK (length(btrim(required_signal)) BETWEEN 3 AND 200),
    entity_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    time_from timestamptz,
    time_to timestamptz,
    reason_code text NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    priority smallint NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
    status text NOT NULL DEFAULT 'OPEN' CHECK (status IN (
        'OPEN','QUERYING','RESOLVED','UNAVAILABLE','REFUSED','BUDGET_EXHAUSTED'
    )),
    resolved_by_evidence_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT investigation_gap_time_range_check CHECK (
        (time_from IS NULL AND time_to IS NULL)
        OR (time_from IS NOT NULL AND time_to IS NOT NULL AND time_to > time_from)
    ),
    CONSTRAINT investigation_gap_entity_refs_array_check CHECK (jsonb_typeof(entity_refs) = 'array'),
    CONSTRAINT investigation_gap_resolved_array_check CHECK (
        jsonb_typeof(resolved_by_evidence_ids) = 'array'
    ),
    CONSTRAINT investigation_gap_resolution_check CHECK (
        (status = 'RESOLVED') = (jsonb_array_length(resolved_by_evidence_ids) > 0)
    )
);
CREATE INDEX IF NOT EXISTS investigation_gaps_run_idx
    ON kernel.investigation_evidence_gaps (run_id, status, priority, created_at);
CREATE INDEX IF NOT EXISTS investigation_gaps_hypothesis_idx
    ON kernel.investigation_evidence_gaps (hypothesis_id)
    WHERE hypothesis_id IS NOT NULL;

CREATE FUNCTION kernel.investigation_gap_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.hypothesis_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM kernel.investigation_hypotheses h
         WHERE h.hypothesis_id = NEW.hypothesis_id AND h.run_id = NEW.run_id
    ) THEN
        RAISE EXCEPTION 'gap % names hypothesis % from another run',
            NEW.gap_id, NEW.hypothesis_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF EXISTS (
        SELECT 1
          FROM jsonb_array_elements_text(NEW.resolved_by_evidence_ids) AS ref(evidence_id)
         WHERE NOT EXISTS (
             SELECT 1
               FROM kernel.investigation_runs r
               JOIN kernel.incident_evidence e ON e.incident_id = r.incident_id
              WHERE r.run_id = NEW.run_id
                AND e.evidence_id = ref.evidence_id::uuid
         )
    ) THEN
        RAISE EXCEPTION 'gap % resolves with evidence outside its run incident', NEW.gap_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

CREATE TRIGGER investigation_gap_guard
    BEFORE INSERT OR UPDATE ON kernel.investigation_evidence_gaps
    FOR EACH ROW
    EXECUTE FUNCTION kernel.investigation_gap_guard();

-- ---------------------------------------------------------------------------
-- 2. Verification: a real Tool Invocation, a question, and the evidence the
-- invocation actually returned. A model cannot award a result without a row.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kernel.investigation_verifications (
    verification_id uuid PRIMARY KEY,
    run_id uuid NOT NULL
        REFERENCES kernel.investigation_runs(run_id) ON DELETE CASCADE,
    hypothesis_id uuid NOT NULL
        REFERENCES kernel.investigation_hypotheses(hypothesis_id) ON DELETE CASCADE,
    invocation_id uuid NOT NULL
        REFERENCES kernel.investigation_tool_invocations(invocation_id) ON DELETE RESTRICT,
    question text NOT NULL CHECK (length(btrim(question)) BETWEEN 8 AND 1000),
    expected_observation text NOT NULL
        CHECK (length(btrim(expected_observation)) BETWEEN 3 AND 2000),
    actual_evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    result text NOT NULL CHECK (result IN (
        'SUPPORTS','CONTRADICTS','INCONCLUSIVE','UNAVAILABLE'
    )),
    limitations text CHECK (limitations IS NULL OR length(btrim(limitations)) BETWEEN 3 AND 2000),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT investigation_verification_evidence_array_check CHECK (
        jsonb_typeof(actual_evidence_refs) = 'array'
    ),
    CONSTRAINT investigation_verification_evidence_required_check CHECK (
        result NOT IN ('SUPPORTS','CONTRADICTS')
        OR jsonb_array_length(actual_evidence_refs) > 0
    )
);
CREATE INDEX IF NOT EXISTS investigation_verifications_run_idx
    ON kernel.investigation_verifications (run_id, created_at);
CREATE INDEX IF NOT EXISTS investigation_verifications_hypothesis_idx
    ON kernel.investigation_verifications (hypothesis_id, created_at);

CREATE FUNCTION kernel.investigation_verification_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM kernel.investigation_hypotheses h
          JOIN kernel.investigation_tool_invocations i ON i.run_id = h.run_id
         WHERE h.hypothesis_id = NEW.hypothesis_id
           AND i.invocation_id = NEW.invocation_id
           AND h.run_id = NEW.run_id
    ) THEN
        RAISE EXCEPTION 'verification % must associate a hypothesis and tool invocation from the same run',
            NEW.verification_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF EXISTS (
        SELECT 1
          FROM jsonb_array_elements_text(NEW.actual_evidence_refs) AS ref(evidence_id)
         WHERE NOT EXISTS (
             SELECT 1
               FROM kernel.investigation_runs r
               JOIN kernel.incident_evidence e ON e.incident_id = r.incident_id
              WHERE r.run_id = NEW.run_id
                AND e.evidence_id = ref.evidence_id::uuid
         )
    ) THEN
        RAISE EXCEPTION 'verification % cites evidence outside its run incident', NEW.verification_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER investigation_verification_guard
    BEFORE INSERT OR UPDATE ON kernel.investigation_verifications
    FOR EACH ROW
    EXECUTE FUNCTION kernel.investigation_verification_guard();

-- ---------------------------------------------------------------------------
-- 3. ReportSnapshot: the exact report a human reviewed.
--
-- The run remains the authority; the snapshot is an immutable record of the
-- rendered document and its digest. One snapshot per run.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kernel.investigation_report_snapshots (
    snapshot_id uuid PRIMARY KEY,
    run_id uuid NOT NULL UNIQUE
        REFERENCES kernel.investigation_runs(run_id) ON DELETE CASCADE,
    snapshot jsonb NOT NULL,
    content_digest text NOT NULL CHECK (content_digest ~ '^sha256:[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Existing rows keep their meaning; these tables are additive and no existing
-- column is rewritten.
