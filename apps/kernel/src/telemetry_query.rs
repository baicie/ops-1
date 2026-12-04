//! TASK-63: the bounded telemetry-query contract.
//!
//! This module owns validation, the closed signal-kind vocabulary, the query
//! fingerprint and the atomic budget reservation. It deliberately does NOT own
//! a second Zabbix collector: the transport step calls the existing plugin
//! capability. The transport is not wired yet, so callers get an explicit
//! `TRANSPORT_NOT_WIRED` rather than a fabricated empty result.

// The query tool and plugin transport land in TASK-65; until then these public
// items are exercised by their own tests and the reservation DB test only.
#![allow(dead_code)]

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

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
