SELECT t.cluster_id, k.name AS cluster_name, k.revision, t.target_id,t.name,c.name AS collector,c.collector_id,
       t.binding_generation,t.effective_since,t.enabled,(p.approved AND c.approved) AS approved,
       c.route_epoch,c.route_key,c.verified_until,
       a.generation,a.route_epoch AS epoch,a.observed_at,a.reason,
       CASE WHEN a.seq IS NOT NULL THEN jsonb_build_object(
         'bindingGeneration',a.generation,'collectorName',a.collector_name,
         'observedAt',to_char(a.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'occurredAt',to_char(a.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'durationMs',a.duration_ms,'httpStatus',a.http_status,'reason',a.reason) END AS last_attempt,
       CASE WHEN h.seq IS NOT NULL THEN jsonb_build_object(
         'bindingGeneration',h.generation,'collectorName',h.collector_name,
         'observedAt',to_char(h.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'occurredAt',to_char(h.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'durationMs',h.duration_ms,'httpStatus',h.http_status,'reason',h.reason) END AS last_http
  FROM ops_observe.targets t
  JOIN ops_observe.clusters k USING(workspace_id,cluster_id)
  JOIN ops_observe.profiles p USING(workspace_id,profile_id)
  JOIN ops_observe.collectors c USING(workspace_id,collector_id)
  LEFT JOIN ops_observe.attempts a ON a.workspace_id=t.workspace_id AND a.target_id=t.target_id
    AND a.seq=t.last_attempt_seq AND a.phase='SETTLED'
  LEFT JOIN ops_observe.attempts h ON h.workspace_id=t.workspace_id AND h.target_id=t.target_id
    AND h.seq=t.last_http_seq AND h.phase='SETTLED' AND h.http_status IS NOT NULL
 WHERE t.workspace_id=$1 AND ($2::uuid IS NULL OR t.cluster_id=$2)
 ORDER BY t.cluster_id,t.target_id
