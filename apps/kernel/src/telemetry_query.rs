//! TASK-63: the bounded telemetry-query contract.
//!
//! This module owns validation, the closed signal-kind vocabulary, the query
//! fingerprint and the atomic budget reservation. It deliberately does NOT own
//! a second Zabbix collector: the transport step calls the existing plugin
//! capability. `execute_metric_query` calls the plugin's existing collect and
//! attestation endpoints; the Kernel never holds the attestation secret.
//!
//! Remaining gap: `evidence` is returned to the tool executor but not yet
//! appended to `kernel.incident_evidence`, so the model does not receive an
//! evidence id. Until that write path exists the tool reports an unlinked
//! observation rather than claiming evidence it does not have.

// The model-facing tool wrapper is TASK-67; the service functions below are
// exercised by their own tests until it lands.
#![allow(dead_code)]

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::state::AppState;

pub const SIGNAL_KINDS: &[&str] = &["METRIC", "LOG", "TRACE", "EVENT", "TOPOLOGY"];
pub const AGGREGATIONS: &[&str] = &["RAW", "AVG", "MIN", "MAX"];
pub const ENTITY_TYPES: &[&str] = &["HOST", "SERVICE", "APPLICATION", "INSTANCE"];
pub const MAX_WINDOW_SECONDS: i64 = 3600;
pub const MIN_WINDOW_SECONDS: i64 = 30;
pub const MAX_SERIES: i32 = 32;
pub const MAX_POINTS: i32 = 2000;
pub const MAX_BYTES: i32 = 262_144;
pub const MAX_METRIC_REFS: usize = 32;
pub const MAX_ENTITY_REFS: usize = 16;
pub const MIN_DEADLINE_MS: i64 = 100;
pub const MAX_DEADLINE_MS: i64 = 30_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityRef {
    pub entity_type: String,
    pub native_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuerySpec {
    pub query_id: Uuid,
    pub investigation_run_id: Uuid,
    pub incident_id: Uuid,
    pub source_ref: Uuid,
    pub signal_kind: String,
    #[serde(default)]
    pub entity_refs: Vec<EntityRef>,
    #[serde(default)]
    pub metric_refs: Vec<String>,
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub aggregation: String,
    pub resolution_seconds: i64,
    pub max_series: i32,
    pub max_points: i32,
    pub max_bytes: i32,
    pub deadline_ms: i64,
    pub purpose: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum QueryOutcome {
    Verified,
    Empty,
    NoData,
    Partial,
    Unknown,
    Unavailable,
    Timeout,
    Unsupported,
    Refused,
    BudgetExhausted,
    NotWired,
}

// The transport wiring lands with the query tool in TASK-65; until then the
// reservation API and its error type are called by tests only.
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryValidation {
    pub outcome: QueryOutcome,
    pub code: Option<String>,
    pub detail: Option<String>,
    pub fingerprint: Option<String>,
}

fn refuse(code: &str, detail: impl Into<String>) -> QueryValidation {
    QueryValidation {
        outcome: QueryOutcome::Refused,
        code: Some(code.to_string()),
        detail: Some(detail.into()),
        fingerprint: None,
    }
}

/// The invocation ledger stores a static code. A validation code is an owned
/// String, so it is mapped back onto the closed set this module can emit; an
/// unknown code becomes `QUERY_REFUSED` rather than being stored verbatim.
pub fn stable_refusal_code(code: Option<&str>) -> &'static str {
    match code {
        Some("QUERY_SIGNAL_INVALID") => "QUERY_SIGNAL_INVALID",
        Some("QUERY_SIGNAL_UNSUPPORTED") => "QUERY_SIGNAL_UNSUPPORTED",
        Some("QUERY_TIME_RANGE_INVALID") => "QUERY_TIME_RANGE_INVALID",
        Some("QUERY_METRIC_REFS_REQUIRED") => "QUERY_METRIC_REFS_REQUIRED",
        Some("QUERY_METRIC_REFS_TOO_MANY") => "QUERY_METRIC_REFS_TOO_MANY",
        Some("QUERY_METRIC_REF_INVALID") => "QUERY_METRIC_REF_INVALID",
        Some("QUERY_ENTITY_REFS_TOO_MANY") => "QUERY_ENTITY_REFS_TOO_MANY",
        Some("QUERY_ENTITY_REF_INVALID") => "QUERY_ENTITY_REF_INVALID",
        Some("QUERY_AGGREGATION_INVALID") => "QUERY_AGGREGATION_INVALID",
        Some("QUERY_RESOLUTION_INVALID") => "QUERY_RESOLUTION_INVALID",
        Some("QUERY_MAX_SERIES_INVALID") => "QUERY_MAX_SERIES_INVALID",
        Some("QUERY_MAX_POINTS_INVALID") => "QUERY_MAX_POINTS_INVALID",
        Some("QUERY_MAX_BYTES_INVALID") => "QUERY_MAX_BYTES_INVALID",
        Some("QUERY_DEADLINE_INVALID") => "QUERY_DEADLINE_INVALID",
        Some("QUERY_PURPOSE_INVALID") => "QUERY_PURPOSE_INVALID",
        _ => "QUERY_REFUSED",
    }
}

pub fn query_fingerprint(spec: &QuerySpec) -> String {
    // Field order is fixed by the struct; the values that decide which bytes are
    // requested are all included. The fingerprint is an idempotency aid, not a
    // permanent dedup key: a re-execution may observe new facts.
    let bytes = serde_json::to_vec(spec).unwrap_or_default();
    let digest = Sha256::digest(bytes);
    format!("sha256:{digest:x}")
}

/// Validate everything the model controls before any authorization or network
/// call. This is deliberately fail-closed: unknown signal kinds are UNSUPPORTED,
/// never silently downgraded to METRIC.
pub fn validate_query_spec(spec: &QuerySpec) -> QueryValidation {
    if !SIGNAL_KINDS.contains(&spec.signal_kind.as_str()) {
        return refuse(
            "QUERY_SIGNAL_INVALID",
            format!(
                "signalKind must be one of {}; got {:?}",
                SIGNAL_KINDS.join(", "),
                spec.signal_kind
            ),
        );
    }
    if spec.signal_kind != "METRIC" {
        return QueryValidation {
            outcome: QueryOutcome::Unsupported,
            code: Some("QUERY_SIGNAL_UNSUPPORTED".to_string()),
            detail: Some(format!(
                "{} is a declared signal kind but has no backend in Phase 11; only METRIC is implemented",
                spec.signal_kind
            )),
            fingerprint: Some(query_fingerprint(spec)),
        };
    }
    if spec.to <= spec.from {
        return refuse("QUERY_TIME_RANGE_INVALID", "to must be after from");
    }
    let window = (spec.to - spec.from).num_seconds();
    if !(MIN_WINDOW_SECONDS..=MAX_WINDOW_SECONDS).contains(&window) {
        return refuse(
            "QUERY_TIME_RANGE_INVALID",
            format!("the requested window is {window}s; it must be between {MIN_WINDOW_SECONDS}s and {MAX_WINDOW_SECONDS}s"),
        );
    }
    if spec.metric_refs.is_empty() {
        return refuse(
            "QUERY_METRIC_REFS_REQUIRED",
            "at least one metricRef is required",
        );
    }
    if spec.metric_refs.len() > MAX_METRIC_REFS {
        return refuse(
            "QUERY_METRIC_REFS_TOO_MANY",
            format!("at most {MAX_METRIC_REFS} metricRefs are allowed"),
        );
    }
    if let Some(bad) = spec
        .metric_refs
        .iter()
        .find(|value| value.is_empty() || value.len() > 64)
    {
        return refuse(
            "QUERY_METRIC_REF_INVALID",
            format!("metricRef {bad:?} must be 1-64 characters"),
        );
    }
    if spec.entity_refs.len() > MAX_ENTITY_REFS {
        return refuse(
            "QUERY_ENTITY_REFS_TOO_MANY",
            format!("at most {MAX_ENTITY_REFS} entityRefs are allowed"),
        );
    }
    if let Some(bad) = spec.entity_refs.iter().find(|entity| {
        !ENTITY_TYPES.contains(&entity.entity_type.as_str()) || entity.native_id.is_empty()
    }) {
        return refuse(
            "QUERY_ENTITY_REF_INVALID",
            format!("entityRef {bad:?} must name a known entityType and a non-empty nativeId"),
        );
    }
    if !AGGREGATIONS.contains(&spec.aggregation.as_str()) {
        return refuse(
            "QUERY_AGGREGATION_INVALID",
            format!("aggregation must be one of {}", AGGREGATIONS.join(", ")),
        );
    }
    if !(1..=3600).contains(&spec.resolution_seconds) {
        return refuse(
            "QUERY_RESOLUTION_INVALID",
            "resolutionSeconds must be between 1 and 3600",
        );
    }
    if spec.max_series < 1 || spec.max_series > MAX_SERIES {
        return refuse(
            "QUERY_MAX_SERIES_INVALID",
            format!("maxSeries must be between 1 and {MAX_SERIES}"),
        );
    }
    if spec.max_points < 1 || spec.max_points > MAX_POINTS {
        return refuse(
            "QUERY_MAX_POINTS_INVALID",
            format!("maxPoints must be between 1 and {MAX_POINTS}"),
        );
    }
    if spec.max_bytes < 1 || spec.max_bytes > MAX_BYTES {
        return refuse(
            "QUERY_MAX_BYTES_INVALID",
            format!("maxBytes must be between 1 and {MAX_BYTES}"),
        );
    }
    if !(MIN_DEADLINE_MS..=MAX_DEADLINE_MS).contains(&spec.deadline_ms) {
        return refuse(
            "QUERY_DEADLINE_INVALID",
            format!("deadlineMs must be between {MIN_DEADLINE_MS} and {MAX_DEADLINE_MS}"),
        );
    }
    let purpose = spec.purpose.trim();
    if purpose.len() < 3 || purpose.len() > 200 {
        return refuse(
            "QUERY_PURPOSE_INVALID",
            "purpose must be 3-200 characters: a query without a question is not an investigation",
        );
    }
    QueryValidation {
        outcome: QueryOutcome::Verified,
        code: None,
        detail: None,
        fingerprint: Some(query_fingerprint(spec)),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryBudgetReservation {
    pub query_id: Uuid,
    pub queries_remaining: i32,
    pub outbound_calls_remaining: i32,
    pub series_remaining: i32,
    pub points_remaining: i32,
    pub bytes_remaining: i32,
}

#[allow(dead_code)]
#[derive(Debug)]
pub enum ReservationError {
    RunNotFound,
    NotRunning,
    BudgetExhausted(&'static str),
    Database(sqlx::Error),
}

/// Reserve before the outbound call. The UPDATE is one statement, so two tool
/// calls in one run cannot both observe the same remaining budget.
#[allow(dead_code)]
pub async fn reserve_query_budget(
    db: &PgPool,
    spec: &QuerySpec,
) -> Result<QueryBudgetReservation, ReservationError> {
    let series = spec.metric_refs.len().min(spec.max_series as usize) as i32;
    let row = sqlx::query_as::<_, (i32, i32, i32, i32, i32, i32)>(
        "UPDATE kernel.investigation_runs
            SET queries_used = queries_used + 1,
                outbound_calls_used = outbound_calls_used + 1,
                query_series_used = query_series_used + $2,
                query_points_used = query_points_used + $3,
                query_bytes_used = query_bytes_used + $4
          WHERE run_id=$1
            AND incident_id=$5
            AND status='RUNNING'
            AND queries_used + 1 <= max_queries
            AND outbound_calls_used + 1 <= max_outbound_calls
            AND query_series_used + $2 <= max_query_series
            AND query_points_used + $3 <= max_query_points
            AND query_bytes_used + $4 <= max_response_bytes
          RETURNING max_queries - queries_used,
                    max_outbound_calls - outbound_calls_used,
                    max_query_series - query_series_used,
                    max_query_points - query_points_used,
                    max_response_bytes - query_bytes_used,
                    max_evidence_bytes - query_evidence_bytes_used",
    )
    .bind(spec.investigation_run_id)
    .bind(series)
    .bind(spec.max_points)
    .bind(spec.max_bytes)
    .bind(spec.incident_id)
    .fetch_optional(db)
    .await
    .map_err(ReservationError::Database)?;
    let Some((
        queries_remaining,
        outbound_calls_remaining,
        series_remaining,
        points_remaining,
        bytes_remaining,
        _evidence_remaining,
    )) = row
    else {
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM kernel.investigation_runs WHERE run_id=$1")
                .bind(spec.investigation_run_id)
                .fetch_optional(db)
                .await
                .map_err(ReservationError::Database)?;
        return match status.as_deref() {
            None => Err(ReservationError::RunNotFound),
            Some("RUNNING") => Err(ReservationError::BudgetExhausted(
                "the run has no query budget left",
            )),
            Some(_) => Err(ReservationError::NotRunning),
        };
    };
    Ok(QueryBudgetReservation {
        query_id: spec.query_id,
        queries_remaining,
        outbound_calls_remaining,
        series_remaining,
        points_remaining,
        bytes_remaining,
    })
}

/// The exact JSON the Zabbix source plugin's `collect` endpoint accepts, bounded
/// by the spec. This is the plugin's existing contract, not a new one.
pub fn plugin_collect_body(spec: &QuerySpec) -> serde_json::Value {
    serde_json::json!({
        "itemIds": spec.metric_refs,
        "window": {
            "from": spec.from.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "to": spec.to.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        },
        "budget": {
            "maxWindowSeconds": (spec.to - spec.from).num_seconds(),
            "maxItems": spec.metric_refs.len().min(spec.max_series as usize),
            "maxSamplesPerItem": spec.max_points,
            "requestTimeoutMs": spec.deadline_ms,
            "maxConcurrency": 2
        }
    })
}

struct PluginRoute {
    data_endpoint: String,
    instance_id: Uuid,
    plugin_id: String,
    version: String,
    generation: i64,
    data_token: String,
}

/// Resolve the READY plugin instance that serves this workspace+source.
///
/// Same predicate as the automation worker: READY instance, live node, matching
/// workspace/source plugin. A source the caller cannot see is a 404, not a 403,
/// so the gateway never confirms that a foreign source id exists.
async fn resolve_source_route(
    state: &AppState,
    workspace_id: Uuid,
    source_ref: Uuid,
) -> AppResult<PluginRoute> {
    type RouteRow = (String, Uuid, String, String, i64, String, String);
    let row: Option<RouteRow> = sqlx::query_as(
        "SELECT n.data_endpoint, i.id, d.plugin_id, d.version, d.generation,
                n.data_token, s.plugin_id
           FROM kernel.telemetry_sources s
           JOIN kernel.plugin_deployments d ON d.plugin_id = s.plugin_id
           JOIN kernel.plugin_instances i ON i.deployment_id = d.id
           JOIN kernel.nodes n ON n.id = i.node_id
          WHERE s.source_id=$3
            AND s.workspace_id=$4
            AND s.state='READY'
            AND d.status='ACTIVE'
            AND i.state='READY'
            AND i.desired_action='START'
            AND n.revoked_at IS NULL
            AND n.status='READY'
            AND n.last_seen_at > now() - ($5 || ' seconds')::interval
          ORDER BY i.slot
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(source_ref)
    .bind(source_ref)
    .bind(workspace_id)
    .bind(state.config.node_stale_seconds)
    .fetch_optional(&state.db)
    .await?;
    let Some((
        data_endpoint,
        instance_id,
        plugin_id,
        version,
        generation,
        data_token,
        source_plugin,
    )) = row
    else {
        return Err(AppError::not_found(
            "no READY telemetry source and plugin instance serve this workspace",
        ));
    };
    if source_plugin != plugin_id {
        return Err(AppError::conflict(
            "QUERY_SOURCE_PLUGIN_MISMATCH",
            "the source and the serving instance disagree about the plugin",
        ));
    }
    crate::nodes::validate_node_data_endpoint(&state.config, &data_endpoint)?;
    Ok(PluginRoute {
        data_endpoint,
        instance_id,
        plugin_id,
        version,
        generation,
        data_token,
    })
}

/// Call the plugin's EXISTING collect + attestation endpoints as the run's user.
///
/// Authorization is the signed user context, which the plugin verifies and which
/// carries the Kernel-read workspace membership. The caller's role must be
/// operator or admin for `telemetry.source.write`; a viewer is refused before an
/// outbound call. The attestation secret never leaves the plugin.
pub async fn execute_metric_query(
    state: &AppState,
    run_id: Uuid,
    incident_id: Uuid,
    scope_user_id: Uuid,
    scope_role: &str,
    scope_workspaces: &[Uuid],
    spec: &QuerySpec,
) -> AppResult<serde_json::Value> {
    if scope_role != "operator" && scope_role != "admin" {
        return Err(AppError::new(
            axum::http::StatusCode::FORBIDDEN,
            "QUERY_FORBIDDEN",
            "a telemetry query requires the operator or admin role",
        ));
    }
    // TASK-76: re-apply the incident read predicate NOW. A run whose caller lost
    // access, or a handover after the run started, must not keep querying.
    let role: opsweave_contracts::Role = scope_role
        .parse()
        .map_err(|_| AppError::forbidden("the investigation account role is not recognised"))?;
    let caller = crate::scope::DataScope::resolve_for(&state.db, scope_user_id, role).await?;
    crate::incidents::incident_status(&state.db, caller.clone(), incident_id).await?;
    let incident_workspace =
        crate::incidents::incident_workspace_for_scope(&state.db, caller, incident_id).await?;
    let source_workspace: Option<Uuid> =
        sqlx::query_scalar("SELECT workspace_id FROM kernel.telemetry_sources WHERE source_id=$1")
            .bind(spec.source_ref)
            .fetch_optional(&state.db)
            .await?;
    let Some(source_workspace) = source_workspace else {
        return Err(AppError::not_found("no such telemetry source"));
    };
    if !scope_workspaces.contains(&source_workspace) {
        return Err(AppError::not_found("no such telemetry source"));
    }
    if source_workspace != incident_workspace {
        return Err(AppError::new(
            axum::http::StatusCode::FORBIDDEN,
            "QUERY_SOURCE_WORKSPACE_MISMATCH",
            "the telemetry source is not in the incident's workspace; general workspace membership does not widen this investigation",
        ));
    }
    let run_incident: Option<Uuid> =
        sqlx::query_scalar("SELECT incident_id FROM kernel.investigation_runs WHERE run_id=$1")
            .bind(run_id)
            .fetch_optional(&state.db)
            .await?;
    if run_incident != Some(incident_id) || spec.incident_id != incident_id {
        return Err(AppError::new(
            axum::http::StatusCode::FORBIDDEN,
            "QUERY_INCIDENT_MISMATCH",
            "the query is not about the incident this run investigates",
        ));
    }

    // TASK-76: entity and metric scope. The deployment's trusted policy names
    // the authorized host for every queryable item; the model's pair is only a
    // request to read one of those bindings.
    let (metric_hosts, source_state): (sqlx::types::Json<serde_json::Value>, String) =
        sqlx::query_as(
            "SELECT automation_metric_hosts, state
               FROM kernel.telemetry_sources WHERE source_id=$1",
        )
        .bind(spec.source_ref)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| AppError::not_found("no such telemetry source"))?;
    if source_state != "READY" {
        return Err(AppError::conflict(
            "QUERY_SOURCE_NOT_READY",
            "the telemetry source is not READY",
        ));
    }
    let bindings = metric_hosts.0.as_object().ok_or_else(|| {
        AppError::internal("telemetry source metric binding is not a JSON object")
    })?;
    for metric in &spec.metric_refs {
        let Some(host) = bindings.get(metric).and_then(serde_json::Value::as_str) else {
            return Err(AppError::new(
                axum::http::StatusCode::FORBIDDEN,
                "QUERY_METRIC_NOT_AUTHORIZED",
                "the metric is not in this source's deployment-owned binding",
            ));
        };
        if spec.entity_refs.is_empty() {
            return Err(AppError::new(
                axum::http::StatusCode::FORBIDDEN,
                "QUERY_ENTITY_REQUIRED",
                "a metric query must name the bound host entity",
            ));
        }
        if spec
            .entity_refs
            .iter()
            .any(|entity| entity.entity_type != "HOST" || entity.native_id.trim() != host)
        {
            return Err(AppError::new(
                axum::http::StatusCode::FORBIDDEN,
                "QUERY_ENTITY_NOT_AUTHORIZED",
                "the requested entity is not the trusted host for this metric",
            ));
        }
    }

    // Reserve ONLY after authorization: a refused query must not spend budget.
    reserve_query_budget(&state.db, spec)
        .await
        .map_err(|error| match error {
            ReservationError::RunNotFound => AppError::not_found("no such investigation run"),
            ReservationError::NotRunning => AppError::conflict(
                "QUERY_RUN_NOT_RUNNING",
                "the investigation is no longer running",
            ),
            ReservationError::BudgetExhausted(reason) => AppError::new(
                axum::http::StatusCode::TOO_MANY_REQUESTS,
                "QUERY_BUDGET_EXHAUSTED",
                reason,
            ),
            ReservationError::Database(error) => AppError::from(error),
        })?;

    // One absolute deadline for the whole effect. Resolve the route and sign the
    // user context before starting the clock, then never grant a step a fresh
    // full timeout: collect, body read and attestation share what is left.
    let route = resolve_source_route(state, source_workspace, spec.source_ref).await?;
    let effect_deadline = std::time::Instant::now()
        + std::time::Duration::from_millis(spec.deadline_ms.clamp(100, 30_000) as u64);
    let request_id = Uuid::new_v4().to_string();
    let user_context = crate::capabilities::user_context_token(
        state,
        &route.plugin_id,
        scope_user_id,
        scope_role,
        scope_workspaces.to_vec(),
        &request_id,
    )?;
    let base = format!(
        "{}/internal/v1/proxy/{}/",
        route.data_endpoint.trim_end_matches('/'),
        route.instance_id
    );
    let collect_url = format!("{base}sources/{}/collect", spec.source_ref);
    let collect_remaining = effect_deadline
        .saturating_duration_since(std::time::Instant::now())
        .max(std::time::Duration::from_millis(1));
    let collected = state
        .http
        .post(&collect_url)
        .bearer_auth(&route.data_token)
        .header("x-opsweave-request-id", &request_id)
        .header("x-opsweave-plugin-id", &route.plugin_id)
        .header("x-opsweave-plugin-version", &route.version)
        .header(
            "x-opsweave-activation-revision",
            route.generation.to_string(),
        )
        .header("x-opsweave-user-context", user_context.clone())
        .json(&plugin_collect_body(spec))
        .timeout(collect_remaining)
        .send()
        .await
        .map_err(|_| {
            AppError::unavailable(
                "QUERY_UPSTREAM_UNAVAILABLE",
                "the telemetry plugin did not answer",
            )
        })?;
    let status = collected.status();
    let body_remaining = effect_deadline
        .saturating_duration_since(std::time::Instant::now())
        .max(std::time::Duration::from_millis(1));
    let bytes = opsweave_http_body_guard::read_bounded(
        collected,
        spec.max_bytes as usize,
        Some(body_remaining),
    )
    .await
    .map_err(|failure| match failure {
        opsweave_http_body_guard::ReadFailure::TooLarge => AppError::new(
            axum::http::StatusCode::PAYLOAD_TOO_LARGE,
            "QUERY_RESPONSE_TOO_LARGE",
            "the plugin response exceeded maxBytes",
        ),
        other => AppError::unavailable(
            "QUERY_UPSTREAM_UNAVAILABLE",
            format!("the plugin response could not be read: {}", other.as_str()),
        ),
    })?;
    let body: serde_json::Value = serde_json::from_slice(&bytes).map_err(|error| {
        AppError::unavailable(
            "QUERY_RESPONSE_INVALID",
            format!("the plugin did not answer JSON: {error}"),
        )
    })?;
    if !status.is_success() {
        let code = body
            .get("code")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("QUERY_UPSTREAM_FAILED");
        return Err(AppError::new(
            axum::http::StatusCode::BAD_GATEWAY,
            "QUERY_UPSTREAM_FAILED",
            code.to_string(),
        ));
    }
    let collection_id = body
        .get("collectionId")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| {
            AppError::unavailable(
                "QUERY_RESPONSE_INVALID",
                "the plugin answered without a collectionId",
            )
        })?;
    if std::time::Instant::now() >= effect_deadline {
        return Err(AppError::unavailable(
            "QUERY_DEADLINE_EXCEEDED",
            "the collection finished after the single query deadline; it was not attested",
        ));
    }
    let outcome = body
        .get("outcome")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("UNKNOWN");
    // A collection that never obtained data cannot be attested. Reporting that
    // outcome is honest; signing it as a measurement would not be.
    if matches!(outcome, "UNAVAILABLE" | "UNKNOWN" | "TIMEOUT") {
        return Ok(serde_json::json!({
            "queryId": spec.query_id,
            "sourceRef": spec.source_ref,
            "outcome": outcome,
            "collectionId": collection_id,
            "evidenceRef": null,
            "payloadDigest": null,
            "detail": "the collection did not obtain a measurement and was not attested"
        }));
    }
    let attest_url = format!("{base}collections/{collection_id}/attestation");
    let attest_remaining = effect_deadline
        .saturating_duration_since(std::time::Instant::now())
        .max(std::time::Duration::from_millis(1));
    let attested = state
        .http
        .post(&attest_url)
        .bearer_auth(&route.data_token)
        .header("x-opsweave-request-id", Uuid::new_v4().to_string())
        .header("x-opsweave-plugin-id", &route.plugin_id)
        .header("x-opsweave-plugin-version", &route.version)
        .header(
            "x-opsweave-activation-revision",
            route.generation.to_string(),
        )
        .header("x-opsweave-user-context", user_context)
        .json(&serde_json::json!({
            "incidentId": incident_id,
            "kind": "METRIC_SNAPSHOT"
        }))
        .timeout(attest_remaining)
        .send()
        .await
        .map_err(|_| {
            AppError::unavailable(
                "QUERY_UPSTREAM_UNAVAILABLE",
                "the telemetry plugin did not answer the attestation call",
            )
        })?;
    let attested_status = attested.status();
    let attested_body_remaining = effect_deadline
        .saturating_duration_since(std::time::Instant::now())
        .max(std::time::Duration::from_millis(1));
    let attested_bytes = opsweave_http_body_guard::read_bounded(
        attested,
        spec.max_bytes as usize,
        Some(attested_body_remaining),
    )
    .await
    .map_err(|_| {
        AppError::unavailable(
            "QUERY_UPSTREAM_UNAVAILABLE",
            "the attestation response could not be read",
        )
    })?;
    let attested_body: serde_json::Value =
        serde_json::from_slice(&attested_bytes).unwrap_or(serde_json::Value::Null);
    if !attested_status.is_success() {
        return Err(AppError::new(
            axum::http::StatusCode::BAD_GATEWAY,
            "QUERY_ATTESTATION_FAILED",
            attested_body
                .get("code")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("the plugin refused to attest the collection")
                .to_string(),
        ));
    }
    if std::time::Instant::now() >= effect_deadline {
        return Err(AppError::unavailable(
            "QUERY_DEADLINE_EXCEEDED",
            "the attestation finished after the single query deadline; no evidence was stored",
        ));
    }
    Ok(serde_json::json!({
        "queryId": spec.query_id,
        "sourceRef": spec.source_ref,
        "collectionId": collection_id,
        "outcome": outcome,
        "evidence": attested_body.get("evidence").cloned().unwrap_or(serde_json::Value::Null),
        "observedAt": body.get("observedAt").cloned().unwrap_or(serde_json::Value::Null),
        "series": body.get("series").cloned().unwrap_or(serde_json::Value::Null)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn spec() -> QuerySpec {
        QuerySpec {
            query_id: Uuid::new_v4(),
            investigation_run_id: Uuid::new_v4(),
            incident_id: Uuid::new_v4(),
            source_ref: Uuid::new_v4(),
            signal_kind: "METRIC".to_string(),
            entity_refs: vec![EntityRef {
                entity_type: "HOST".to_string(),
                native_id: "host-1".to_string(),
            }],
            metric_refs: vec!["item-1".to_string()],
            from: Utc.with_ymd_and_hms(2026, 12, 4, 0, 0, 0).unwrap(),
            to: Utc.with_ymd_and_hms(2026, 12, 4, 0, 5, 0).unwrap(),
            aggregation: "RAW".to_string(),
            resolution_seconds: 60,
            max_series: 4,
            max_points: 100,
            max_bytes: 65536,
            deadline_ms: 2000,
            purpose: "check cpu saturation".to_string(),
        }
    }

    #[test]
    fn a_metric_query_within_bounds_is_verified() {
        let result = validate_query_spec(&spec());
        assert_eq!(result.outcome, QueryOutcome::Verified);
        assert!(result.fingerprint.unwrap().starts_with("sha256:"));
    }

    #[test]
    fn a_non_metric_signal_is_unsupported_not_silently_metric() {
        let mut query = spec();
        query.signal_kind = "LOG".to_string();
        let result = validate_query_spec(&query);
        assert_eq!(result.outcome, QueryOutcome::Unsupported);
        assert_eq!(result.code.as_deref(), Some("QUERY_SIGNAL_UNSUPPORTED"));
    }

    #[test]
    fn a_window_over_one_hour_is_refused() {
        let mut query = spec();
        query.to = query.from + chrono::Duration::seconds(MAX_WINDOW_SECONDS + 1);
        let result = validate_query_spec(&query);
        assert_eq!(result.outcome, QueryOutcome::Refused);
        assert_eq!(result.code.as_deref(), Some("QUERY_TIME_RANGE_INVALID"));
    }

    #[test]
    fn an_empty_metric_list_is_refused() {
        let mut query = spec();
        query.metric_refs.clear();
        let result = validate_query_spec(&query);
        assert_eq!(result.code.as_deref(), Some("QUERY_METRIC_REFS_REQUIRED"));
    }

    #[test]
    fn the_fingerprint_changes_when_the_requested_window_changes() {
        let first = spec();
        let mut second = first.clone();
        second.to = first.to + chrono::Duration::seconds(1);
        assert_ne!(query_fingerprint(&first), query_fingerprint(&second));
    }
}
