-- psql -XqAt -v ON_ERROR_STOP=1 -v ws=... -v start=... -v end=... -f this-file
-- Use a scoped read-only connection. Supply UTC instants. Re-export after
-- settlement, before the 24-hour retention sweep. No raw identities in output.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout='2s';
SET LOCAL lock_timeout='1s';
SET LOCAL TIME ZONE 'UTC';
SET LOCAL search_path=pg_catalog;
WITH bounds AS (
    SELECT :'ws'::uuid AS workspace_id, :'start'::timestamptz AS lo, :'end'::timestamptz AS hi
), ids AS (
    SELECT workspace_id, target_id, row_number() OVER (ORDER BY target_id) AS n
    FROM ops_observe.targets JOIN bounds USING(workspace_id)
), enabled AS (
    SELECT n, generation, valid_from, valid_to
    FROM ops_observe.bindings JOIN ids USING(workspace_id,target_id) JOIN bounds USING(workspace_id)
    WHERE enabled AND valid_from < hi AND (valid_to IS NULL OR valid_to > lo)
), facts AS (
    SELECT n, generation, scheduled_at, claimed_at, deadline_at, observed_at, phase, reason, http_status
    FROM ops_observe.attempts JOIN ids USING(workspace_id,target_id) JOIN bounds USING(workspace_id)
    WHERE scheduled_at >= lo AND scheduled_at < hi
)
SELECT json_build_object(
    'start',lo,'end',hi,'capturedAt',transaction_timestamp(),
    'bindings',coalesce((SELECT json_agg(json_build_array(n,generation,valid_from,valid_to)
                       ORDER BY n,generation) FROM enabled),'[]'),
    'attempts',coalesce((SELECT json_agg(json_build_array(n,generation,scheduled_at,claimed_at,
                       deadline_at,observed_at,phase,reason,http_status) ORDER BY n,scheduled_at) FROM facts),'[]')
) FROM bounds JOIN kernel.business_workspaces USING(workspace_id)
WHERE lo < hi AND hi-lo <= interval '24 hours';
COMMIT;
