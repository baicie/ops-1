#!/usr/bin/env bash
# No inherited database connection. Use a private Unix socket and the real
# platform migrations in a disposable PostgreSQL cluster.
set -euo pipefail
cd "$(dirname "$0")/../.."
for tool in initdb pg_ctl psql jq; do command -v "$tool" >/dev/null; done
tmp=$(mktemp -d "$(cd /tmp && pwd -P)/ops-grants.XXXXXXXX")
cleanup() {
  if [ -f "$tmp/db/postmaster.pid" ]; then
    pg_ctl -D "$tmp/db" -m fast stop >/dev/null || return 1
  fi
  # The disposable PG directory has its own workspace outside the checkout.
  WORKSPACE_ROOT="$(dirname "$tmp")" bash scripts/ci/workspace-safety.sh check-remove "$tmp" --owned "$tmp" &&
    rm -r -- "$tmp"
}
trap cleanup EXIT
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
export HOME="$tmp" PGPASSFILE="$tmp/unused"
export PGUSER=pilot_maintainer PGDATABASE=postgres PGHOST="$tmp" PGPORT=5432
export PGCLIENTENCODING=UTF8 PGOPTIONS='-c client_min_messages=warning'
initdb -D "$tmp/db" -U "$PGUSER" --auth-local=trust --auth-host=reject --encoding=UTF8 --no-locale >/dev/null
pg_ctl -D "$tmp/db" -l "$tmp/pg.log" -o "-c listen_addresses='' -k $tmp" start >/dev/null
sql() { psql -XqAtw -v ON_ERROR_STOP=1 "$@"; }
for migration in apps/kernel/migrations/[0-9]*.sql; do sql -f "$migration" >/dev/null; done

prefix=10000000-0000-4000-8000-000000000
m=${prefix}100
v=${prefix}101
w1=${prefix}200
w2=${prefix}201
sql <<SQL
INSERT INTO kernel.users (id,email,display_name,password_hash,role) VALUES
  ('$m','manage@example.invalid','Manager','fixture','admin'),
  ('$v','read@example.invalid','Viewer','fixture','viewer');
INSERT INTO kernel.business_workspaces(workspace_id,key,name) VALUES ('$w1','one','One'),('$w2','two','Two');
INSERT INTO kernel.business_workspace_members(workspace_id,user_id) VALUES ('$w1','$m'),('$w2','$m'),('$w2','$v');
INSERT INTO kernel.application_grants(application_id,user_id,permissions)
  VALUES ('opsweave.ops','$m',ARRAY['incident.close','clusters.read']);
CREATE ROLE grant_reader LOGIN;
GRANT USAGE ON SCHEMA kernel TO grant_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA kernel TO grant_reader;
SQL
op() {
  local action=$1 user=$2 workspace=$3 number=$4
  shift 4
  scripts/ops-cluster-grant.sh "$action" --user "$user" --workspace "$workspace" \
    --operation "$prefix$number" --approval OPS-901 "$@"
}
reject() {
  local reason=$1
  shift
  if "$@" >"$tmp/out" 2>"$tmp/err"; then echo "unexpected success: $reason" >&2; exit 1; fi
  grep -Fq "$reason" "$tmp/err" || { cat "$tmp/err" >&2; exit 1; }
}
apply() {
  local confirmation
  confirmation=$(op "$@" | jq -er '.confirmation')
  op "$@" --apply "$confirmation" | jq -e '.status=="CONFIRMED"' >/dev/null
}
permissions() {
  sql -c "SELECT permissions FROM kernel.application_grants WHERE user_id='$1' AND application_id='opsweave.ops'"
}

reject 'ops-cluster-grant.sh' scripts/ops-cluster-grant.sh grant-read --user "$v" --workspace "$w2" --operation "${prefix}302"
PGUSER=grant_reader reject 'MAINTENANCE_IDENTITY_REQUIRED' op grant-manage "$m" "$w1" 301
reject 'ADMIN_REQUIRED' op grant-manage "$v" "$w2" 301 --allow-new-grant
reject 'APPLICATION_AND_FLEET_ACCESS_REQUIRES_APPROVAL' op grant-read "$v" "$w2" 301
reject 'MEMBERSHIP_DENIED' op grant-read "$v" "$w1" 301 --allow-new-grant
preview=$(op grant-manage "$m" "$w1" 301)
jq -e '.status=="PREVIEW" and (.memberWorkspaces|length)==2 and .added==["clusters.manage"] and (.opensOpsAndFleet|not)' <<<"$preview" >/dev/null
[ "$(permissions "$m")" = '{incident.close,clusters.read}' ]
token=$(jq -er .confirmation <<<"$preview")
sql -c "DELETE FROM kernel.business_workspace_members WHERE workspace_id='$w2' AND user_id='$m'"
reject 'STALE_OR_WRONG_CONFIRMATION' op grant-manage "$m" "$w1" 301 --apply "$token"

# A failed audit must roll back the change to the existing grant.
sql -c "ALTER TABLE kernel.audit_events ADD CONSTRAINT reject_pilot_audit CHECK(event_type <> 'OPS_CLUSTER_ACCESS')"
token=$(op grant-manage "$m" "$w1" 301 | jq -er .confirmation)
reject 'reject_pilot_audit' op grant-manage "$m" "$w1" 301 --apply "$token"
[ "$(permissions "$m")" = '{incident.close,clusters.read}' ]
sql -c 'ALTER TABLE kernel.audit_events DROP CONSTRAINT reject_pilot_audit'
op grant-manage "$m" "$w1" 301 --apply "$token" | jq -e '.status=="CONFIRMED"' >/dev/null
op grant-manage "$m" "$w1" 301 --apply "$token" | jq -e '.status=="ALREADY_RECORDED"' >/dev/null
reject 'OPERATION_ID_CONFLICT' op grant-read "$v" "$w2" 301 --allow-new-grant
[ "$(permissions "$m")" = '{incident.close,clusters.read,clusters.manage}' ]
apply grant-read "$v" "$w2" 302 --allow-new-grant
[ "$(permissions "$v")" = '{clusters.read}' ]
reject 'GRANT_SCOPE_CHANGED' op revoke "$m" "$w2" 303 --grant-operation "${prefix}301"

sql -c "UPDATE kernel.applications SET enabled=false WHERE application_id='opsweave.ops';
        UPDATE kernel.users SET disabled=true WHERE id='$m'"
reject 'ACCOUNT_APPLICATION_OR_MEMBERSHIP_DENIED' op grant-read "$v" "$w2" 303
apply revoke "$m" "$w1" 303 --grant-operation "${prefix}301"
[ "$(permissions "$m")" = '{incident.close,clusters.read}' ]
reject 'ALREADY_REVOKED' op revoke "$m" "$w1" 305 --grant-operation "${prefix}301"
apply revoke "$v" "$w2" 304 --grant-operation "${prefix}302"
[ -z "$(permissions "$v")" ]
[ "$(sql -c "SELECT count(*) FROM kernel.business_workspace_members WHERE user_id IN ('$v','$m')")" = 2 ]
[ "$(sql -c "SELECT count(*) FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_ACCESS' AND actor_type='KERNEL' AND actor_id LIKE 'maintenance-role/%' AND result='CONFIRMED' AND details->>'approval'='OPS-901' AND details::text NOT LIKE '%$w1%' AND details::text NOT LIKE '%$w2%'")" = 4 ]

# A historical empty grant remains present on rollback. A larger permission
# set from a separate change must first be reconciled, never overwritten.
sql -c "UPDATE kernel.applications SET enabled=true WHERE application_id='opsweave.ops';
        UPDATE kernel.users SET disabled=false WHERE id='$m';
        UPDATE kernel.application_grants SET permissions='{}' WHERE user_id='$m' AND application_id='opsweave.ops'"
apply grant-read "$m" "$w1" 310
apply grant-manage "$m" "$w1" 311
reject 'GRANT_VERSION_CHANGED' op revoke "$m" "$w1" 312 --grant-operation "${prefix}310"
apply revoke "$m" "$w1" 313 --grant-operation "${prefix}311"
[ "$(permissions "$m")" = '{clusters.read}' ]
apply grant-manage "$m" "$w1" 318
apply revoke "$m" "$w1" 319 --grant-operation "${prefix}318"
apply revoke "$m" "$w1" 314 --grant-operation "${prefix}310"
[ "$(permissions "$m")" = '{}' ]
apply grant-manage "$m" "$w1" 315
sql -c "UPDATE kernel.application_grants SET permissions=array_append(permissions,'incident.close')
        WHERE user_id='$m' AND application_id='opsweave.ops'"
reject 'GRANT_VERSION_CHANGED' op revoke "$m" "$w1" 316 --grant-operation "${prefix}315"
[ "$(permissions "$m")" = '{clusters.read,clusters.manage,incident.close}' ]
echo 'Cluster grant preview, denial, stale confirmation, atomic audit, idempotence and revocation passed'
