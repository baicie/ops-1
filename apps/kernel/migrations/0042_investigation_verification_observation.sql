-- TASK-68: keep the observation a verification actually made, not only the evidence
-- identifiers it cites. Existing rows are pre-TASK-68 and keep NULL rather than being
-- backfilled with a sentence nobody recorded.

ALTER TABLE kernel.investigation_verifications
    ADD COLUMN IF NOT EXISTS actual_observation text
        CHECK (
            actual_observation IS NULL
            OR length(btrim(actual_observation)) BETWEEN 3 AND 2000
        );
