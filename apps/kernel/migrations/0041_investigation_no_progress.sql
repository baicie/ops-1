-- TASK-65: stop a run that repeats an observation without learning anything.
--
-- The run status and stop reason are closed vocabularies. A no-progress stop is a
-- deliberate terminal outcome, not a budget exhaustion and not a provider failure:
-- the run completed bounded work, but every new read repeated a fact it already had.

ALTER TABLE kernel.investigation_runs
    DROP CONSTRAINT IF EXISTS investigation_runs_status_check,
    ADD CONSTRAINT investigation_runs_status_check CHECK (status IN (
        'RUNNING','SUCCEEDED','PARTIAL','FAILED','CANCELLED',
        'EXPIRED','BUDGET_EXHAUSTED','STOPPED'
    )),
    DROP CONSTRAINT IF EXISTS investigation_runs_stop_reason_check,
    ADD CONSTRAINT investigation_runs_stop_reason_check CHECK (
        stop_reason IS NULL OR stop_reason IN (
            'FINAL_ANSWER','STEP_BUDGET','TOOL_CALL_BUDGET','TOKEN_BUDGET',
            'DEADLINE','CANCELLED','PROVIDER_ERROR','INTERNAL_ERROR','REFUSED',
            'NO_PROGRESS'
        )
    );
