-- TASK-63: per-run telemetry query budgets.
--
-- The limits are fixed in the row, not chosen by the model. The backend reserves
-- before an outbound call and records the used counters here, so a multi-round
-- investigation cannot reset its budget by making a new tool call.

ALTER TABLE kernel.investigation_runs
    ADD COLUMN IF NOT EXISTS max_queries integer NOT NULL DEFAULT 4
        CHECK (max_queries BETWEEN 1 AND 50),
    ADD COLUMN IF NOT EXISTS queries_used integer NOT NULL DEFAULT 0
        CHECK (queries_used >= 0),
    ADD COLUMN IF NOT EXISTS max_outbound_calls integer NOT NULL DEFAULT 8
        CHECK (max_outbound_calls BETWEEN 1 AND 100),
    ADD COLUMN IF NOT EXISTS outbound_calls_used integer NOT NULL DEFAULT 0
        CHECK (outbound_calls_used >= 0),
    ADD COLUMN IF NOT EXISTS max_query_series integer NOT NULL DEFAULT 32
        CHECK (max_query_series BETWEEN 1 AND 64),
    ADD COLUMN IF NOT EXISTS query_series_used integer NOT NULL DEFAULT 0
        CHECK (query_series_used >= 0),
    ADD COLUMN IF NOT EXISTS max_query_points integer NOT NULL DEFAULT 2000
        CHECK (max_query_points BETWEEN 1 AND 10000),
    ADD COLUMN IF NOT EXISTS query_points_used integer NOT NULL DEFAULT 0
        CHECK (query_points_used >= 0),
    ADD COLUMN IF NOT EXISTS max_response_bytes integer NOT NULL DEFAULT 262144
        CHECK (max_response_bytes BETWEEN 1024 AND 1048576),
    ADD COLUMN IF NOT EXISTS query_bytes_used integer NOT NULL DEFAULT 0
        CHECK (query_bytes_used >= 0),
    ADD COLUMN IF NOT EXISTS max_evidence_bytes integer NOT NULL DEFAULT 65536
        CHECK (max_evidence_bytes BETWEEN 1024 AND 262144),
    ADD COLUMN IF NOT EXISTS query_evidence_bytes_used integer NOT NULL DEFAULT 0
        CHECK (query_evidence_bytes_used >= 0);

-- TASK-66: a missing provider usage counter is not a measured zero.
ALTER TABLE kernel.investigation_runs
    ADD COLUMN IF NOT EXISTS token_accounting text NOT NULL DEFAULT 'REPORTED'
        CHECK (token_accounting IN ('REPORTED', 'UNKNOWN'));

-- TASK-65: a run that repeats an identical read with no new evidence stops
-- instead of spending the remaining budget on the same question.
ALTER TABLE kernel.investigation_runs
    DROP CONSTRAINT IF EXISTS investigation_runs_status_check,
    ADD CONSTRAINT investigation_runs_status_check CHECK (status IN (
        'RUNNING','SUCCEEDED','PARTIAL','FAILED','CANCELLED','EXPIRED',
        'BUDGET_EXHAUSTED','STOPPED'
    )),
    DROP CONSTRAINT IF EXISTS investigation_runs_stop_reason_check,
    ADD CONSTRAINT investigation_runs_stop_reason_check CHECK (
        stop_reason IS NULL OR stop_reason IN (
            'FINAL_ANSWER','STEP_BUDGET','TOOL_CALL_BUDGET','TOKEN_BUDGET',
            'DEADLINE','CANCELLED','PROVIDER_ERROR','INTERNAL_ERROR','REFUSED',
            'NO_PROGRESS'
        )
    );

ALTER TABLE kernel.investigation_runs
    DROP CONSTRAINT IF EXISTS investigation_query_count_check,
    ADD CONSTRAINT investigation_query_count_check CHECK (
        queries_used <= max_queries
    ),
    DROP CONSTRAINT IF EXISTS investigation_outbound_count_check,
    ADD CONSTRAINT investigation_outbound_count_check CHECK (
        outbound_calls_used <= max_outbound_calls
    ),
    DROP CONSTRAINT IF EXISTS investigation_query_series_check,
    ADD CONSTRAINT investigation_query_series_check CHECK (
        query_series_used <= max_query_series
    ),
    DROP CONSTRAINT IF EXISTS investigation_query_points_check,
    ADD CONSTRAINT investigation_query_points_check CHECK (
        query_points_used <= max_query_points
    ),
    DROP CONSTRAINT IF EXISTS investigation_query_bytes_check,
    ADD CONSTRAINT investigation_query_bytes_check CHECK (
        query_bytes_used <= max_response_bytes
    ),
    DROP CONSTRAINT IF EXISTS investigation_query_evidence_bytes_check,
    ADD CONSTRAINT investigation_query_evidence_bytes_check CHECK (
        query_evidence_bytes_used <= max_evidence_bytes
    );
