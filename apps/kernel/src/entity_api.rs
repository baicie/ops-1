//! TASK-79: the authorized, read-only Entity API and source metadata sync.
//!
//! Entity ids are opaque. Possession of one is not authority. Every request in this
//! module therefore names either an incident the caller may already read (the same
//! predicate `GET /api/v1/incidents/{id}` applies) or a workspace the caller is a
//! current member of. A request with neither is refused before any entity SQL runs.
//!
//! The service layer in `entities` remains authorization-neutral; this module is the
//! only HTTP caller that decides which workspace may be passed to it.

use crate::auth::AuthUser;
use crate::entities::{
    self, bounded_subgraph, list_entities, list_metric_bindings, EntityView, MetricBindingView,
    RelationView, ResolveEntity, SourceMetric, DEFAULT_LIST_LIMIT, MAX_DEPTH, MAX_EDGES,
    MAX_LIST_LIMIT, MAX_NODES, MAX_RELATION_LIST,
};
use crate::error::{AppError, AppResult};
use crate::scope::DataScope;
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{FromRow, PgPool};
use std::time::{Duration, Instant};
use uuid::Uuid;

const SYNC_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const SYNC_DEADLINE_MS: u64 = 30_000;
/// One sync is an operator action with one 30s deadline. It deliberately stops
/// after a bounded number of hosts: an unbounded inventory fan-out would turn a
/// source read into a long, expensive operation with a result that arrives too
/// late to be useful. The response says PARTIAL rather than pretending it saw
/// the whole source.
const SYNC_MAX_HOSTS: usize = 16;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListEntitiesQuery {
    pub workspace_id: Option<Uuid>,
    pub incident_id: Option<Uuid>,
    pub entity_type: Option<String>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityDetailQuery {
    pub workspace_id: Option<Uuid>,
    pub incident_id: Option<Uuid>,
    pub as_of: Option<DateTime<Utc>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityRelationsQuery {
    pub workspace_id: Option<Uuid>,
    pub incident_id: Option<Uuid>,
    pub as_of: Option<DateTime<Utc>>,
    pub limit: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitySubgraphQuery {
    pub workspace_id: Option<Uuid>,
    pub incident_id: Option<Uuid>,
    pub as_of: Option<DateTime<Utc>>,
    pub max_depth: Option<i32>,
    pub max_nodes: Option<i32>,
    pub max_edges: Option<i32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityScopeView {
    pub workspace_id: Uuid,
    pub incident_id: Option<Uuid>,
    pub workspace_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityPage {
    pub items: Vec<EntityView>,
    pub next_cursor: Option<String>,
    pub scope: EntityScopeView,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitySourceView {
    pub source_ref: String,
    pub plugin_id: Option<String>,
    pub state: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityDetailView {
    pub as_of: DateTime<Utc>,
    pub entity: EntityView,
    pub source: EntitySourceView,
    pub metrics: Vec<MetricBindingView>,
    pub relations: Vec<RelationView>,
    pub relations_truncated: bool,
    pub related_entities: Vec<EntityView>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityRelationsView {
    pub as_of: DateTime<Utc>,
    pub items: Vec<RelationView>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSyncResult {
    pub source_ref: String,
    pub outcome: String,
    pub hosts_seen: i64,
    pub hosts_mapped: i64,
    pub metrics_mapped: i64,
    pub metric_outcome: Option<String>,
    pub code: Option<String>,
    pub observed_at: DateTime<Utc>,
}

struct AuthorizedScope {
    caller: DataScope,
    workspace_id: Uuid,
    incident_id: Option<Uuid>,
}

async fn authorize_scope(
    db: &PgPool,
    auth: &AuthUser,
    workspace_id: Option<Uuid>,
    incident_id: Option<Uuid>,
) -> AppResult<AuthorizedScope> {
    let caller = DataScope::resolve(db, auth).await?;
    match (workspace_id, incident_id) {
        (Some(_), Some(_)) => Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "ENTITY_SCOPE_AMBIGUOUS",
            "name exactly one of workspaceId or incidentId",
        )),
        (None, None) => Err(AppError::new(
            StatusCode::BAD_REQUEST,
            "ENTITY_SCOPE_REQUIRED",
            "workspaceId or incidentId is required; an entity id is not a grant",
        )),
        (Some(workspace_id), None) => {
            if !caller.may_enter(workspace_id) {
                return Err(crate::workspaces::workspace_not_found());
            }
            Ok(AuthorizedScope {
                caller,
                workspace_id,
                incident_id: None,
            })
        }
        (None, Some(incident_id)) => {
            let workspace_id =
                crate::incidents::incident_workspace_for_scope(db, caller.clone(), incident_id)
                    .await?;
            Ok(AuthorizedScope {
                caller,
                workspace_id,
                incident_id: Some(incident_id),
            })
        }
    }
}

/// The endpoint sync is only for the Zabbix source plugin's inventory capability.
/// It is a narrow bridge over an existing, signed plugin route rather than a
/// generic "call any plugin" surface. Keeping the check here means neither a
/// deployment misconfiguration nor a caller can turn source sync into an SSRF
/// primitive against an unrelated plugin.
fn is_zabbix_source_plugin(plugin_id: &str) -> bool {
    plugin_id == "zabbix-source"
        || plugin_id.ends_with(".zabbix-source")
        || plugin_id.contains(".zabbix-source-")
}

fn entity_not_found() -> AppError {
    AppError::new(
        StatusCode::NOT_FOUND,
        "ENTITY_NOT_FOUND",
        "entity not found",
    )
}

fn require_entity(_scope: &AuthorizedScope, entity: Option<EntityView>) -> AppResult<EntityView> {
    entity.ok_or_else(entity_not_found)
}

/// `GET /api/v1/entities`
pub async fn list_entities_handler(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListEntitiesQuery>,
) -> AppResult<Json<EntityPage>> {
    let scope = authorize_scope(&state.db, &auth, query.workspace_id, query.incident_id).await?;
    let limit = query.limit.unwrap_or(DEFAULT_LIST_LIMIT);
    if !(1..=MAX_LIST_LIMIT).contains(&limit) {
        return Err(AppError::bad_request(format!(
            "limit must be between 1 and {MAX_LIST_LIMIT}"
        )));
    }
    let (items, next_cursor) = list_entities(
        &state.db,
        scope.workspace_id,
        query.entity_type.as_deref(),
        limit,
        query.cursor.as_deref(),
        &state.cursor_secret,
    )
    .await?;
    Ok(Json(EntityPage {
        items,
        next_cursor,
        scope: EntityScopeView {
            workspace_id: scope.workspace_id,
            incident_id: scope.incident_id,
            workspace_count: scope.caller.workspace_count(),
        },
    }))
}

/// `GET /api/v1/entities/{entityId}`
pub async fn get_entity_handler(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(entity_id): Path<Uuid>,
    Query(query): Query<EntityDetailQuery>,
) -> AppResult<Json<EntityDetailView>> {
    let scope = authorize_scope(&state.db, &auth, query.workspace_id, query.incident_id).await?;
    let as_of = query.as_of.unwrap_or_else(Utc::now);
    let entity = require_entity(
        &scope,
        entities::find_entity(&state.db, scope.workspace_id, entity_id).await?,
    )?;
    let metrics = list_metric_bindings(&state.db, scope.workspace_id, entity_id).await?;
    let (relations, relations_truncated) = entities::entity_relations(
        &state.db,
        scope.workspace_id,
        entity_id,
        Some(as_of),
        MAX_RELATION_LIST,
    )
    .await?;
    let relation_ids: Vec<Uuid> = relations
        .iter()
        .flat_map(|relation| [relation.source_entity_id, relation.target_entity_id])
        .filter(|id| *id != entity_id)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let related_entities =
        entities::find_entities(&state.db, scope.workspace_id, &relation_ids).await?;
    let source = source_view(&state.db, &entity).await?;
    let trusted_metrics = trusted_metric_bindings(&state.db, &entity.source_ref).await?;
    Ok(Json(EntityDetailView {
        as_of,
        entity,
        source,
        metrics: metrics
            .into_iter()
            .map(|metric| {
                let bound_host = trusted_metrics
                    .get(&metric.metric_native_id)
                    .and_then(Value::as_str);
                MetricBindingView {
                    queryable: metric.queryable
                        && bound_host == Some(metric.native_host_id.as_str()),
                    ..metric
                }
            })
            .collect(),
        relations,
        relations_truncated,
        related_entities,
    }))
}

async fn trusted_metric_bindings(
    db: &PgPool,
    source_ref: &str,
) -> AppResult<serde_json::Map<String, Value>> {
    let Some(source_id) = source_id_from_ref(source_ref) else {
        return Ok(serde_json::Map::new());
    };
    let stored: Option<sqlx::types::Json<Value>> = sqlx::query_scalar(
        "SELECT automation_metric_hosts FROM kernel.telemetry_sources WHERE source_id=$1",
    )
    .bind(source_id)
    .fetch_optional(db)
    .await?;
    Ok(stored
        .and_then(|value| value.0.as_object().cloned())
        .unwrap_or_default())
}

async fn source_view(db: &PgPool, entity: &EntityView) -> AppResult<EntitySourceView> {
    let source_ref = entity.source_ref.clone();
    let source = source_id_from_ref(&source_ref);
    let source: Option<(String, String)> = match source {
        Some(source_id) => {
            sqlx::query_as(
                "SELECT plugin_id, state FROM kernel.telemetry_sources WHERE source_id=$1",
            )
            .bind(source_id)
            .fetch_optional(db)
            .await?
        }
        None => None,
    };
    Ok(EntitySourceView {
        source_ref,
        plugin_id: source.as_ref().map(|row| row.0.clone()),
        state: source.map(|row| row.1),
    })
}

fn source_id_from_ref(source_ref: &str) -> Option<Uuid> {
    source_ref
        .strip_prefix("zabbix:")
        .and_then(|value| Uuid::parse_str(value).ok())
}

/// `GET /api/v1/entities/{entityId}/relations`
pub async fn list_relations_handler(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(entity_id): Path<Uuid>,
    Query(query): Query<EntityRelationsQuery>,
) -> AppResult<Json<EntityRelationsView>> {
    let scope = authorize_scope(&state.db, &auth, query.workspace_id, query.incident_id).await?;
    require_entity(
        &scope,
        entities::find_entity(&state.db, scope.workspace_id, entity_id).await?,
    )?;
    let limit = query.limit.unwrap_or(50);
    if !(1..=MAX_RELATION_LIST).contains(&limit) {
        return Err(AppError::bad_request(format!(
            "limit must be between 1 and {MAX_RELATION_LIST}"
        )));
    }
    let as_of = query.as_of.unwrap_or_else(Utc::now);
    let (items, truncated) =
        entities::entity_relations(&state.db, scope.workspace_id, entity_id, Some(as_of), limit)
            .await?;
    Ok(Json(EntityRelationsView {
        as_of,
        items,
        truncated,
    }))
}

/// `GET /api/v1/entities/{entityId}/subgraph`
pub async fn get_subgraph_handler(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(entity_id): Path<Uuid>,
    Query(query): Query<EntitySubgraphQuery>,
) -> AppResult<Json<entities::SubgraphView>> {
    let as_of = query.as_of.ok_or_else(|| {
        AppError::new(
            StatusCode::BAD_REQUEST,
            "ENTITY_AS_OF_REQUIRED",
            "asOf is required: a subgraph without a time is not an incident-time topology",
        )
    })?;
    let scope = authorize_scope(&state.db, &auth, query.workspace_id, query.incident_id).await?;
    require_entity(
        &scope,
        entities::find_entity(&state.db, scope.workspace_id, entity_id).await?,
    )?;
    if query
        .max_depth
        .is_some_and(|value| !(0..=MAX_DEPTH).contains(&value))
        || query
            .max_nodes
            .is_some_and(|value| !(1..=MAX_NODES).contains(&value))
        || query
            .max_edges
            .is_some_and(|value| !(1..=MAX_EDGES).contains(&value))
    {
        return Err(AppError::bad_request(
            "subgraph bounds must be within maxDepth<=2, maxNodes<=50 and maxEdges<=100",
        ));
    }
    let graph = bounded_subgraph(
        &state.db,
        scope.workspace_id,
        entity_id,
        as_of,
        query.max_depth,
        query.max_nodes,
        query.max_edges,
    )
    .await?;
    Ok(Json(graph))
}

#[derive(Debug, FromRow)]
struct ReadySourceRow {
    plugin_id: String,
    data_endpoint: String,
    instance_id: Uuid,
    version: String,
    generation: i64,
    data_token: String,
}

async fn ready_source_route(
    state: &AppState,
    source_id: Uuid,
    workspace_id: Uuid,
) -> AppResult<ReadySourceRow> {
    let row: Option<ReadySourceRow> = sqlx::query_as(
        "SELECT s.plugin_id, n.data_endpoint, i.id AS instance_id, d.version, d.generation,
                n.data_token
           FROM kernel.telemetry_sources s
           JOIN kernel.plugin_deployments d ON d.plugin_id = s.plugin_id
           JOIN kernel.plugin_instances i ON i.deployment_id = d.id
           JOIN kernel.nodes n ON n.id = i.node_id
          WHERE s.source_id=$1
            AND s.workspace_id=$2
            AND s.state='READY'
            AND d.status='ACTIVE'
            AND i.state='READY'
            AND i.desired_action='START'
            AND n.revoked_at IS NULL
            AND n.status='READY'
            AND n.data_endpoint IS NOT NULL
            AND n.last_seen_at > now() - ($3 || ' seconds')::interval
          ORDER BY i.slot
          LIMIT 1",
    )
    .bind(source_id)
    .bind(workspace_id)
    .bind(state.config.node_stale_seconds)
    .fetch_optional(&state.db)
    .await?;
    let row = row.ok_or_else(|| {
        AppError::new(
            StatusCode::NOT_FOUND,
            "SOURCE_NOT_FOUND",
            "no READY source and plugin instance serve this workspace",
        )
    })?;
    crate::nodes::validate_node_data_endpoint(&state.config, &row.data_endpoint)?;
    Ok(row)
}

async fn plugin_get(
    state: &AppState,
    route: &ReadySourceRow,
    path: &str,
    user_context: &str,
    request_id: &str,
    deadline: Instant,
) -> AppResult<Value> {
    let url = format!(
        "{}/internal/v1/proxy/{}/{}",
        route.data_endpoint.trim_end_matches('/'),
        route.instance_id,
        path.trim_start_matches('/')
    );
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(1));
    let response = state
        .http
        .get(url)
        .bearer_auth(&route.data_token)
        .header("x-opsweave-request-id", request_id)
        .header("x-opsweave-plugin-id", &route.plugin_id)
        .header("x-opsweave-plugin-version", &route.version)
        .header(
            "x-opsweave-activation-revision",
            route.generation.to_string(),
        )
        .header("x-opsweave-user-context", user_context)
        .timeout(remaining)
        .send()
        .await
        .map_err(|_| {
            AppError::unavailable(
                "ENTITY_SOURCE_UNAVAILABLE",
                "the source plugin did not answer the inventory read",
            )
        })?;
    let status = response.status();
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(1));
    let bytes =
        opsweave_http_body_guard::read_bounded(response, SYNC_MAX_RESPONSE_BYTES, Some(remaining))
            .await
            .map_err(|failure| match failure {
                opsweave_http_body_guard::ReadFailure::TooLarge => AppError::unavailable(
                    "ENTITY_SOURCE_RESPONSE_TOO_LARGE",
                    "the source inventory response exceeded the sync bound",
                ),
                other => AppError::unavailable(
                    "ENTITY_SOURCE_UNAVAILABLE",
                    format!("the source response could not be read: {}", other.as_str()),
                ),
            })?;
    let body: Value = serde_json::from_slice(&bytes).map_err(|error| {
        AppError::unavailable(
            "ENTITY_SOURCE_RESPONSE_INVALID",
            format!("the source plugin did not answer JSON: {error}"),
        )
    })?;
    if !status.is_success() {
        let code = body
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("ENTITY_SOURCE_FAILED");
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "ENTITY_SOURCE_FAILED",
            code.to_string(),
        ));
    }
    Ok(body)
}

#[derive(Debug, Deserialize)]
struct InventoryHost {
    #[serde(rename = "hostId")]
    host_id: String,
    name: String,
    available: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InventoryMetric {
    #[serde(rename = "itemId")]
    item_id: String,
    key: String,
    name: Option<String>,
    unit: Option<String>,
    #[serde(rename = "valueType")]
    value_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InventoryResponse<T> {
    outcome: String,
    items: Vec<T>,
    clamped: bool,
}

/// `POST /api/v1/telemetry/sources/{sourceId}/entities/sync`
pub async fn sync_source_entities(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(source_id): Path<Uuid>,
) -> AppResult<Json<SourceSyncResult>> {
    auth.require_operator()?;
    let caller = DataScope::resolve(&state.db, &auth).await?;
    let (workspace_id, plugin_id): (Uuid, String) = sqlx::query_as(
        "SELECT workspace_id, plugin_id FROM kernel.telemetry_sources WHERE source_id=$1",
    )
    .bind(source_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| {
        AppError::new(
            StatusCode::NOT_FOUND,
            "SOURCE_NOT_FOUND",
            "no such telemetry source",
        )
    })?;
    if !caller.may_enter(workspace_id) {
        return Err(crate::workspaces::workspace_not_found());
    }
    if !is_zabbix_source_plugin(&plugin_id) {
        return Err(AppError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "ENTITY_SYNC_UNSUPPORTED_SOURCE",
            "this minimal sync supports the Zabbix host/item inventory capability",
        ));
    }
    let route = ready_source_route(&state, source_id, workspace_id).await?;
    let request_id = Uuid::new_v4().to_string();
    let user_context = crate::capabilities::user_context_token(
        &state,
        &route.plugin_id,
        auth.user_id,
        &auth.role.to_string(),
        vec![workspace_id],
        &request_id,
    )?;
    let deadline = Instant::now() + Duration::from_millis(SYNC_DEADLINE_MS);
    let source_ref = format!("zabbix:{source_id}");
    let hosts_body = plugin_get(
        &state,
        &route,
        &format!("sources/{source_id}/hosts"),
        &user_context,
        &request_id,
        deadline,
    )
    .await?;
    let host_page: InventoryResponse<InventoryHost> =
        serde_json::from_value(hosts_body).map_err(|error| {
            AppError::unavailable(
                "ENTITY_SOURCE_RESPONSE_INVALID",
                format!("the host inventory shape is invalid: {error}"),
            )
        })?;
    if !matches!(host_page.outcome.as_str(), "OK" | "EMPTY" | "PARTIAL") {
        return Err(AppError::new(
            StatusCode::BAD_GATEWAY,
            "ENTITY_SOURCE_FAILED",
            format!("host inventory outcome {}", host_page.outcome),
        ));
    }
    let mut sync_outcome = if host_page.clamped || host_page.outcome == "PARTIAL" {
        "PARTIAL".to_string()
    } else {
        host_page.outcome.clone()
    };
    let mut metric_code = None;
    let host_limit_reached = host_page.items.len() > SYNC_MAX_HOSTS;
    if host_limit_reached {
        sync_outcome = "PARTIAL".to_string();
        metric_code = Some("ENTITY_SYNC_HOST_LIMIT".to_string());
    }
    let hosts_to_map = &host_page.items[..host_page.items.len().min(SYNC_MAX_HOSTS)];
    let observed_at = Utc::now();
    let mut tx = state.db.begin().await?;
    let mut mapped = Vec::<(EntityView, String)>::new();
    for host in hosts_to_map {
        if host.host_id.trim().is_empty() || host.name.trim().is_empty() {
            continue;
        }
        let entity = entities::resolve_entity_tx(
            &mut tx,
            &ResolveEntity {
                workspace_id,
                entity_type: "HOST".into(),
                display_name: host.name.clone(),
                source_ref: source_ref.clone(),
                native_id: host.host_id.clone(),
                attributes: json!({
                    "source": "zabbix",
                    "sourceId": source_id,
                    "hostId": host.host_id,
                    "available": host.available,
                }),
                observed_at: Some(observed_at),
            },
        )
        .await?;
        mapped.push((entity, host.host_id.clone()));
    }
    let mut metric_outcome = (!mapped.is_empty()).then(|| "OK".to_string());
    let mut metrics_mapped = 0i64;
    for (entity, host_id) in &mapped {
        let item_path = format!("sources/{source_id}/items?hostId={host_id}");
        let item_body = plugin_get(
            &state,
            &route,
            &item_path,
            &user_context,
            &request_id,
            deadline,
        )
        .await;
        let item_body = match item_body {
            Ok(body) => body,
            Err(error) => {
                tx.rollback().await?;
                return Err(error);
            }
        };
        let item_page: InventoryResponse<InventoryMetric> = serde_json::from_value(item_body)
            .map_err(|error| {
                AppError::unavailable(
                    "ENTITY_SOURCE_RESPONSE_INVALID",
                    format!("the item inventory shape is invalid: {error}"),
                )
            })?;
        if !matches!(item_page.outcome.as_str(), "OK" | "EMPTY" | "PARTIAL") {
            metric_outcome = Some(item_page.outcome.clone());
            metric_code = Some("ENTITY_SOURCE_ITEM_OUTCOME".to_string());
            sync_outcome = "PARTIAL".to_string();
            continue;
        }
        for item in item_page.items {
            if item.item_id.trim().is_empty() || item.key.trim().is_empty() {
                continue;
            }
            let metric = SourceMetric {
                native_id: item.item_id,
                metric_key: item.key,
                display_name: item.name.unwrap_or_else(|| "metric".to_string()),
                unit: item.unit,
                value_type: item.value_type.unwrap_or_else(|| "UNSUPPORTED".to_string()),
            };
            entities::upsert_metric_binding_tx(&mut tx, workspace_id, entity, &metric, observed_at)
                .await?;
            metrics_mapped += 1;
        }
        if item_page.clamped || item_page.outcome == "PARTIAL" {
            sync_outcome = "PARTIAL".to_string();
        }
    }
    tx.commit().await?;
    Ok(Json(SourceSyncResult {
        source_ref,
        outcome: sync_outcome,
        hosts_seen: host_page.items.len() as i64,
        hosts_mapped: mapped.len() as i64,
        metrics_mapped,
        metric_outcome,
        code: metric_code,
        observed_at,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::AuthUser;
    use crate::entities::{resolve_entity, DeclareRelation, EntityView, ResolveEntity};
    use axum::body::Body;
    use axum::http::Request;
    use axum::routing::get;
    use chrono::Duration as ChronoDuration;
    use opsweave_contracts::Role;
    use sqlx::postgres::PgConnectOptions;
    use sqlx::PgPool;
    use tower::ServiceExt;

    const REQUIRE_DATABASE_ENV: &str = "OPSWEAVE_REQUIRE_TEST_DATABASE";

    fn database_required() -> bool {
        match std::env::var(REQUIRE_DATABASE_ENV) {
            Err(std::env::VarError::NotPresent) => false,
            Ok(value) => matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes"
            ),
            Err(_) => true,
        }
    }

    async fn test_pool() -> Option<PgPool> {
        let url = match std::env::var("OPSWEAVE_TEST_DATABASE_URL") {
            Ok(url) => url,
            Err(std::env::VarError::NotPresent) => {
                if database_required() {
                    panic!(
                        "{REQUIRE_DATABASE_ENV} is set but OPSWEAVE_TEST_DATABASE_URL is unset: \
                         skipping these tests would count as a failure"
                    );
                }
                eprintln!(
                    "skip: OPSWEAVE_TEST_DATABASE_URL is unset and {REQUIRE_DATABASE_ENV} is not 1"
                );
                return None;
            }
            Err(_) => panic!("OPSWEAVE_TEST_DATABASE_URL is not valid UTF-8"),
        };
        let options: PgConnectOptions = url.parse().unwrap_or_else(|error| {
            panic!("OPSWEAVE_TEST_DATABASE_URL is not a PostgreSQL URL: {error}")
        });
        let pool = PgPool::connect_with(options)
            .await
            .unwrap_or_else(|error| panic!("cannot connect to the test database: {error}"));
        crate::db::migrate(&pool)
            .await
            .unwrap_or_else(|error| panic!("the test database rejected the migrations: {error:#}"));
        Some(pool)
    }

    async fn seed_member(pool: &PgPool, workspace: Uuid, role: &str) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.users (id,email,display_name,password_hash,role)
             VALUES ($1,$2,$3,'not-a-real-hash',$4)",
        )
        .bind(id)
        .bind(format!("entity-api-{id}@example.invalid"))
        .bind("entity api test")
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.business_workspace_members (workspace_id,user_id)
             VALUES ($1,$2) ON CONFLICT DO NOTHING",
        )
        .bind(workspace)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    async fn seed_workspace(pool: &PgPool) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.business_workspaces (workspace_id,key,name)
             VALUES ($1,$2,'entity api test workspace')",
        )
        .bind(id)
        .bind(format!("entity-api-{id}"))
        .execute(pool)
        .await
        .unwrap();
        id
    }

    async fn seed_incident(
        pool: &PgPool,
        owner: Uuid,
        workspace: Uuid,
        related: Option<&str>,
        started: DateTime<Utc>,
    ) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.incidents
                 (incident_id,title,severity,status,source,related_entity,started_at,owner,workspace_id)
             VALUES ($1,$2,'MAJOR','OPEN','MANUAL',$3,$4,$5,$6)",
        )
        .bind(id)
        .bind(format!("entity api incident {id}"))
        .bind(related)
        .bind(started)
        .bind(owner)
        .bind(workspace)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    async fn entity(
        pool: &PgPool,
        workspace: Uuid,
        fixture: Uuid,
        kind: &str,
        name: &str,
    ) -> EntityView {
        resolve_entity(
            pool,
            &ResolveEntity {
                workspace_id: workspace,
                entity_type: kind.into(),
                display_name: name.into(),
                source_ref: format!("zabbix:source-{fixture}"),
                native_id: format!("{kind}-{fixture}-{name}"),
                attributes: json!({"fixture": fixture}),
                observed_at: None,
            },
        )
        .await
        .unwrap()
    }

    fn auth(user: Uuid, role: Role) -> AuthUser {
        AuthUser {
            user_id: user,
            email: format!("{user}@example.invalid"),
            display_name: "entity api test".into(),
            role,
            session_id: Uuid::new_v4(),
            csrf_token: "csrf".into(),
            via_cookie: true,
        }
    }

    async fn request(
        state: AppState,
        user: AuthUser,
        method: &str,
        path: &str,
    ) -> (StatusCode, Value) {
        use axum::routing::post;
        let router = axum::Router::new()
            .route("/api/v1/entities", get(list_entities_handler))
            .route("/api/v1/entities/{entity_id}", get(get_entity_handler))
            .route(
                "/api/v1/entities/{entity_id}/relations",
                get(list_relations_handler),
            )
            .route(
                "/api/v1/entities/{entity_id}/subgraph",
                get(get_subgraph_handler),
            )
            .route(
                "/api/v1/telemetry/sources/{source_id}/entities/sync",
                post(sync_source_entities),
            )
            .layer(axum::middleware::from_fn(
                move |mut request: axum::extract::Request, next: axum::middleware::Next| {
                    let user = user.clone();
                    async move {
                        request.extensions_mut().insert(user);
                        next.run(request).await
                    }
                },
            ))
            .with_state(state);
        let response = router
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 256 * 1024)
            .await
            .unwrap();
        let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, body)
    }

    async fn cleanup(pool: &PgPool, users: &[Uuid], fixture: Uuid, workspace: Uuid) {
        let _ = sqlx::query(
            "DELETE FROM kernel.investigation_entities WHERE attributes->>'fixture'=$1",
        )
        .bind(fixture.to_string())
        .execute(pool)
        .await;
        let _ = sqlx::query("DELETE FROM kernel.business_workspaces WHERE workspace_id=$1")
            .bind(workspace)
            .execute(pool)
            .await;
        for user in users {
            let _ = sqlx::query("DELETE FROM kernel.incidents WHERE owner=$1")
                .bind(user)
                .execute(pool)
                .await;
            let _ = sqlx::query("DELETE FROM kernel.users WHERE id=$1")
                .bind(user)
                .execute(pool)
                .await;
        }
    }

    #[tokio::test]
    async fn entity_reads_require_a_scope_and_do_not_allow_id_enumeration() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let workspace = seed_workspace(&pool).await;
        let fixture = Uuid::new_v4();
        let owner = seed_member(&pool, workspace, "operator").await;
        let viewer = seed_member(&pool, workspace, "viewer").await;
        let outsider = {
            let id = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO kernel.users (id,email,display_name,password_hash,role)
                 VALUES ($1,$2,'outsider','not-a-real-hash','viewer')",
            )
            .bind(id)
            .bind(format!("outsider-{id}@example.invalid"))
            .execute(&pool)
            .await
            .unwrap();
            id
        };
        let incident = seed_incident(&pool, owner, workspace, None, Utc::now()).await;
        let host = entity(&pool, workspace, fixture, "HOST", "web-1").await;
        let state = AppState::new(
            crate::config::Config::from_env(),
            pool.clone(),
            vec![9_u8; 32],
        )
        .unwrap();

        let (status, body) = request(
            state.clone(),
            auth(owner, Role::Operator),
            "GET",
            "/api/v1/entities",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "ENTITY_SCOPE_REQUIRED");

        let (status, body) = request(
            state.clone(),
            auth(owner, Role::Operator),
            "GET",
            &format!("/api/v1/entities/{}", host.entity_id),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "ENTITY_SCOPE_REQUIRED");

        let (status, body) = request(
            state.clone(),
            auth(owner, Role::Operator),
            "GET",
            &format!("/api/v1/entities?incidentId={incident}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["items"].as_array().unwrap().len(), 1);
        assert_eq!(body["items"][0]["entityId"], host.entity_id.to_string());

        for path in [
            format!("/api/v1/entities?incidentId={incident}"),
            format!("/api/v1/entities/{}?incidentId={incident}", host.entity_id),
            format!(
                "/api/v1/entities/{}/relations?incidentId={incident}",
                host.entity_id
            ),
        ] {
            let (status, body) =
                request(state.clone(), auth(viewer, Role::Viewer), "GET", &path).await;
            assert_eq!(
                status,
                StatusCode::OK,
                "viewer member should read {path}: {body}"
            );
        }

        for path in [
            format!("/api/v1/entities?incidentId={incident}"),
            format!("/api/v1/entities/{}?incidentId={incident}", host.entity_id),
            format!("/api/v1/entities?workspaceId={workspace}"),
            format!(
                "/api/v1/entities/{}?workspaceId={workspace}",
                host.entity_id
            ),
        ] {
            let (status, body) =
                request(state.clone(), auth(outsider, Role::Viewer), "GET", &path).await;
            assert_eq!(
                status,
                StatusCode::NOT_FOUND,
                "outsider reached {path}: {body}"
            );
        }

        let (status, body) = request(
            state.clone(),
            auth(owner, Role::Operator),
            "GET",
            &format!(
                "/api/v1/entities/{}?workspaceId={workspace}&incidentId={incident}",
                host.entity_id
            ),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "ENTITY_SCOPE_AMBIGUOUS");

        cleanup(&pool, &[owner, viewer, outsider], fixture, workspace).await;
    }

    #[tokio::test]
    async fn same_name_entities_from_two_sources_stay_distinct_and_temporal_queries_are_scoped() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let workspace = seed_workspace(&pool).await;
        let fixture = Uuid::new_v4();
        let owner = seed_member(&pool, workspace, "operator").await;
        let incident = seed_incident(&pool, owner, workspace, None, Utc::now()).await;
        let source_a = format!("zabbix:source-a-{fixture}");
        let source_b = format!("zabbix:source-b-{fixture}");
        let first = resolve_entity(
            &pool,
            &ResolveEntity {
                workspace_id: workspace,
                entity_type: "HOST".into(),
                display_name: "same-name".into(),
                source_ref: source_a,
                native_id: "100".into(),
                attributes: json!({"fixture": fixture, "source": "a"}),
                observed_at: None,
            },
        )
        .await
        .unwrap();
        let second = resolve_entity(
            &pool,
            &ResolveEntity {
                workspace_id: workspace,
                entity_type: "HOST".into(),
                display_name: "same-name".into(),
                source_ref: source_b,
                native_id: "100".into(),
                attributes: json!({"fixture": fixture, "source": "b"}),
                observed_at: None,
            },
        )
        .await
        .unwrap();
        assert_ne!(first.entity_id, second.entity_id);
        let state = AppState::new(
            crate::config::Config::from_env(),
            pool.clone(),
            vec![9_u8; 32],
        )
        .unwrap();
        let (status, body) = request(
            state.clone(),
            auth(owner, Role::Operator),
            "GET",
            &format!("/api/v1/entities?incidentId={incident}&entityType=HOST"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"].as_array().unwrap().len(),
            2,
            "name must not merge sources"
        );
        let (status, first_page) = request(
            state.clone(),
            auth(owner, Role::Operator),
            "GET",
            &format!("/api/v1/entities?incidentId={incident}&entityType=HOST&limit=1"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{first_page}");
        let cursor = first_page["nextCursor"]
            .as_str()
            .expect("a bounded page with two rows has a cursor");
        let (status, second_page) = request(
            state,
            auth(owner, Role::Operator),
            "GET",
            &format!(
                "/api/v1/entities?incidentId={incident}&entityType=HOST&limit=1&cursor={}",
                urlencoding::encode(cursor)
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{second_page}");
        assert_ne!(
            first_page["items"][0]["entityId"], second_page["items"][0]["entityId"],
            "the signed cursor advances without repeating a row"
        );

        let service = entity(&pool, workspace, fixture, "SERVICE", "checkout").await;
        let observed = entity(&pool, workspace, fixture, "HOST", "db").await;
        let incident_at = Utc::now() - ChronoDuration::minutes(5);
        let relation = crate::entities::declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: service.entity_id,
                target_entity_id: first.entity_id,
                relation_kind: "CALLS".into(),
                assertion_kind: "DECLARED".into(),
                valid_from: incident_at - ChronoDuration::hours(1),
                valid_to: None,
                observed_at: incident_at - ChronoDuration::hours(1),
                evidence_ref: None,
                source_ref: "cmdb".into(),
            },
        )
        .await
        .unwrap();
        let late = crate::entities::declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: first.entity_id,
                target_entity_id: observed.entity_id,
                relation_kind: "DEPENDS_ON".into(),
                assertion_kind: "INFERRED".into(),
                valid_from: incident_at + ChronoDuration::hours(1),
                valid_to: None,
                observed_at: incident_at + ChronoDuration::hours(1),
                evidence_ref: None,
                source_ref: "late".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(relation.relation_kind, "CALLS");
        assert_eq!(late.relation_kind, "DEPENDS_ON");
        let graph_path = format!(
            "/api/v1/entities/{}/subgraph?incidentId={}&asOf={}",
            first.entity_id,
            incident,
            urlencoding::encode(&incident_at.to_rfc3339())
        );
        let (status, body) = request(
            AppState::new(
                crate::config::Config::from_env(),
                pool.clone(),
                vec![9_u8; 32],
            )
            .unwrap(),
            auth(owner, Role::Operator),
            "GET",
            &graph_path,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["nodes"].as_array().unwrap().len(),
            2,
            "late edge must not add a node"
        );
        assert_eq!(body["edges"].as_array().unwrap().len(), 1);
        assert!(body["asOf"].as_str().is_some());

        let (status, body) = request(
            AppState::new(
                crate::config::Config::from_env(),
                pool.clone(),
                vec![9_u8; 32],
            )
            .unwrap(),
            auth(owner, Role::Operator),
            "GET",
            &format!(
                "/api/v1/entities/{}/subgraph?incidentId={}",
                first.entity_id, incident
            ),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["code"], "ENTITY_AS_OF_REQUIRED");

        cleanup(&pool, &[owner], fixture, workspace).await;
    }

    #[tokio::test]
    async fn a_relation_created_after_the_incident_does_not_move_the_subgraph_back_in_time() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let workspace = seed_workspace(&pool).await;
        let owner = seed_member(&pool, workspace, "operator").await;
        let incident_at = Utc::now() - ChronoDuration::minutes(10);
        let incident = seed_incident(&pool, owner, workspace, None, incident_at).await;
        let fixture = Uuid::new_v4();
        let service = entity(&pool, workspace, fixture, "SERVICE", "checkout").await;
        let host = entity(&pool, workspace, fixture, "HOST", "web-1").await;
        let db = entity(&pool, workspace, fixture, "HOST", "db-1").await;
        crate::entities::declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: service.entity_id,
                target_entity_id: host.entity_id,
                relation_kind: "RUNS_ON".into(),
                assertion_kind: "DECLARED".into(),
                valid_from: incident_at - ChronoDuration::hours(1),
                valid_to: None,
                observed_at: incident_at - ChronoDuration::hours(1),
                evidence_ref: None,
                source_ref: "cmdb".into(),
            },
        )
        .await
        .unwrap();
        let late = crate::entities::declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: host.entity_id,
                target_entity_id: db.entity_id,
                relation_kind: "DEPENDS_ON".into(),
                assertion_kind: "INFERRED".into(),
                valid_from: incident_at + ChronoDuration::minutes(30),
                valid_to: None,
                observed_at: incident_at + ChronoDuration::minutes(30),
                evidence_ref: None,
                source_ref: "discovered-later".into(),
            },
        )
        .await
        .unwrap();
        let state = AppState::new(
            crate::config::Config::from_env(),
            pool.clone(),
            vec![9_u8; 32],
        )
        .unwrap();
        let query = format!(
            "/api/v1/entities/{}/subgraph?incidentId={}&asOf={}",
            service.entity_id,
            incident,
            urlencoding::encode(&incident_at.to_rfc3339())
        );
        let (status, body) = request(state, auth(owner, Role::Operator), "GET", &query).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["edges"].as_array().unwrap().len(), 1);
        assert_eq!(body["nodes"].as_array().unwrap().len(), 2);
        assert!(body["edges"]
            .as_array()
            .unwrap()
            .iter()
            .all(|edge| edge["relationId"] != late.relation_id.to_string()));

        cleanup(&pool, &[owner], fixture, workspace).await;
    }

    #[tokio::test]
    async fn source_sync_maps_plugin_inventory_to_hosts_and_metric_bindings() {
        use axum::routing::get;

        let Some(pool) = test_pool().await else {
            return;
        };
        let workspace = seed_workspace(&pool).await;
        let owner = seed_member(&pool, workspace, "operator").await;
        let source_id = Uuid::new_v4();
        let node_id = Uuid::new_v4();
        let plugin_id = "opsweave.zabbix-source".to_string();
        let test_tag = Uuid::new_v4().simple().to_string();
        let package_id = Uuid::new_v4();
        let deployment_id = Uuid::new_v4();
        let instance_id = Uuid::new_v4();
        let revision_id = Uuid::new_v4();
        let version = format!("1.0.0-task79-{test_tag}");
        let revision_generation: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(generation), 0) + 1 FROM kernel.activation_revisions",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let plugin = axum::Router::new()
            .route(
                "/internal/v1/proxy/{instance}/sources/{source}/hosts",
                get(|| async {
                    Json(json!({
                        "outcome": "OK",
                        "items": [{"hostId": "10684", "name": "task70-workload", "available": "AVAILABLE"}],
                        "clamped": false,
                        "truncated": 0
                    }))
                }),
            )
            .route(
                "/internal/v1/proxy/{instance}/sources/{source}/items",
                get(|| async {
                    Json(json!({
                        "outcome": "OK",
                        "items": [
                            {"itemId": "50741", "key": "system.cpu.util", "name": "CPU utilisation", "unit": "%", "valueType": "FLOAT"},
                            {"itemId": "50742", "key": "system.uname", "name": "Kernel version", "unit": null, "valueType": "TEXT"}
                        ],
                        "clamped": false,
                        "truncated": 0
                    }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            axum::serve(listener, plugin).await.ok();
        });

        let publisher_id = format!("task79-{test_tag}");
        let previous_active: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM kernel.activation_revisions WHERE plugin_id=$1 AND status='ACTIVE'",
        )
        .bind(&plugin_id)
        .fetch_all(&pool)
        .await
        .unwrap();
        for id in &previous_active {
            sqlx::query("UPDATE kernel.activation_revisions SET status='SUPERSEDED' WHERE id=$1")
                .bind(id)
                .execute(&pool)
                .await
                .unwrap();
        }
        sqlx::query(
            "INSERT INTO kernel.trusted_publishers
               (publisher_id, public_key_hex, fingerprint, trust_state)
             VALUES ($1,'00','fp','TRUSTED')",
        )
        .bind(&publisher_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.telemetry_sources
               (source_id,workspace_id,plugin_id,secret_ref,endpoint,tls_policy,state)
             VALUES ($1,$2,$3,'secretref:zabbix/main','https://zabbix.example.invalid/api_jsonrpc.php','VERIFY','READY')",
        )
        .bind(source_id)
        .bind(workspace)
        .bind(&plugin_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.nodes
               (id,name,control_token_hash,data_token,generation,os,arch,labels,capabilities,
                status,enrolled_at,last_seen_at,data_endpoint)
             VALUES ($1,$2,'x','data-token',1,'linux','amd64','{}'::jsonb,'[]'::jsonb,
                     'READY',now(),now(),$3)",
        )
        .bind(node_id)
        .bind(format!("task79-node-{source_id}"))
        .bind(&endpoint)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_packages
               (package_id,plugin_id,version,schema_version,publisher,manifest,
                artifact_digest,bundle_digest,payload_digest,status,signature_state)
             VALUES ($1,$2,$7,'1.1',$3,'{}'::jsonb,$4,$5,$6,
                     'INSTALLED','VERIFIED')",
        )
        .bind(package_id)
        .bind(&plugin_id)
        .bind(&publisher_id)
        .bind(format!("sha256:{}", Uuid::new_v4().simple()))
        .bind(format!("sha256:{}", Uuid::new_v4().simple()))
        .bind(format!("sha256:{}", Uuid::new_v4().simple()))
        .bind(&version)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_deployments
               (id,plugin_id,package_id,version,desired_replicas,generation,placement,resources,
                status,created_at,updated_at)
             VALUES ($1,$2,$3,$4,1,1,'{}'::jsonb,
                     '{\"cpuMillis\":100,\"memoryMiB\":128}'::jsonb,'ACTIVE',now(),now())",
        )
        .bind(deployment_id)
        .bind(&plugin_id)
        .bind(package_id)
        .bind(&version)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_instances
               (id,deployment_id,node_id,slot,deployment_generation,desired_action,state)
             VALUES ($1,$2,$3,0,1,'START','READY')",
        )
        .bind(instance_id)
        .bind(deployment_id)
        .bind(node_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.activation_revisions
               (id,plugin_id,package_id,version,deployment_id,generation,status,policy_digest,activated_at)
             VALUES ($1,$2,$3,$5,$4,$6,'ACTIVE','d',now())",
        )
        .bind(revision_id)
        .bind(plugin_id)
        .bind(package_id)
        .bind(deployment_id)
        .bind(&version)
        .bind(revision_generation)
        .execute(&pool)
        .await
        .unwrap();

        let mut config = crate::config::Config::from_env();
        config.allow_insecure_node_transport = true;
        let state = AppState::new(config, pool.clone(), vec![9_u8; 32]).unwrap();
        let (status, body) = request(
            state,
            auth(owner, Role::Operator),
            "POST",
            &format!("/api/v1/telemetry/sources/{source_id}/entities/sync"),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["outcome"], "OK");
        assert_eq!(body["hostsMapped"], 1);
        assert_eq!(body["metricsMapped"], 2);

        let entity_id: Uuid = sqlx::query_scalar(
            "SELECT entity_id FROM kernel.investigation_entities
              WHERE workspace_id=$1 AND native_id='10684'",
        )
        .bind(workspace)
        .fetch_one(&pool)
        .await
        .unwrap();
        let entity = entities::find_entity(&pool, workspace, entity_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(entity.display_name, "task70-workload");
        let metrics = entities::list_metric_bindings(&pool, workspace, entity.entity_id)
            .await
            .unwrap();
        assert_eq!(metrics.len(), 2);
        assert!(metrics
            .iter()
            .any(|metric| metric.metric_native_id == "50741" && metric.queryable));
        assert!(metrics
            .iter()
            .any(|metric| metric.metric_native_id == "50742" && !metric.queryable));

        handle.abort();
        let _ = sqlx::query("DELETE FROM kernel.investigation_entities WHERE workspace_id=$1")
            .bind(workspace)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.telemetry_sources WHERE source_id=$1")
            .bind(source_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.activation_revisions WHERE id=$1")
            .bind(revision_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_instances WHERE id=$1")
            .bind(instance_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_deployments WHERE id=$1")
            .bind(deployment_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_packages WHERE package_id=$1")
            .bind(package_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.nodes WHERE id=$1")
            .bind(node_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.trusted_publishers WHERE publisher_id=$1")
            .bind(&publisher_id)
            .execute(&pool)
            .await;
        let _ = sqlx::query(
            "DELETE FROM kernel.investigation_entity_metric_bindings WHERE source_ref=$1",
        )
        .bind(format!("zabbix:{source_id}"))
        .execute(&pool)
        .await;
        for id in &previous_active {
            let _ =
                sqlx::query("UPDATE kernel.activation_revisions SET status='ACTIVE' WHERE id=$1")
                    .bind(id)
                    .execute(&pool)
                    .await;
        }
        cleanup(&pool, &[owner], Uuid::new_v4(), workspace).await;
    }
}
