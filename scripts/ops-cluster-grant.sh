#!/usr/bin/env bash
# OPS-CLUSTER-P1 only. Operate from the controlled maintenance environment.
# PGHOST, PGDATABASE and PGUSER must be explicit. Supply credentials through
# the approved libpq mechanism, never as arguments. No account impersonation.
set -euo pipefail

usage() {
  cat <<'USAGE'
ops-cluster-grant.sh grant-read|grant-manage|revoke
  --workspace UUID --user UUID --approval CHANGE-123 --operation UUID
  [--allow-new-grant] [--grant-operation UUID] [--apply CONFIRMATION]

Preview first. Inspect installation, maintenance actor, all member workspaces,
and whether opening Ops also exposes Fleet. These verbs apply in every member
workspace, including future memberships. Use --allow-new-grant only after
explicit approval for application access. grant-manage includes read and is
only for an admin. Repeat the identical command with --apply and the preview
confirmation to commit. Use a new operation UUID for each change. To revoke,
specify --grant-operation referring to the earlier grant operation.
USAGE
}
invalid() { usage >&2; exit 2; }
[ "$#" -gt 0 ] || invalid
action=$1
shift
case "$action" in
  grant-read|grant-manage|revoke) ;;
  --help|-h) usage; exit 0 ;;
  *) invalid ;;
esac
workspace='' subject='' approval='' operation='' prior='' confirmation='' open=false
while [ "$#" -gt 0 ]; do
  [ "$1" = --allow-new-grant ] || { [ "$#" -ge 2 ] && [ -n "$2" ]; } || invalid
  case "$1" in
    --workspace) [ -z "$workspace" ] || invalid; workspace=$2 ;;
    --user) [ -z "$subject" ] || invalid; subject=$2 ;;
    --approval) [ -z "$approval" ] || invalid; approval=$2 ;;
    --operation) [ -z "$operation" ] || invalid; operation=$2 ;;
    --grant-operation) [ -z "$prior" ] || invalid; prior=$2 ;;
    --apply) [ -z "$confirmation" ] || invalid; confirmation=$2 ;;
    --allow-new-grant) [ "$open" = false ] || invalid; open=true; shift; continue ;;
    *) invalid ;;
  esac
  shift 2
done
uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
for id in "$workspace" "$subject" "$operation"; do [[ "$id" =~ $uuid ]] || invalid; done
[[ "$approval" =~ ^[A-Z][A-Z0-9]{0,14}-[1-9][0-9]{0,14}$ ]] || invalid
if [ "$action" = revoke ]; then
  [[ "$prior" =~ $uuid && "$prior" != "$operation" && "$open" = false ]] || invalid
else
  [ -z "$prior" ] || invalid
fi
[[ -z "$confirmation" || "$confirmation" =~ ^[0-9a-f]{64}$ ]] || invalid

: "${PGHOST:?set PGHOST}" "${PGUSER:?set PGUSER}" "${PGDATABASE:?set PGDATABASE}"
export PGCONNECT_TIMEOUT=5
psql -XqAtw -v ON_ERROR_STOP=1 -v VERBOSITY=terse \
  -v action="$action" -v wid="$workspace" -v uid="$subject" -v ticket="$approval" \
  -v op="$operation" -v prior="$prior" -v confirm="$confirmation" -v allow_new="$open" <<'SQL'
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
-- psql quotes all values as SQL literals here, outside the DO block.
SELECT set_config('pilot.grant_args', jsonb_build_object(
  'action', :'action', 'workspace', :'wid', 'user', :'uid', 'approval', :'ticket',
  'op', :'op', 'prior', :'prior', 'confirmation', :'confirm', 'allowNew', :'allow_new'::boolean
)::text, true) AS args \gset
DO $grant$
DECLARE
  args jsonb := current_setting('pilot.grant_args')::jsonb;
  app constant text := 'opsweave.ops';
  verb text := args->>'action';
  uid uuid := (args->>'user')::uuid;
  wid uuid := (args->>'workspace')::uuid;
  op uuid := (args->>'op')::uuid;
  previous uuid := NULLIF(args->>'prior','')::uuid;
  actor text;
  installation text;
  app_enabled boolean;
  account kernel.users%ROWTYPE;
  memberships uuid[];
  existing text[];
  grant_version text;
  before_version text;
  restored_version text;
  create_grant boolean;
  remove_grant boolean := false;
  before_change text[];
  added text[] := '{}';
  removed text[] := '{}';
  original jsonb;
  binding text;
  preview jsonb;
  confirmation text;
BEGIN
  IF current_user <> session_user OR NOT EXISTS (
    SELECT FROM pg_namespace WHERE nspname='kernel' AND pg_has_role(session_user,nspowner,'USAGE')
  ) THEN RAISE EXCEPTION 'MAINTENANCE_IDENTITY_REQUIRED'; END IF;
  -- Bind to an authenticated deployment role and this exact PG installation.
  SELECT 'maintenance-role/' || oid INTO STRICT actor FROM pg_roles WHERE rolname=session_user;
  SELECT system_identifier || '/' || oid INTO STRICT installation
    FROM pg_control_system(), pg_database WHERE datname=current_database();
  SELECT enabled INTO STRICT app_enabled FROM kernel.applications
    WHERE application_id=app FOR UPDATE;
  SELECT * INTO STRICT account FROM kernel.users WHERE id=uid FOR UPDATE;
  SELECT permissions,xmin::text INTO existing,grant_version FROM kernel.application_grants
    WHERE application_id=app AND user_id=uid FOR UPDATE;
  create_grant := NOT FOUND;
  existing := coalesce(existing, '{}');
  IF coalesce(array_ndims(existing),1) <> 1 OR array_position(existing,NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_EXISTING_GRANT';
  END IF;
  before_change := existing;
  SELECT coalesce(array_agg(workspace_id ORDER BY workspace_id),'{}') INTO memberships
    FROM (SELECT workspace_id FROM kernel.business_workspace_members WHERE user_id=uid FOR UPDATE) m;

  -- A receipt may be queried again, but never authorizes another write.
  binding := encode(sha256(convert_to(jsonb_build_array(
    installation,actor,args - 'confirmation')::text,'UTF8')),'hex');
  IF EXISTS (SELECT FROM kernel.audit_events WHERE id=op) THEN
    IF NOT EXISTS (SELECT FROM kernel.audit_events WHERE id=op AND event_type='OPS_CLUSTER_ACCESS'
         AND details->>'binding'=binding AND result='CONFIRMED') THEN
      RAISE EXCEPTION 'OPERATION_ID_CONFLICT';
    END IF;
    PERFORM set_config('pilot.result',jsonb_build_object(
      'status','ALREADY_RECORDED','operationId',op)::text,true);
    RETURN;
  END IF;

  -- Undo read -> manage changes in reverse order. A previous audited undo
  -- can restore an earlier permission set under a new PostgreSQL row version.
  -- Carry that version through further changes. Never accept unaudited drift.
  SELECT coalesce((
    SELECT details->>'restoredVersion' FROM kernel.audit_events
    WHERE event_type='OPS_CLUSTER_ACCESS' AND action='revoke' AND result='CONFIRMED'
      AND subject_type='user' AND subject_id=uid::text
      AND details->>'version'=grant_version AND details->>'restoredVersion' IS NOT NULL
  ),grant_version) INTO before_version;

  IF verb='revoke' THEN
    SELECT details INTO STRICT original FROM kernel.audit_events WHERE id=previous
      AND event_type='OPS_CLUSTER_ACCESS' AND action IN ('grant-read','grant-manage')
      AND subject_type='user' AND subject_id=uid::text AND result='CONFIRMED' FOR UPDATE;
    IF EXISTS (SELECT FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_ACCESS'
               AND action='revoke' AND details->>'grantOperation'=previous::text) THEN
      RAISE EXCEPTION 'ALREADY_REVOKED';
    END IF;
    IF create_grant OR original->>'scope' IS DISTINCT FROM
       encode(sha256(convert_to(installation || '/' || wid,'UTF8')),'hex') THEN
      RAISE EXCEPTION 'GRANT_SCOPE_CHANGED';
    END IF;
    IF original->>'version' IS DISTINCT FROM grant_version AND
       original->>'version' IS DISTINCT FROM before_version THEN
      RAISE EXCEPTION 'GRANT_VERSION_CHANGED';
    END IF;
    SELECT coalesce(array_agg(v),'{}') INTO removed
      FROM jsonb_array_elements_text(original->'added') v
      WHERE v IN ('clusters.read','clusters.manage') AND v=ANY(existing);
    SELECT coalesce(array_agg(v ORDER BY n),'{}') INTO existing
      FROM unnest(existing) WITH ORDINALITY AS t(v,n) WHERE NOT v=ANY(removed);
    IF existing IS DISTINCT FROM before_change THEN
      restored_version := original->>'beforeVersion';
    END IF;
    remove_grant := (original->>'opened')::boolean AND cardinality(existing)=0;
  ELSE
    IF account.disabled OR NOT app_enabled OR NOT (wid=ANY(memberships)) THEN
      RAISE EXCEPTION 'ACCOUNT_APPLICATION_OR_MEMBERSHIP_DENIED';
    END IF;
    IF create_grant AND NOT (args->>'allowNew')::boolean THEN
      RAISE EXCEPTION 'APPLICATION_AND_FLEET_ACCESS_REQUIRES_APPROVAL';
    END IF;
    IF verb='grant-manage' AND account.role <> 'admin' THEN
      RAISE EXCEPTION 'ADMIN_REQUIRED';
    END IF;
    IF NOT ('clusters.read'=ANY(existing)) THEN added := array_append(added,'clusters.read'); END IF;
    IF verb='grant-manage' AND NOT ('clusters.manage'=ANY(existing)) THEN
      added := array_append(added,'clusters.manage');
    END IF;
    existing := existing || added;
  END IF;

  preview := jsonb_build_object(
    'installation', installation, 'actor',actor,'operationId',op,'userId',uid,
    'memberWorkspaces',memberships,'application',app,'opensOpsAndFleet',create_grant,
    'removesEntry',remove_grant,'added',added,'removed',removed);
  confirmation := encode(sha256(convert_to(jsonb_build_array(
    binding,preview,app_enabled,account.disabled,account.role,grant_version,before_change)::text,'UTF8')),'hex');
  IF args->>'confirmation'='' THEN
    PERFORM set_config('pilot.result',(preview || jsonb_build_object(
      'status','PREVIEW','confirmation',confirmation))::text,true);
    RETURN;
  END IF;
  IF args->>'confirmation' IS DISTINCT FROM confirmation THEN
    RAISE EXCEPTION 'STALE_OR_WRONG_CONFIRMATION';
  END IF;

  IF create_grant THEN
    INSERT INTO kernel.application_grants(application_id,user_id,permissions)
      VALUES(app,uid,existing) RETURNING xmin::text INTO grant_version;
  ELSIF remove_grant THEN
    DELETE FROM kernel.application_grants WHERE application_id=app AND user_id=uid;
  ELSIF existing IS DISTINCT FROM before_change THEN
    UPDATE kernel.application_grants SET permissions=existing
      WHERE application_id=app AND user_id=uid RETURNING xmin::text INTO grant_version;
  END IF;
  INSERT INTO kernel.audit_events(id,event_type,actor_type,actor_id,subject_type,subject_id,
                                  action,result,details,request_id)
    VALUES(op,'OPS_CLUSTER_ACCESS','KERNEL',actor,'user',uid::text,verb,'CONFIRMED',
      jsonb_build_object('approval',args->>'approval','binding',binding,
        'scope',encode(sha256(convert_to(installation || '/' || wid,'UTF8')),'hex'),
        'grantOperation',previous,'opened',create_grant,'closed',remove_grant,
        'added',added,'removed',removed,'beforeVersion',before_version,
        'version',grant_version,'restoredVersion',restored_version),op::text);
  PERFORM set_config('pilot.result',jsonb_build_object(
    'status','CONFIRMED','operationId',op,'added',added,'removed',removed)::text,true);
END
$grant$;
SELECT current_setting('pilot.result') AS receipt \gset
COMMIT;
\echo :receipt
SQL
