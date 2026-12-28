use super::{
    missing,
    pg::{self, Tx},
    policy, unavailable,
};
use crate::{
    audit,
    auth::AuthUser,
    error::{AppError, AppResult},
    state::AppState,
};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{FromRow, PgConnection};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Apply {
    expected_revision: i64,
    #[serde(deserialize_with = "policy::name")]
    name: String,
    targets: Vec<Desired>,
}

#[derive(Deserialize, Serialize, FromRow, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Desired {
    #[serde(deserialize_with = "policy::id")]
    target_id: Uuid,
    #[serde(deserialize_with = "policy::id")]
    profile_id: Uuid,
    #[serde(deserialize_with = "policy::name")]
    name: String,
    enabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Configuration {
    workspace_id: Uuid,
    cluster_id: Uuid,
    revision: i64,
    name: String,
    targets: Vec<Desired>,
}

fn conflict(code: &'static str) -> AppError {
    AppError::conflict(code, "cluster configuration conflict")
}
fn invalid(code: &'static str) -> AppError {
    AppError::new(
        StatusCode::UNPROCESSABLE_ENTITY,
        code,
        "cluster configuration refused",
    )
}

pub(super) fn decode(body: &[u8]) -> AppResult<Apply> {
    let mut req: Apply = serde_json::from_slice(body)
        .map_err(|_| AppError::bad_request("invalid cluster configuration"))?;
    if !(0..=9_007_199_254_740_991).contains(&req.expected_revision)
        || !(1..=20).contains(&req.targets.len())
    {
        return Err(AppError::bad_request("invalid size or revision"));
    }
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    let mut enabled = HashSet::new();
    for t in &req.targets {
        if !ids.insert(t.target_id) || !names.insert(&t.name) {
            return Err(conflict("IDENTITY_CONFLICT"));
        }
        if t.enabled && !enabled.insert(t.profile_id) {
            return Err(conflict("PROFILE_IN_USE"));
        }
    }
    req.targets.sort_by_key(|t| t.target_id);
    Ok(req)
}

async fn current(
    db: &mut PgConnection,
    ws: Uuid,
    cluster: Uuid,
) -> AppResult<Option<Configuration>> {
    let head: Option<(i64, String)> = sqlx::query_as(
        "SELECT revision,name FROM ops_observe.clusters WHERE workspace_id=$1 AND cluster_id=$2",
    )
    .bind(ws)
    .bind(cluster)
    .fetch_optional(&mut *db)
    .await?;
    let Some((revision, name)) = head else {
        return Ok(None);
    };
    let targets=sqlx::query_as("SELECT target_id,profile_id,name,enabled FROM ops_observe.targets WHERE workspace_id=$1 AND cluster_id=$2 ORDER BY target_id")
        .bind(ws).bind(cluster).fetch_all(db).await?;
    Ok(Some(Configuration {
        workspace_id: ws,
        cluster_id: cluster,
        revision,
        name,
        targets,
    }))
}

// Read membership, role, application and verbs in the same snapshot as the
// query. Writers also lock these rows until configuration and audit commit.
pub(super) async fn recheck(
    tx: &mut Tx<'_>,
    user: Uuid,
    ws: Uuid,
    manage: bool,
    write: bool,
) -> AppResult<()> {
    let lock = if write { " FOR SHARE OF u,a,g,m" } else { "" };
    let query = format!(
        "SELECT 1 FROM kernel.users u
      JOIN kernel.application_grants g ON g.user_id=u.id
      JOIN kernel.applications a USING(application_id)
      JOIN kernel.business_workspace_members m ON m.user_id=u.id
      WHERE u.id=$1 AND NOT u.disabled AND m.workspace_id=$2
        AND a.application_id='opsweave.ops' AND a.enabled
        AND 'clusters.read'=ANY(g.permissions)
        AND (NOT $3 OR (u.role='admin' AND 'clusters.manage'=ANY(g.permissions))){lock}"
    );
    if sqlx::query(&query)
        .bind(user)
        .bind(ws)
        .bind(manage)
        .fetch_optional(&mut **tx)
        .await?
        .is_none()
    {
        return Err(missing());
    }
    Ok(())
}

pub(super) async fn get(tx: &mut Tx<'_>, ws: Uuid, cluster: Uuid) -> AppResult<Value> {
    Ok(json!(current(tx, ws, cluster)
        .await?
        .ok_or_else(missing)?))
}

async fn check_targets(
    tx: &mut Tx<'_>,
    ws: Uuid,
    cluster: Uuid,
    req: &Apply,
    old: Option<&Configuration>,
) -> AppResult<()> {
    let targets = old.map_or(&[][..], |c| c.targets.as_slice());
    if targets
        .iter()
        .any(|t| !req.targets.iter().any(|v| v.target_id == t.target_id))
    {
        return Err(conflict("TARGET_OMITTED"));
    }
    let (total, clusters): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM ops_observe.targets),
        (SELECT count(*) FROM ops_observe.clusters WHERE workspace_id=$1)",
    )
    .bind(ws)
    .fetch_one(&mut **tx)
    .await?;
    if total + (req.targets.len() - targets.len()) as i64 > 20 || (old.is_none() && clusters >= 10)
    {
        return Err(invalid("OBSERVATION_CAPACITY"));
    }
    let profiles: Vec<(Uuid, Uuid, bool)> = sqlx::query_as(
        "SELECT p.profile_id,p.collector_id,p.approved AND c.approved
        FROM ops_observe.profiles p JOIN ops_observe.collectors c USING(workspace_id,collector_id)
        WHERE p.workspace_id=$1 AND p.profile_id=ANY($2)",
    )
    .bind(ws)
    .bind(req.targets.iter().map(|v| v.profile_id).collect::<Vec<_>>())
    .fetch_all(&mut **tx)
    .await?;
    let existing: Vec<(Uuid, Uuid, Uuid)> = sqlx::query_as(
        "SELECT t.target_id,t.profile_id,p.collector_id
        FROM ops_observe.targets t JOIN ops_observe.profiles p USING(workspace_id,profile_id)
        WHERE t.workspace_id=$1 AND t.cluster_id<>$2 AND t.enabled",
    )
    .bind(ws)
    .bind(cluster)
    .fetch_all(&mut **tx)
    .await?;
    let mut collectors: HashSet<_> = existing.iter().map(|x| x.2).collect();
    for t in &req.targets {
        if !t.enabled
            && targets
                .iter()
                .any(|x| x.target_id == t.target_id && x.profile_id == t.profile_id)
        {
            continue;
        }
        let (_, collector, _) = profiles
            .iter()
            .find(|(p, _, approved)| *p == t.profile_id && *approved)
            .ok_or_else(|| invalid("PROFILE_NOT_APPROVED"))?;
        if t.enabled {
            if existing.iter().any(|e| e.1 == t.profile_id) {
                return Err(conflict("PROFILE_IN_USE"));
            }
            collectors.insert(*collector);
        }
    }
    if collectors.len() > 1 {
        return Err(conflict("COLLECTOR_CONFLICT"));
    }
    Ok(())
}

async fn bind_targets(tx: &mut Tx<'_>, ws: Uuid, cluster: Uuid, req: &Apply) -> AppResult<()> {
    // Temporarily deactivate only bindings being changed. This permits an
    // atomic profile swap without exposing an intermediate configuration.
    let before: Vec<(Uuid, Uuid, bool, i64)> = sqlx::query_as(
        "SELECT target_id,profile_id,enabled,binding_generation FROM ops_observe.targets
        WHERE workspace_id=$1 AND cluster_id=$2 ORDER BY target_id FOR UPDATE",
    )
    .bind(ws)
    .bind(cluster)
    .fetch_all(&mut **tx)
    .await?;
    let old: HashMap<_, _> = before
        .into_iter()
        .map(|(t, p, e, g)| (t, (p, e, g)))
        .collect();
    let at: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut **tx)
        .await?;
    sqlx::query("UPDATE ops_observe.targets SET enabled=false,next_due_at=NULL WHERE workspace_id=$1 AND cluster_id=$2
        AND enabled AND target_id=ANY($3)")
        .bind(ws).bind(cluster).bind(req.targets.iter().filter(|v|old.get(&v.target_id)
            .is_some_and(|(p,e,_)| (*p,*e)!=(v.profile_id,v.enabled))).map(|t|t.target_id).collect::<Vec<_>>())
        .execute(&mut **tx).await?;
    for t in &req.targets {
        let id = t.target_id;
        if old
            .get(&id)
            .is_some_and(|(p, e, _)| (*p, *e) == (t.profile_id, t.enabled))
        {
            sqlx::query(
                "UPDATE ops_observe.targets SET name=$3 WHERE workspace_id=$1 AND target_id=$2",
            )
            .bind(ws)
            .bind(id)
            .bind(&t.name)
            .execute(&mut **tx)
            .await?;
            continue;
        }
        let generation = old.get(&id).map_or(1, |x| x.2 + 1);
        if generation > 1 {
            sqlx::query("UPDATE ops_observe.bindings SET valid_to=$3 WHERE workspace_id=$1 AND target_id=$2 AND valid_to IS NULL")
                .bind(ws).bind(id).bind(at).execute(&mut **tx).await?;
            sqlx::query("UPDATE ops_observe.attempts SET phase='DISCARDED',observed_at=$3,reason='BINDING_CHANGED'
                WHERE workspace_id=$1 AND target_id=$2 AND phase='IN_FLIGHT'")
                .bind(ws).bind(id).bind(at).execute(&mut **tx).await?;
        }
        let result=sqlx::query("INSERT INTO ops_observe.targets AS t(workspace_id,cluster_id,target_id,name,enabled,profile_id,binding_generation,effective_since,next_due_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $5 THEN $8 END)
            ON CONFLICT(workspace_id,target_id) DO UPDATE SET name=$4,enabled=$5,profile_id=$6,binding_generation=$7,
            effective_since=$8,next_due_at=excluded.next_due_at WHERE t.cluster_id=$2")
            .bind(ws).bind(cluster).bind(id).bind(&t.name).bind(t.enabled).bind(t.profile_id).bind(generation).bind(at)
            .execute(&mut **tx).await?;
        if result.rows_affected() != 1 {
            return Err(conflict("IDENTITY_CONFLICT"));
        }
        sqlx::query("INSERT INTO ops_observe.bindings(workspace_id,target_id,generation,profile_id,enabled,valid_from) VALUES($1,$2,$3,$4,$5,$6)")
            .bind(ws).bind(id).bind(generation).bind(t.profile_id).bind(t.enabled).bind(at).execute(&mut **tx).await?;
    }
    Ok(())
}

pub(super) async fn put(
    state: &AppState,
    auth: &AuthUser,
    run: Uuid,
    ws: Uuid,
    cluster: Uuid,
    req: Apply,
    op: Uuid,
) -> AppResult<(StatusCode, Value)> {
    let mut tx = state.db.begin().await?;
    pg::lock_config(&mut tx).await.map_err(|_| unavailable())?;
    recheck(&mut tx, auth.user_id, ws, true, true).await?;
    if sqlx::query("SELECT 1 FROM ops_observe.runtime WHERE run_id=$1 FOR SHARE")
        .bind(run)
        .fetch_optional(&mut *tx)
        .await?
        .is_none()
    {
        return Err(unavailable());
    }
    let old = current(&mut tx, ws, cluster).await?;
    let revision = old.as_ref().map_or(0, |c| c.revision);
    let same = old
        .as_ref()
        .is_some_and(|c| c.name == req.name && c.targets == req.targets);
    if req.expected_revision > revision || (!same && req.expected_revision != revision) {
        return Err(conflict("REVISION_CONFLICT"));
    }
    check_targets(&mut tx, ws, cluster, &req, old.as_ref()).await?;
    let (revision, result, status) = if same {
        (revision, "UNCHANGED", StatusCode::OK)
    } else {
        let next = revision + 1;
        let wrote=sqlx::query("INSERT INTO ops_observe.clusters(workspace_id,cluster_id,name,revision) VALUES($1,$2,$3,$4)
            ON CONFLICT(workspace_id,cluster_id) DO UPDATE SET name=$3,revision=$4,updated_at=clock_timestamp()")
            .bind(ws).bind(cluster).bind(&req.name).bind(next).execute(&mut *tx).await;
        if let Err(e) = wrote {
            if e.as_database_error()
                .is_some_and(|db| db.is_unique_violation())
            {
                return Err(conflict("IDENTITY_CONFLICT"));
            }
            return Err(e.into());
        }
        bind_targets(&mut tx, ws, cluster, &req).await?;
        audit::record_in_tx(
            &mut tx,
            "OPS_CLUSTER_APPLIED",
            "USER",
            &auth.user_id.to_string(),
            "OPS_CONFIGURATION",
            &op.to_string(),
            "APPLY",
            "CONFIRMED",
            json!({"revision":next,"targets":req.targets.len()}),
            Some(&op.to_string()),
        )
        .await?;
        if revision == 0 {
            (next, "CREATED", StatusCode::CREATED)
        } else {
            (next, "UPDATED", StatusCode::OK)
        }
    };
    tx.commit().await?;
    Ok((
        status,
        json!({"clusterId":cluster,"workspaceId":ws,"revision":revision,"result":result}),
    ))
}
