SELECT a.generation,a.route_epoch,a.route_key,a.claimed_at,a.deadline_at,a.seq,
   (t.enabled AND t.binding_generation=a.generation AND t.profile_id=$4
    AND p.collector_id=$5 AND p.approved AND p.destination_digest=$6) AS binding_current,
   coalesce(c.approved AND c.node_id=$7 AND c.route_epoch=a.route_epoch AND c.route_key=a.route_key
    AND c.verified_until>clock_timestamp(),false) AS route_current
FROM ops_observe.collectors c
JOIN ops_observe.profiles p USING(workspace_id,collector_id)
JOIN ops_observe.targets t USING(workspace_id,profile_id)
JOIN ops_observe.attempts a USING(workspace_id,target_id)
WHERE t.workspace_id=$1 AND t.target_id=$2 AND a.attempt_id=$3 AND a.phase='IN_FLIGHT'
FOR UPDATE OF c,t,a FOR SHARE OF p
