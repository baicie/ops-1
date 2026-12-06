-- TASK-82: keep the model id the provider actually answered with.
--
-- investigation_model_providers.model_id is the configured alias a request names;
-- a gateway may route that alias to a concrete model. The response model id is a
-- fact about what ran and belongs beside the usage it produced, not only in a log.
-- It is nullable because not every compatible provider reports it.

ALTER TABLE kernel.investigation_runs
    ADD COLUMN IF NOT EXISTS actual_model_id text
        CHECK (actual_model_id IS NULL OR length(btrim(actual_model_id)) BETWEEN 1 AND 200);

COMMENT ON COLUMN kernel.investigation_runs.actual_model_id IS
    'The response.model id the provider reported, when present; never the configured alias.';

-- Rollback:
--   ALTER TABLE kernel.investigation_runs DROP COLUMN actual_model_id;
