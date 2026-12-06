-- TASK-67: `query_metrics` is a real tool, so the invocation ledger must be
-- allowed to record it.
--
-- The five read tools were the complete closed vocabulary in 0020. TASK-67
-- added a sixth tool whose effect is an outbound query, but the database still
-- refused to store its invocation. The first live query reached the plugin and
-- then failed while recording the result; that is a schema drift, not a query
-- failure. Widening the closed set keeps the "an invocation names a tool the
-- kernel knows" guarantee while making the known set match the executable one.

ALTER TABLE kernel.investigation_tool_invocations
    DROP CONSTRAINT IF EXISTS investigation_tool_invocations_tool_name_check,
    ADD CONSTRAINT investigation_tool_invocations_tool_name_check CHECK (tool_name IN (
        'get_incident','list_evidence','read_evidence',
        'get_incident_timeline','get_related_context','query_metrics'
    ));
