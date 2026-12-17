-- TASK-80/81: an explicit evidence-gap lifecycle and hypothesis revision history.
--
-- The EvidenceGap table already records what an investigation could not observe, but
-- until this migration a gap could only be produced from a FINAL hypothesis' gap codes.
-- It could not be declared before the final answer, bound to the query meant to fill it,
-- or resolved by an attested observation. This migration adds those links without
-- changing the meaning of 0038's statuses.
--
-- No existing row is rewritten. A hypothesis written before this migration has
-- revision=1 and previous_hypothesis_id=NULL, which is the truthful reading of the old
-- model: it was the run's first and only statement of that hypothesis.

ALTER TABLE kernel.investigation_hypotheses
    ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1
        CHECK (revision BETWEEN 1 AND 64),
    ADD COLUMN IF NOT EXISTS previous_hypothesis_id uuid
        REFERENCES kernel.investigation_hypotheses(hypothesis_id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS revision_note text
        CHECK (
            revision_note IS NULL
            OR length(btrim(revision_note)) BETWEEN 3 AND 2000
        );

-- A revision points at an earlier revision of the SAME run. The check is a trigger
-- rather than a composite FK because the referenced row is itself in this table.
CREATE FUNCTION kernel.investigation_hypothesis_revision_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    predecessor_run uuid;
    predecessor_revision integer;
BEGIN
    IF NEW.previous_hypothesis_id IS NULL THEN
        IF NEW.revision <> 1 THEN
            RAISE EXCEPTION 'hypothesis % is revision % without a predecessor',
                NEW.hypothesis_id, NEW.revision
                USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;
    SELECT run_id, revision
      INTO predecessor_run, predecessor_revision
      FROM kernel.investigation_hypotheses
     WHERE hypothesis_id = NEW.previous_hypothesis_id;
    IF predecessor_run IS NULL
       OR predecessor_run <> NEW.run_id
       OR predecessor_revision + 1 <> NEW.revision THEN
        RAISE EXCEPTION
            'hypothesis % revision % must name an earlier revision of run % as its predecessor',
            NEW.hypothesis_id, NEW.revision, NEW.run_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER investigation_hypothesis_revision_guard
    BEFORE INSERT OR UPDATE OF revision, previous_hypothesis_id
    ON kernel.investigation_hypotheses
    FOR EACH ROW
    EXECUTE FUNCTION kernel.investigation_hypothesis_revision_guard();

-- One successor per predecessor: two rows cannot both claim to be the next revision
-- of the same claim. Revision numbers restart at 1 for each independent hypothesis.
CREATE UNIQUE INDEX IF NOT EXISTS investigation_hypotheses_one_successor
    ON kernel.investigation_hypotheses (previous_hypothesis_id)
    WHERE previous_hypothesis_id IS NOT NULL;

-- A query may name one gap and one hypothesis as a consistency request. They are not
-- authority: the resolver checks they belong to the invocation's run/incident before it
-- can change a gap. A read-only invocation leaves these NULL.
ALTER TABLE kernel.investigation_tool_invocations
    ADD COLUMN IF NOT EXISTS gap_id uuid
        REFERENCES kernel.investigation_evidence_gaps(gap_id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS hypothesis_id uuid
        REFERENCES kernel.investigation_hypotheses(hypothesis_id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS query_id uuid,
    ADD COLUMN IF NOT EXISTS query_fingerprint text
        CHECK (
            query_fingerprint IS NULL
            OR query_fingerprint ~ '^sha256:[0-9a-f]{64}$'
        );

-- A binding is only meaningful on a query_metrics invocation. A normal read cannot
-- claim to have completed a gap by carrying the right columns.
CREATE FUNCTION kernel.investigation_query_binding_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    gap_run uuid;
    gap_hypothesis uuid;
    hypothesis_run uuid;
BEGIN
    IF NEW.gap_id IS NULL
       AND NEW.hypothesis_id IS NULL
       AND NEW.query_id IS NULL
       AND NEW.query_fingerprint IS NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.tool_name <> 'query_metrics' THEN
        RAISE EXCEPTION 'only query_metrics may bind a gap, hypothesis or query: %',
            NEW.invocation_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.query_id IS NULL OR NEW.query_fingerprint IS NULL THEN
        RAISE EXCEPTION 'query_metrics binding % must carry query_id and query_fingerprint',
            NEW.invocation_id
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW.gap_id IS NOT NULL THEN
        SELECT run_id, hypothesis_id
          INTO gap_run, gap_hypothesis
          FROM kernel.investigation_evidence_gaps
         WHERE gap_id = NEW.gap_id;
        IF gap_run IS NULL OR gap_run <> NEW.run_id THEN
            RAISE EXCEPTION 'gap % does not belong to run %',
                NEW.gap_id, NEW.run_id
                USING ERRCODE = 'restrict_violation';
        END IF;
        IF NEW.hypothesis_id IS NOT NULL AND gap_hypothesis IS NOT NULL
           AND gap_hypothesis <> NEW.hypothesis_id THEN
            RAISE EXCEPTION 'gap % names hypothesis %, not %',
                NEW.gap_id, gap_hypothesis, NEW.hypothesis_id
                USING ERRCODE = 'restrict_violation';
        END IF;
    END IF;
    IF NEW.hypothesis_id IS NOT NULL THEN
        SELECT run_id INTO hypothesis_run
          FROM kernel.investigation_hypotheses
         WHERE hypothesis_id = NEW.hypothesis_id;
        IF hypothesis_run IS NULL OR hypothesis_run <> NEW.run_id THEN
            RAISE EXCEPTION 'hypothesis % does not belong to run %',
                NEW.hypothesis_id, NEW.run_id
                USING ERRCODE = 'restrict_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER investigation_query_binding_guard
    BEFORE INSERT OR UPDATE OF tool_name, gap_id, hypothesis_id, query_id, query_fingerprint
    ON kernel.investigation_tool_invocations
    FOR EACH ROW
    EXECUTE FUNCTION kernel.investigation_query_binding_guard();

-- INCONCLUSIVE is the honest partial/no-data state. It is added beside the existing
-- vocabulary; OPEN/QUERYING/RESOLVED/REFUSED/UNAVAILABLE/BUDGET_EXHAUSTED keep their
-- 0038 meaning and the RESOLVED<=>resolved_by_evidence_ids invariant is unchanged.
ALTER TABLE kernel.investigation_evidence_gaps
    DROP CONSTRAINT IF EXISTS investigation_evidence_gaps_status_check,
    ADD CONSTRAINT investigation_evidence_gaps_status_check CHECK (status IN (
        'OPEN','QUERYING','RESOLVED','INCONCLUSIVE','UNAVAILABLE','REFUSED','BUDGET_EXHAUSTED'
    )),
    ADD COLUMN IF NOT EXISTS resolved_by_invocation_id uuid
        REFERENCES kernel.investigation_tool_invocations(invocation_id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS resolution_code text
        CHECK (
            resolution_code IS NULL
            OR resolution_code ~ '^[A-Z][A-Z0-9_]{2,63}$'
        );

COMMENT ON COLUMN kernel.investigation_evidence_gaps.resolved_by_invocation_id IS
    'The query invocation whose attested evidence resolved this gap. NULL until RESOLVED.';
COMMENT ON COLUMN kernel.investigation_evidence_gaps.resolution_code IS
    'Why the backend chose the current state. Not written from a model claim.';

-- Rollback (manual, never automatic):
--   ALTER TABLE kernel.investigation_evidence_gaps
--     DROP COLUMN resolution_code, DROP COLUMN resolved_by_invocation_id,
--     DROP CONSTRAINT investigation_evidence_gaps_status_check;
--     -- restore the 0038 status CHECK
--   DROP TRIGGER investigation_query_binding_guard ON kernel.investigation_tool_invocations;
--   DROP FUNCTION kernel.investigation_query_binding_guard();
--   ALTER TABLE kernel.investigation_tool_invocations
--     DROP COLUMN query_fingerprint, DROP COLUMN query_id,
--     DROP COLUMN hypothesis_id, DROP COLUMN gap_id;
--   DROP TRIGGER investigation_hypothesis_revision_guard ON kernel.investigation_hypotheses;
--   DROP FUNCTION kernel.investigation_hypothesis_revision_guard();
--   DROP INDEX kernel.investigation_hypotheses_one_successor;
--   ALTER TABLE kernel.investigation_hypotheses
--     DROP COLUMN revision_note, DROP COLUMN previous_hypothesis_id, DROP COLUMN revision;
