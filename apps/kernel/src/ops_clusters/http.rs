use super::{apply, history, missing, policy, projection, unavailable, Mode};
use crate::{
    applications::{self, OPS_APPLICATION},
    audit,
    auth::AuthUser,
    error::{AppError, AppResult},
    scope::DataScope,
    state::AppState,
};
use axum::{
    body::to_bytes,
    extract::{Path, Request, State},
    http::{header, StatusCode},
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use sqlx::Executor;
use std::time::Duration;
use uuid::Uuid;

pub(crate) fn routes() -> Router<AppState> {
    let routes = Router::new()
        .route(
            "/api/v1/apps/opsweave.ops/workspaces/{workspace}/clusters",
            get(list),
        )
        .route(
            "/api/v1/apps/opsweave.ops/workspaces/{workspace}/clusters/{cluster}",
            get(detail).put(put),
        )
        .route(
            "/api/v1/apps/opsweave.ops/workspaces/{workspace}/clusters/{cluster}/configuration",
            get(configuration),
        )
        .route(
            "/api/v1/apps/opsweave.ops/workspaces/{workspace}/clusters/{cluster}/targets/{target}/history",
            get(target_history),
        );
    if std::env::var("OPSWEAVE_CLUSTER_HISTORY_PREVIEW").as_deref() == Ok("1") {
        routes.layer(axum::Extension(history::Preview))
    } else {
        routes
    }
}

fn parse(raw: &str) -> AppResult<Uuid> {
    policy::parse_id(raw).ok_or_else(|| AppError::bad_request("invalid identifier"))
}

fn mode(request: &Request) -> Mode {
    request
        .extensions()
        .get::<Mode>()
        .cloned()
        .unwrap_or_default()
}

async fn authorize(
    state: &AppState,
    auth: &AuthUser,
    mode: &Mode,
    ws: Uuid,
    manage: bool,
    write: bool,
) -> AppResult<()> {
    applications::require_application_permission(&state.db, auth, OPS_APPLICATION, "clusters.read")
        .await?;
    if manage {
        auth.require_admin()?;
        applications::require_application_permission(
            &state.db,
            auth,
            OPS_APPLICATION,
            "clusters.manage",
        )
        .await?;
    }
    if !DataScope::resolve(&state.db, auth).await?.may_enter(ws) {
        return Err(missing());
    }
    match mode {
        Mode::Off => {
            return Err(AppError::new(
                StatusCode::NOT_FOUND,
                "OBSERVATION_DISABLED",
                "observation disabled",
            ))
        }
        Mode::Unavailable => return Err(unavailable()),
        Mode::Read if write => {
            return Err(AppError::conflict(
                "OBSERVATION_READ_ONLY",
                "observation read only",
            ))
        }
        Mode::Collect(policy, _) if write && ws != policy.workspace_id => return Err(missing()),
        _ => (),
    }
    let (limit, code) = if write {
        (10, "MANAGEMENT_RATE_LIMITED")
    } else {
        (60, "READ_RATE_LIMITED")
    };
    let key = format!("cluster/{code}/{}", auth.user_id);
    if !state
        .rate_limiter
        .admit(&key, limit, Duration::from_secs(60))
    {
        return Err(AppError::too_many_requests(code, "cluster request limit"));
    }
    Ok(())
}

enum View<'a> {
    Snapshot,
    Configuration,
    History {
        target: &'a str,
        query: &'a str,
        enabled: bool,
    },
}

async fn read(
    state: &AppState,
    auth: &AuthUser,
    mode: Mode,
    workspace: &str,
    cluster: Option<&str>,
    view: View<'_>,
) -> AppResult<Json<Value>> {
    let ws = parse(workspace)?;
    let cluster = cluster.map(parse).transpose()?;
    let mode = if matches!(view, View::History { enabled: false, .. }) {
        Mode::Off
    } else {
        mode
    };
    let config = matches!(view, View::Configuration);
    tokio::time::timeout(Duration::from_secs(2), async {
        authorize(state, auth, &mode, ws, config, false).await?;
        let mut tx = state.db.begin().await?;
        tx.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='2s'").await?;
        apply::recheck(&mut tx, auth.user_id, ws, config, false).await?;
        let value = match view {
            View::Snapshot => projection::snapshot(&mut tx, state, &mode, ws, cluster).await?,
            View::Configuration => apply::get(&mut tx, ws, cluster.ok_or_else(missing)?).await?,
            View::History { target, query, .. } => {
                let scope = history::Scope {
                    user: auth.user_id, workspace: ws, cluster: cluster.ok_or_else(missing)?, target: parse(target)?,
                };
                history::read(&mut tx, &state.cursor_secret, scope, query).await?
            }
        };
        tx.commit().await?;
        Ok(Json(value))
    }).await.map_err(|_| unavailable())?
}

async fn list(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(ws): Path<String>,
    req: Request,
) -> AppResult<Json<Value>> {
    read(&s, &auth, mode(&req), &ws, None, View::Snapshot).await
}
async fn detail(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((ws, id)): Path<(String, String)>,
    req: Request,
) -> AppResult<Json<Value>> {
    let mut view = read(&s, &auth, mode(&req), &ws, Some(&id), View::Snapshot).await?;
    let mut headers = req.headers().get_all("x-opsweave-history-preview").iter();
    if history::enabled(&s.config, &req)
        && headers.next().is_some_and(|value| value == "1")
        && headers.next().is_none()
    {
        view.0["historyEnabled"] = json!(true);
    }
    Ok(view)
}
async fn target_history(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((ws, id, target)): Path<(String, String, String)>,
    req: Request,
) -> AppResult<Json<Value>> {
    let view = View::History {
        target: &target,
        query: req.uri().query().unwrap_or_default(),
        enabled: history::enabled(&s.config, &req),
    };
    read(&s, &auth, mode(&req), &ws, Some(&id), view).await
}
async fn configuration(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((ws, id)): Path<(String, String)>,
    req: Request,
) -> AppResult<Json<Value>> {
    read(&s, &auth, mode(&req), &ws, Some(&id), View::Configuration).await
}

async fn put(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((workspace, cluster)): Path<(String, String)>,
    request: Request,
) -> AppResult<(StatusCode, Json<Value>)> {
    let op = Uuid::new_v4();
    let mode = mode(&request);
    let reply: AppResult<_> = async {
        let ws = parse(&workspace)?;
        let cluster = parse(&cluster)?;
        authorize(&state, &auth, &mode, ws, true, true).await?;
        let Mode::Collect(_, run) = mode else {
            return Err(unavailable());
        };
        if !request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.split(';').next())
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
        {
            return Err(AppError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "UNSUPPORTED_MEDIA_TYPE",
                "JSON required",
            ));
        }
        let bytes =
            tokio::time::timeout(Duration::from_secs(5), to_bytes(request.into_body(), 32768))
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| {
                    AppError::new(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "BODY_TOO_LARGE",
                        "configuration too large",
                    )
                })?;
        let req = apply::decode(&bytes)?;
        let (status, result) = apply::put(&state, &auth, run, ws, cluster, req, op).await?;
        Ok((status, Json(result)))
    }
    .await;
    if let Err(e) = &reply {
        audit::record(
            &state.db,
            "OPS_CLUSTER_REFUSED",
            "USER",
            &auth.user_id.to_string(),
            "OPS_CONFIGURATION",
            &op.to_string(),
            "APPLY",
            "REJECTED",
            json!({"code":e.code}),
            Some(&op.to_string()),
        )
        .await
        .map_err(|_| unavailable())?;
    }
    reply
}
