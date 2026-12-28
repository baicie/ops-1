-- Only one claimant may advance a target. Late ticks collapse elapsed slots;
-- the next deadline always derives from the scheduled slot, not the reply.
WITH due AS MATERIALIZED (
  SELECT t.*,c.collector_id,c.route_epoch,c.route_key,c.name AS collector_name,clock_timestamp() AS claimed
  FROM ops_observe.targets t
  JOIN ops_observe.profiles p USING(workspace_id,profile_id)
  JOIN ops_observe.collectors c USING(workspace_id,collector_id)
  JOIN ops_observe.runtime r ON r.run_id=$2 AND NOT r.paused AND r.capacity_until>clock_timestamp()
  WHERE t.workspace_id=$1 AND t.enabled AND t.next_due_at<=clock_timestamp()
    AND p.approved AND c.approved AND c.verified_until>clock_timestamp()
    AND NOT EXISTS (SELECT FROM ops_observe.attempts a
       WHERE a.workspace_id=t.workspace_id AND a.target_id=t.target_id AND a.phase='IN_FLIGHT')
  ORDER BY t.next_due_at,t.target_id LIMIT 1 FOR UPDATE OF t SKIP LOCKED
), slots AS (
  SELECT *,floor(extract(epoch FROM claimed-next_due_at)/30)::bigint AS skipped FROM due
), schedule AS (
  SELECT *,next_due_at+skipped*interval '30 seconds' AS slot FROM slots
), advanced AS (
  UPDATE ops_observe.targets t
  SET next_due_at=s.slot+interval '30 seconds',
      next_seq=t.next_seq+CASE WHEN s.claimed<=s.slot+interval '24 seconds' THEN 1 ELSE 0 END,
      missed=t.missed+s.skipped+CASE WHEN s.claimed>s.slot+interval '24 seconds' THEN 1 ELSE 0 END
  FROM schedule s WHERE s.workspace_id=t.workspace_id AND s.target_id=t.target_id
  RETURNING s.*
), inserted AS (
  INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,route_epoch,route_key,
    collector_name,scheduled_at,claimed_at,deadline_at,phase)
  SELECT workspace_id,target_id,next_seq,$3,binding_generation,route_epoch,route_key,
         collector_name,slot,claimed,claimed+interval '6 seconds','IN_FLIGHT'
    FROM advanced WHERE claimed<=slot+interval '24 seconds'
  RETURNING attempt_id,target_id,generation,claimed_at,deadline_at
)
SELECT i.*,a.cluster_id,a.collector_id,a.profile_id FROM inserted i JOIN advanced a USING(target_id)
