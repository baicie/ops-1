-- TASK-76: a successful dynamic query is authorized by a query-specific
-- predicate, not by the argument parser.
--
-- Migration 0023 closed the authorization_predicate vocabulary. The query
-- path passed incident, source-workspace, entity and metric scope checks but
-- still recorded PRE_PREDICATE_ARGUMENT, whose meaning is "no authorization
-- predicate ran". Add the predicate the query actually applied at head 8c0b64cc.

ALTER TABLE kernel.investigation_tool_invocations
    DROP CONSTRAINT IF EXISTS investigation_invocation_predicate_vocabulary_check;
ALTER TABLE kernel.investigation_tool_invocations
    ADD CONSTRAINT investigation_invocation_predicate_vocabulary_check
    CHECK (authorization_predicate IS NULL OR authorization_predicate IN (
        'INCIDENT_READ_PREDICATE',
        'EVIDENCE_CONTENT_FIXITY_CHECK',
        'RUN_INCIDENT_SCOPE_PREDICATE',
        'PRE_PREDICATE_TOOL_ALLOWLIST',
        'PRE_PREDICATE_ARGUMENT',
        'PRE_PREDICATE_SCOPE_IDENTITY',
        'DEPLOYMENT_SOURCE_CONFIGURATION',
        'UNREACHED_TOOL_INTERRUPTED',
        'QUERY_SCOPE_PREDICATE'
    ));

-- Rollback: remove QUERY_SCOPE_PREDICATE from the CHECK only after no rows name
-- it; deleting such rows would erase the audit fact this migration exists to
-- preserve.
