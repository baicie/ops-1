//! TASK-63: the bounded telemetry-query contract.
//!
//! This module owns validation, the closed signal-kind vocabulary, the query
//! fingerprint and the atomic budget reservation. It deliberately does NOT own
//! a provider collector: the transport step calls the plugin's generic
//! `telemetry-source-query/v1` endpoint and its attestation endpoint. The Kernel
//! never holds an attestation secret and never learns a provider query language.
//!
//! TASK-78 adds the trusted normalization boundary. A plugin collection is
//! normalized only after the evidence writer has verified its attestation and
//! stored its exact bytes. TASK-85 makes the collection envelope provider-neutral:
//! `telemetry-source-query/v1` carries metricRef/entityRef/point fields, so a
//! Zabbix, Prometheus or future connector does not add a Kernel branch.

// The model-facing tool wrapper is TASK-67; the service functions below are
// exercised by their own tests until it lands.
#![allow(dead_code)]

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::collections::{BTreeMap, HashSet};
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
pub const NORMALIZER_VERSION: &str = "telemetry-query-normalizer/v1";
pub const SUPPORTED_AGGREGATIONS: &[&str] = &["RAW", "AVG", "MIN", "MAX"];
pub const SOURCE_QUERY_SCHEMA_VERSION: &str = "telemetry-source-query/v1";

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
    /// The trusted entity for each metric, taken from the deployment-owned
    /// binding. Not serialized into the model-facing QuerySpec.
    #[serde(skip)]
    pub metric_entities: BTreeMap<String, EntityRef>,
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
    Invalid,
    Unavailable,
    Timeout,
    Unsupported,
    Refused,
    BudgetExhausted,
    NotWired,
}

impl QueryOutcome {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "VERIFIED" | "OK" => Some(Self::Verified),
            "EMPTY" => Some(Self::Empty),
            "NO_DATA" => Some(Self::NoData),
            "PARTIAL" => Some(Self::Partial),
            "UNKNOWN" => Some(Self::Unknown),
            "INVALID" => Some(Self::Invalid),
            "UNAVAILABLE" => Some(Self::Unavailable),
            "TIMEOUT" => Some(Self::Timeout),
            "UNSUPPORTED" => Some(Self::Unsupported),
            "REFUSED" => Some(Self::Refused),
            "BUDGET_EXHAUSTED" => Some(Self::BudgetExhausted),
            "TRANSPORT_NOT_WIRED" | "NOT_WIRED" => Some(Self::NotWired),
            _ => None,
        }
    }

    fn rank(&self) -> u8 {
        match self {
            Self::Verified => 0,
            Self::Empty => 1,
            Self::NoData => 2,
            Self::Partial => 3,
            Self::Unknown => 4,
            Self::Invalid => 5,
            Self::Unsupported => 6,
            Self::Timeout => 7,
            Self::Unavailable => 8,
            Self::Refused => 9,
            Self::BudgetExhausted => 10,
            Self::NotWired => 11,
        }
    }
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
        Some("QUERY_METRIC_REFS_DUPLICATE") => "QUERY_METRIC_REFS_DUPLICATE",
        Some("QUERY_METRIC_REF_INVALID") => "QUERY_METRIC_REF_INVALID",
        Some("QUERY_ENTITY_REFS_TOO_MANY") => "QUERY_ENTITY_REFS_TOO_MANY",
        Some("QUERY_ENTITY_REFS_REQUIRED") => "QUERY_ENTITY_REFS_REQUIRED",
        Some("QUERY_ENTITY_REF_INVALID") => "QUERY_ENTITY_REF_INVALID",
        Some("QUERY_AGGREGATION_INVALID") => "QUERY_AGGREGATION_INVALID",
        Some("QUERY_AGGREGATION_UNSUPPORTED") => "QUERY_AGGREGATION_UNSUPPORTED",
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
    let distinct_metrics: HashSet<&str> = spec.metric_refs.iter().map(String::as_str).collect();
    if distinct_metrics.len() != spec.metric_refs.len() {
        return refuse(
            "QUERY_METRIC_REFS_DUPLICATE",
            "metricRefs must be unique; a repeated metric is one request, not extra budget",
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
    if spec.entity_refs.is_empty() {
        return refuse(
            "QUERY_ENTITY_REFS_REQUIRED",
            "at least one entityRef is required; a metric without an authorised entity has no scope",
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

/// The provider-neutral connector request. A connector resolves each metricRef
/// through its own registered templates; the model never supplies provider query
/// text or label matchers.
pub fn plugin_query_body(spec: &QuerySpec) -> serde_json::Value {
    serde_json::json!({
        "schemaVersion": SOURCE_QUERY_SCHEMA_VERSION,
        "signalKind": "METRIC",
        "queryId": spec.query_id,
        "queryFingerprint": query_fingerprint(spec),
        "entityRefs": spec.entity_refs,
        "metricRefs": spec.metric_refs,
        "window": {
            // Sub-second precision is part of the requested window. Truncating it
            // here makes a connector that faithfully echoes the request appear to
            // report an effective window outside the Kernel's bounds.
            "from": spec.from.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true),
            "to": spec.to.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true),
        },
        "aggregation": spec.aggregation,
        "resolutionSeconds": spec.resolution_seconds,
        "limits": {
            "maxSeries": spec.max_series,
            "maxPoints": spec.max_points,
            "maxBytes": spec.max_bytes,
        },
        "deadlineMs": spec.deadline_ms
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueryBounds {
    pub max_series: i32,
    pub max_points: i32,
    pub max_bytes: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryTimeRange {
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryAggregation {
    pub requested: String,
    pub effective: String,
    pub resolution_seconds: i64,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryLimits {
    pub max_series: i32,
    pub max_points: i32,
    pub max_bytes: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryTruncation {
    pub truncated: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryNormalization {
    pub version: String,
    pub supported_aggregations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryPoint {
    pub observed_at: DateTime<Utc>,
    pub value: Option<f64>,
    pub absence_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuerySeries {
    pub metric_ref: String,
    pub status: String,
    pub entity_ref: Option<EntityRef>,
    pub display_name: Option<String>,
    pub unit: Option<String>,
    pub labels: BTreeMap<String, String>,
    pub outcome: String,
    pub points: Vec<QueryPoint>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryUsage {
    pub queries: i64,
    pub outbound_calls: i64,
    pub series: i64,
    pub points: i64,
    pub bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypedQueryResult {
    pub query_id: Uuid,
    pub source_ref: Uuid,
    pub query_fingerprint: String,
    pub effective_time_range: QueryTimeRange,
    pub effective_limits: QueryLimits,
    pub effective_bounds: QueryBounds,
    pub requested_bounds: QueryBounds,
    pub aggregation: QueryAggregation,
    pub outcome: String,
    pub series: Vec<QuerySeries>,
    pub observations: usize,
    pub warnings: Vec<String>,
    pub truncation: QueryTruncation,
    pub observed_at: DateTime<Utc>,
    pub evidence_ref: Option<Uuid>,
    pub payload_digest: Option<String>,
    pub original_payload_digest: Option<String>,
    pub normalized_payload_digest: Option<String>,
    pub normalizer_version: String,
    pub source_attestation_ref: Option<String>,
    pub evidence_content_status: String,
    pub evidence_verified_trust: String,
    pub normalization: QueryNormalization,
    pub usage: QueryUsage,
}

impl TypedQueryResult {
    pub fn into_model_projection(self) -> Value {
        let verify_summary = serde_json::json!({
            "originalPayloadDigest": self.original_payload_digest,
            "normalizedPayloadDigest": self.normalized_payload_digest,
            "sourceAttestationRef": self.source_attestation_ref,
            "evidenceContentStatus": self.evidence_content_status,
            "evidenceVerifiedTrust": self.evidence_verified_trust,
        });
        let citations_allowed = self.outcome == "VERIFIED"
            && self.evidence_content_status == "STORED"
            && self.evidence_verified_trust == "SOURCE_ATTESTED"
            && self.evidence_ref.is_some();
        let series: Vec<Value> = if citations_allowed {
            self.series
                .iter()
                .filter(|series| series.status == "OBSERVED")
                .map(|series| {
                    serde_json::json!({
                        "metricRef": series.metric_ref,
                        "status": series.status,
                        "entityRef": series.entity_ref,
                        "displayName": series.display_name,
                        "unit": series.unit,
                        "labels": series.labels,
                        "outcome": series.outcome,
                        "points": series.points,
                        "detail": series.detail,
                    })
                })
                .collect()
        } else {
            Vec::new()
        };
        serde_json::json!({
            "queryId": self.query_id,
            "sourceRef": self.source_ref,
            "queryFingerprint": self.query_fingerprint,
            "outcome": self.outcome,
            "effectiveTimeRange": self.effective_time_range,
            "effectiveLimits": self.effective_limits,
            "aggregation": self.aggregation,
            "evidenceRef": self.evidence_ref,
            "verification": verify_summary,
            "normalizerVersion": self.normalizer_version,
            "observations": self.observations,
            "warnings": self.warnings,
            "truncation": self.truncation,
            "series": series,
            "usage": self.usage,
            "citationPolicy": if citations_allowed {
                "CITE_THE_EVIDENCE_REF_ONLY"
            } else {
                "DO_NOT_CITE_UNVERIFIED_TELEMETRY"
            }
        })
    }
}

#[derive(Debug, Clone)]
pub struct VerifiedCollection<'a> {
    pub spec: &'a QuerySpec,
    pub collection: Value,
    pub original_payload_digest: String,
    pub evidence_ref: Uuid,
    pub evidence_content_status: String,
    pub evidence_verified_trust: String,
    pub source_attestation_ref: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NormalizationFailure {
    pub code: &'static str,
    pub detail: String,
}

impl NormalizationFailure {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }
}

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a Value, NormalizationFailure> {
    value.get(name).ok_or_else(|| {
        NormalizationFailure::new("QUERY_NORMALIZE_SHAPE", format!("missing {name}"))
    })
}

fn string_field(value: &Value, name: &str) -> Result<String, NormalizationFailure> {
    field(value, name)?
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| {
            NormalizationFailure::new("QUERY_NORMALIZE_SHAPE", format!("{name} must be a string"))
        })
}

fn optional_string(value: &Value, name: &str) -> Result<Option<String>, NormalizationFailure> {
    match value.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(NormalizationFailure::new(
            "QUERY_NORMALIZE_SHAPE",
            format!("{name} must be a string or null"),
        )),
    }
}

fn timestamp(value: &Value, name: &str) -> Result<DateTime<Utc>, NormalizationFailure> {
    let raw = string_field(value, name)?;
    DateTime::parse_from_rfc3339(&raw)
        .map(|value| value.with_timezone(&Utc))
        .map_err(|_| {
            NormalizationFailure::new(
                "QUERY_NORMALIZE_TIMESTAMP",
                format!("{name} is not an RFC 3339 instant"),
            )
        })
}

fn optional_object<'a>(
    value: &'a Value,
    name: &str,
) -> Result<Option<&'a Value>, NormalizationFailure> {
    match value.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value @ Value::Object(_)) => Ok(Some(value)),
        Some(_) => Err(NormalizationFailure::new(
            "QUERY_NORMALIZE_SHAPE",
            format!("{name} must be an object or null"),
        )),
    }
}

fn canonical_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, value)| (key.clone(), canonical_json(value)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(canonical_json).collect()),
        other => other.clone(),
    }
}

fn digest_hex(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn normalize_outcome(value: &str) -> Option<&'static str> {
    match value {
        "OK" | "VERIFIED" => Some("VERIFIED"),
        "EMPTY" => Some("EMPTY"),
        "NO_DATA" => Some("NO_DATA"),
        "PARTIAL" => Some("PARTIAL"),
        "UNKNOWN" => Some("UNKNOWN"),
        "INVALID" => Some("INVALID"),
        "UNAVAILABLE" => Some("UNAVAILABLE"),
        "TIMEOUT" => Some("TIMEOUT"),
        "UNSUPPORTED" => Some("UNSUPPORTED"),
        _ => None,
    }
}

fn outcome_rank(value: &str) -> u8 {
    QueryOutcome::parse(value)
        .map(|outcome| outcome.rank())
        .unwrap_or(9)
}

fn more_severe_outcome<'a>(left: &'a str, right: &'a str) -> &'a str {
    if outcome_rank(left) >= outcome_rank(right) {
        left
    } else {
        right
    }
}

fn is_known_unit(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 40
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "%/_-∞μ°²³.".contains(character))
}

fn parse_point(
    sample: &Value,
    window: &QueryTimeRange,
    normalizer_warnings: &mut Vec<String>,
) -> Result<QueryPoint, NormalizationFailure> {
    let observed_at = timestamp(sample, "observedAt")?;
    if observed_at < window.from || observed_at > window.to {
        return Err(NormalizationFailure::new(
            "QUERY_SAMPLE_OUT_OF_WINDOW",
            format!(
                "sample at {observed_at} is outside the requested window {}..{}",
                window.from, window.to
            ),
        ));
    }
    let absence_reason = optional_string(sample, "absenceReason")?;
    let value = match sample.get("value") {
        Some(Value::Number(number)) => match number.as_f64() {
            Some(value) if value.is_finite() => Some(value),
            _ => {
                return Err(NormalizationFailure::new(
                    "QUERY_SAMPLE_NOT_FINITE",
                    "a sample value must be a finite JSON number",
                ))
            }
        },
        Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let parsed = raw.parse::<f64>().map_err(|_| {
                NormalizationFailure::new(
                    "QUERY_SAMPLE_NOT_NUMERIC",
                    "a string-valued sample that is not a finite number is not a measurement",
                )
            })?;
            if !parsed.is_finite() {
                return Err(NormalizationFailure::new(
                    "QUERY_SAMPLE_NOT_FINITE",
                    "NaN and infinity are not observations",
                ));
            }
            Some(parsed)
        }
        Some(_) => {
            return Err(NormalizationFailure::new(
                "QUERY_SAMPLE_NOT_NUMERIC",
                "a sample value must be a number or null",
            ))
        }
        None => {
            return Err(NormalizationFailure::new(
                "QUERY_SAMPLE_NOT_NUMERIC",
                "a sample without a value is not an observation",
            ))
        }
    };
    match (value, absence_reason.as_deref()) {
        (Some(_), Some(_)) => Err(NormalizationFailure::new(
            "QUERY_SAMPLE_ABSENCE_ON_NUMBER",
            "a numeric sample cannot carry an absenceReason",
        )),
        (None, None) => Err(NormalizationFailure::new(
            "QUERY_SAMPLE_ABSENCE_UNEXPLAINED",
            "a null sample must carry an absenceReason",
        )),
        (None, Some(reason)) if reason.trim().is_empty() || reason.chars().count() > 80 => {
            Err(NormalizationFailure::new(
                "QUERY_SAMPLE_ABSENCE_INVALID",
                "absenceReason must be 1-80 characters",
            ))
        }
        _ => {
            if value.is_none() {
                normalizer_warnings.push(format!(
                    "a sample at {observed_at} carries no observation ({})",
                    absence_reason.as_deref().unwrap_or("unknown")
                ));
            }
            Ok(QueryPoint {
                observed_at,
                value,
                absence_reason,
            })
        }
    }
}

pub fn normalize_verified_collection(
    verified: VerifiedCollection<'_>,
) -> Result<TypedQueryResult, NormalizationFailure> {
    let spec = verified.spec;
    if !verified.collection.is_object() {
        return Err(NormalizationFailure::new(
            "QUERY_NORMALIZE_SHAPE",
            "collection is not an object",
        ));
    }

    let collection_outcome_raw = string_field(&verified.collection, "outcome")?;
    if !verified.original_payload_digest.starts_with("sha256:")
        || verified.original_payload_digest.len() != 71
        || !verified.original_payload_digest[7..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(NormalizationFailure::new(
            "QUERY_ORIGINAL_DIGEST_MISSING",
            "the verified collection has no valid original payload digest",
        ));
    }
    if let Some(claimed) = verified
        .collection
        .get("contentRef")
        .and_then(Value::as_str)
    {
        if claimed != verified.original_payload_digest {
            return Err(NormalizationFailure::new(
                "QUERY_ORIGINAL_DIGEST_MISMATCH",
                "the verified collection's contentRef does not match the stored evidence digest",
            ));
        }
    }
    let mut collection_outcome = normalize_outcome(&collection_outcome_raw).ok_or_else(|| {
        NormalizationFailure::new(
            "QUERY_NORMALIZE_OUTCOME",
            format!("unknown collection outcome {collection_outcome_raw:?}"),
        )
    })?;
    let observed_at = timestamp(&verified.collection, "observedAt")?;
    let source_query_schema = string_field(&verified.collection, "schemaVersion")?;
    if source_query_schema != SOURCE_QUERY_SCHEMA_VERSION {
        return Err(NormalizationFailure::new(
            "QUERY_SOURCE_SCHEMA_UNSUPPORTED",
            format!("the verified collection uses unknown source schema {source_query_schema:?}"),
        ));
    }
    // The signed collection must prove which Kernel query produced it. A
    // connector that omits or changes either identity cannot be treated as the
    // result of this request, even if its signature is otherwise valid.
    match verified.collection.get("queryId") {
        Some(value) if value.as_str() == Some(spec.query_id.to_string().as_str()) => {}
        Some(value) => {
            return Err(NormalizationFailure::new(
                "QUERY_IDENTITY_MISMATCH",
                format!(
                    "the connector returned queryId {value}, but this request is {}",
                    spec.query_id
                ),
            ))
        }
        None => {
            return Err(NormalizationFailure::new(
                "QUERY_IDENTITY_MISSING",
                "the verified collection has no queryId binding",
            ))
        }
    }
    let expected_fingerprint = query_fingerprint(spec);
    match verified.collection.get("queryFingerprint") {
        Some(value) if value.as_str() == Some(expected_fingerprint.as_str()) => {}
        Some(value) => {
            return Err(NormalizationFailure::new(
                "QUERY_FINGERPRINT_MISMATCH",
                format!(
                    "the connector returned queryFingerprint {value}, but this request is {expected_fingerprint}"
                ),
            ))
        }
        None => {
            return Err(NormalizationFailure::new(
                "QUERY_FINGERPRINT_MISSING",
                "the verified collection has no queryFingerprint binding",
            ))
        }
    }
    let mut provenance_connector = None;
    let mut provenance_template_version = None;
    if let Some(provenance) = optional_object(&verified.collection, "provenance")? {
        provenance_connector = optional_string(provenance, "connectorId")?;
        provenance_template_version = optional_string(provenance, "queryTemplateVersion")?;
    }
    let mut effective_range = QueryTimeRange {
        from: spec.from,
        to: spec.to,
    };
    if let Some(range) = optional_object(&verified.collection, "effectiveTimeRange")? {
        effective_range = QueryTimeRange {
            from: timestamp(range, "from")?,
            to: timestamp(range, "to")?,
        };
        if effective_range.from < spec.from || effective_range.to > spec.to {
            return Err(NormalizationFailure::new(
                "QUERY_EFFECTIVE_WINDOW_INVALID",
                "the connector reported an effective window outside the requested bounds",
            ));
        }
    }

    let series_value = field(&verified.collection, "series")?
        .as_array()
        .ok_or_else(|| {
            NormalizationFailure::new("QUERY_NORMALIZE_SHAPE", "series must be an array")
        })?;
    let mut warnings = Vec::new();
    let mut truncation_reasons = Vec::new();
    if effective_range.from > spec.from || effective_range.to < spec.to {
        collection_outcome = more_severe_outcome(collection_outcome, "PARTIAL");
        truncation_reasons.push(
            "the connector reported an effective window narrower than the request".to_string(),
        );
    }
    if spec.metric_refs.iter().any(|metric| {
        !series_value
            .iter()
            .any(|row| row.get("metricRef").and_then(Value::as_str) == Some(metric.as_str()))
    }) {
        collection_outcome = more_severe_outcome(collection_outcome, "PARTIAL");
        warnings.push(
            "the source did not return every requested metric; this result is partial".to_string(),
        );
    }
    let requested_metrics: HashSet<&str> = spec.metric_refs.iter().map(String::as_str).collect();
    let expected_entities: HashSet<(&str, &str)> = spec
        .entity_refs
        .iter()
        .map(|entity| (entity.entity_type.as_str(), entity.native_id.as_str()))
        .collect();
    let mut seen_series = HashSet::new();
    let mut series = Vec::with_capacity(series_value.len());
    let mut observations = 0usize;
    let mut total_points = 0usize;

    let mut series_truncated = false;
    for raw_series in series_value {
        if series.len() >= spec.max_series as usize {
            series_truncated = true;
            truncation_reasons.push(format!(
                "maxSeries {} stopped before every source series was returned",
                spec.max_series
            ));
            break;
        }
        let metric_ref = string_field(raw_series, "metricRef")?;
        if !requested_metrics.contains(metric_ref.as_str()) {
            return Err(NormalizationFailure::new(
                "QUERY_SERIES_NOT_REQUESTED",
                format!("the source returned an unrequested metric {metric_ref:?}"),
            ));
        }
        let raw_outcome = string_field(raw_series, "outcome")?;
        let mut series_outcome = normalize_outcome(&raw_outcome).ok_or_else(|| {
            NormalizationFailure::new(
                "QUERY_NORMALIZE_OUTCOME",
                format!("unknown series outcome {raw_outcome:?}"),
            )
        })?;

        let source_entity = match raw_series.get("entityRef") {
            None | Some(Value::Null) => None,
            Some(value @ Value::Object(_)) => {
                let entity_type = string_field(value, "entityType")?;
                let native_id = string_field(value, "nativeId")?;
                if !ENTITY_TYPES.contains(&entity_type.as_str()) || native_id.trim().is_empty() {
                    return Err(NormalizationFailure::new(
                        "QUERY_SERIES_ENTITY_INVALID",
                        format!("metric {metric_ref:?} returned an invalid entityRef"),
                    ));
                }
                Some(EntityRef {
                    entity_type,
                    native_id,
                })
            }
            Some(_) => {
                return Err(NormalizationFailure::new(
                    "QUERY_SERIES_ENTITY_INVALID",
                    format!("metric {metric_ref:?} returned a non-object entityRef"),
                ))
            }
        };
        if let Some(entity) = source_entity.as_ref() {
            if !entity_refs_contain(&expected_entities, entity) {
                return Err(NormalizationFailure::new(
                    "QUERY_SERIES_WRONG_ENTITY",
                    format!(
                        "the source returned metric {metric_ref:?} for an unrequested entity {}/{}",
                        entity.entity_type, entity.native_id
                    ),
                ));
            }
        }
        let entity_ref = spec
            .metric_entities
            .get(&metric_ref)
            .cloned()
            .or(source_entity);
        if spec.metric_entities.contains_key(&metric_ref)
            && raw_series.get("entityRef").is_none_or(Value::is_null)
        {
            warnings.push(format!(
                "metric {metric_ref} did not identify its entity in the source response; the trusted binding supplied it"
            ));
        }
        let entity_identity = entity_ref
            .as_ref()
            .map(|entity| format!("{}:{}", entity.entity_type, entity.native_id))
            .unwrap_or_default();
        let unit = optional_string(raw_series, "unit")?;
        if let Some(unit) = unit.as_deref() {
            if !is_known_unit(unit) {
                warnings.push(format!("unknown unit {unit:?} on metric {metric_ref}"));
            }
        }

        let mut labels = BTreeMap::new();
        if let Some(raw_labels) = optional_object(raw_series, "labels")? {
            for (key, value) in raw_labels.as_object().into_iter().flatten() {
                if key.chars().count() > 100 {
                    return Err(NormalizationFailure::new(
                        "QUERY_LABEL_INVALID",
                        "a label name is longer than 100 characters",
                    ));
                }
                let text = match value {
                    Value::String(value) => value.clone(),
                    Value::Null => "null".to_string(),
                    other => other.to_string(),
                };
                if text.chars().count() > 300 {
                    return Err(NormalizationFailure::new(
                        "QUERY_LABEL_INVALID",
                        "a label value is longer than 300 characters",
                    ));
                }
                labels.insert(key.clone(), text);
            }
            if labels.len() > 32 {
                return Err(NormalizationFailure::new(
                    "QUERY_LABEL_INVALID",
                    "a series has more than 32 labels",
                ));
            }
        }
        let label_identity = labels
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join("\u{1f}");
        if !seen_series.insert((metric_ref.clone(), entity_identity, label_identity)) {
            return Err(NormalizationFailure::new(
                "QUERY_DUPLICATE_SERIES",
                format!("series {metric_ref:?} was returned more than once with the same identity"),
            ));
        }

        let raw_samples = field(raw_series, "points")?.as_array().ok_or_else(|| {
            NormalizationFailure::new("QUERY_NORMALIZE_SHAPE", "points must be an array")
        })?;
        let mut points = Vec::with_capacity(raw_samples.len());
        let mut seen_timestamps = HashSet::new();
        let mut numeric_points = 0usize;
        let mut limited = false;
        for sample in raw_samples {
            if total_points.saturating_add(points.len()) >= spec.max_points as usize {
                limited = true;
                truncation_reasons.push(format!(
                    "maxPoints {} stopped before every source sample was returned",
                    spec.max_points
                ));
                series_outcome = more_severe_outcome(series_outcome, "PARTIAL");
                break;
            }
            let point = parse_point(
                sample,
                &QueryTimeRange {
                    from: spec.from,
                    to: spec.to,
                },
                &mut warnings,
            )?;
            if !seen_timestamps.insert(point.observed_at) {
                return Err(NormalizationFailure::new(
                    "QUERY_DUPLICATE_TIMESTAMP",
                    format!(
                        "series {metric_ref:?} has more than one observation at {}",
                        point.observed_at
                    ),
                ));
            }
            if point.value.is_some() {
                numeric_points += 1;
            }
            points.push(point);
        }
        total_points = total_points.saturating_add(points.len());
        observations = observations.saturating_add(numeric_points);
        if limited {
            series_outcome = more_severe_outcome(series_outcome, "PARTIAL");
        }

        if raw_series.get("clamped").and_then(Value::as_bool) == Some(true) {
            series_outcome = more_severe_outcome(series_outcome, "PARTIAL");
            truncation_reasons.push(format!("series {metric_ref} reported clamped samples"));
        }
        if numeric_points == 0 {
            match series_outcome {
                "VERIFIED" | "EMPTY" => {
                    series_outcome = if series_outcome == "EMPTY" {
                        "EMPTY"
                    } else {
                        "NO_DATA"
                    };
                }
                _ => {}
            }
        }

        collection_outcome = more_severe_outcome(collection_outcome, series_outcome);
        series.push(QuerySeries {
            metric_ref,
            status: if numeric_points > 0 {
                "OBSERVED".to_string()
            } else {
                "ABSENT".to_string()
            },
            entity_ref,
            display_name: optional_string(raw_series, "displayName")?,
            unit,
            labels,
            outcome: series_outcome.to_string(),
            points,
            detail: optional_string(raw_series, "detail")?,
        });
    }

    if series_truncated {
        collection_outcome = more_severe_outcome(collection_outcome, "PARTIAL");
    }
    let declared_truncation = optional_object(&verified.collection, "truncation")?;
    if declared_truncation
        .and_then(|value| value.get("truncated"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        collection_outcome = more_severe_outcome(collection_outcome, "PARTIAL");
        if let Some(reason) = declared_truncation
            .and_then(|value| value.get("reason"))
            .and_then(Value::as_str)
        {
            truncation_reasons.push(reason.to_string());
        }
    }
    for warning in verified
        .collection
        .get("warnings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        warnings.push(warning.to_string());
    }
    if observations == 0 && collection_outcome == "VERIFIED" {
        collection_outcome = "NO_DATA";
    }

    let effective_aggregation = optional_string(&verified.collection, "effectiveAggregation")?
        .unwrap_or_else(|| spec.aggregation.clone());
    if effective_aggregation != "UNSUPPORTED" && effective_aggregation != spec.aggregation {
        return Err(NormalizationFailure::new(
            "QUERY_AGGREGATION_MISMATCH",
            format!(
                "the connector reports effective aggregation {effective_aggregation}, but the request was {}",
                spec.aggregation
            ),
        ));
    }
    if !AGGREGATIONS.contains(&effective_aggregation.as_str())
        && effective_aggregation != "UNSUPPORTED"
    {
        return Err(NormalizationFailure::new(
            "QUERY_AGGREGATION_INVALID",
            format!(
                "the connector reported an unknown effective aggregation {effective_aggregation}"
            ),
        ));
    }
    if effective_aggregation == "UNSUPPORTED" {
        collection_outcome = more_severe_outcome(collection_outcome, "UNSUPPORTED");
    }
    let effective_resolution = match verified.collection.get("effectiveResolutionSeconds") {
        None | Some(Value::Null) => spec.resolution_seconds,
        Some(value) => value
            .as_i64()
            .filter(|seconds| (1..=3600).contains(seconds))
            .ok_or_else(|| {
                NormalizationFailure::new(
                    "QUERY_RESOLUTION_INVALID",
                    "effectiveResolutionSeconds must be between 1 and 3600",
                )
            })?,
    };
    let aggregation_detail = if effective_aggregation == "UNSUPPORTED" {
        "the connector did not execute the requested aggregation; raw samples are not relabelled"
    } else {
        "the source connector executed this aggregation at the reported resolution"
    };
    let normalized_core = serde_json::json!({
        "series": series,
        "observations": observations,
        "effectiveTimeRange": effective_range,
        "aggregation": {
            "requested": spec.aggregation,
            "effective": effective_aggregation,
            "resolutionSeconds": effective_resolution,
            "detail": aggregation_detail
        }
    });
    if total_points == 0 && !series.is_empty() {
        warnings.push("the source returned series with no points".to_string());
    }
    let bounds = QueryBounds {
        max_series: spec.max_series,
        max_points: spec.max_points,
        max_bytes: spec.max_bytes,
    };
    let series_count = series.len() as i64;
    let mut result = TypedQueryResult {
        query_id: spec.query_id,
        source_ref: spec.source_ref,
        query_fingerprint: query_fingerprint(spec),
        effective_time_range: effective_range,
        effective_limits: QueryLimits {
            max_series: spec.max_series,
            max_points: spec.max_points,
            max_bytes: spec.max_bytes,
        },
        effective_bounds: bounds.clone(),
        requested_bounds: bounds,
        aggregation: QueryAggregation {
            requested: spec.aggregation.clone(),
            effective: effective_aggregation.to_string(),
            resolution_seconds: effective_resolution,
            detail: Some(aggregation_detail.to_string()),
        },
        outcome: collection_outcome.to_string(),
        series,
        observations,
        warnings,
        truncation: QueryTruncation {
            truncated: !truncation_reasons.is_empty(),
            reason: if truncation_reasons.is_empty() {
                None
            } else {
                Some(truncation_reasons.join("; "))
            },
        },
        observed_at,
        evidence_ref: Some(verified.evidence_ref),
        payload_digest: Some(verified.original_payload_digest.clone()),
        original_payload_digest: Some(verified.original_payload_digest),
        normalized_payload_digest: None,
        normalizer_version: NORMALIZER_VERSION.to_string(),
        source_attestation_ref: verified.source_attestation_ref,
        evidence_content_status: verified.evidence_content_status,
        evidence_verified_trust: verified.evidence_verified_trust,
        normalization: QueryNormalization {
            version: NORMALIZER_VERSION.to_string(),
            supported_aggregations: SUPPORTED_AGGREGATIONS
                .iter()
                .map(|value| value.to_string())
                .collect(),
        },
        usage: QueryUsage {
            queries: 1,
            outbound_calls: 2,
            series: series_count,
            points: total_points as i64,
            bytes: 0,
        },
    };
    if let Some(connector) = provenance_connector.as_deref() {
        result.warnings.push(format!(
            "source connector {connector} produced this collection{}",
            provenance_template_version
                .as_deref()
                .map(|version| format!(" using query template version {version}"))
                .unwrap_or_default()
        ));
    }
    result.usage.bytes = serde_json::to_vec(&canonical_json(&normalized_core))
        .map(|bytes| bytes.len().min(i64::MAX as usize) as i64)
        .unwrap_or_default();
    let normalized_bytes = serde_json::to_vec(&canonical_json(&serde_json::json!({
        "outcome": result.outcome,
        "series": result.series,
        "observations": result.observations,
        "warnings": result.warnings,
        "truncation": result.truncation,
        "effectiveTimeRange": result.effective_time_range,
        "effectiveLimits": result.effective_limits,
        "aggregation": result.aggregation,
        "observedAt": result.observed_at,
    })))
    .map_err(|error| NormalizationFailure::new("QUERY_NORMALIZE_SHAPE", error.to_string()))?;
    result.normalized_payload_digest = Some(digest_hex(&normalized_bytes));
    let serialized = serde_json::to_vec(&result)
        .map_err(|error| NormalizationFailure::new("QUERY_NORMALIZE_SHAPE", error.to_string()))?;
    if serialized.len() > spec.max_bytes as usize {
        return Err(NormalizationFailure::new(
            "QUERY_RESULT_TOO_LARGE",
            format!(
                "the normalized result is {} bytes, above maxBytes {}",
                serialized.len(),
                spec.max_bytes
            ),
        ));
    }
    Ok(result)
}

fn entity_refs_contain(expected: &HashSet<(&str, &str)>, entity: &EntityRef) -> bool {
    expected.is_empty()
        || expected.iter().any(|(entity_type, native_id)| {
            *entity_type == entity.entity_type && *native_id == entity.native_id
        })
}

pub fn unverified_query_result(spec: &QuerySpec, collection: Option<&Value>) -> Value {
    let outcome = collection
        .and_then(|collection| collection.get("outcome"))
        .and_then(Value::as_str)
        .and_then(normalize_outcome)
        .unwrap_or("NO_DATA");
    let observed_at = collection
        .and_then(|collection| collection.get("observedAt"))
        .and_then(Value::as_str)
        .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
        .map(|value| value.with_timezone(&Utc))
        .unwrap_or_else(Utc::now);
    let raw_series = collection
        .and_then(|collection| collection.get("series"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let series: Vec<Value> = raw_series
        .iter()
        .take(spec.max_series.max(0) as usize)
        .filter_map(|row| {
            let metric_ref = row.get("metricRef").and_then(Value::as_str)?;
            Some(serde_json::json!({
                "metricRef": metric_ref,
                "status": "NOT_VERIFIED",
                "entityRef": spec
                    .metric_entities
                    .get(metric_ref)
                    .map(|entity| serde_json::to_value(entity).unwrap_or(Value::Null)),
                "displayName": row.get("displayName").cloned().unwrap_or(Value::Null),
                "unit": row.get("unit").cloned().unwrap_or(Value::Null),
                "labels": row.get("labels").cloned().unwrap_or_else(|| serde_json::json!({})),
                "outcome": row
                    .get("outcome")
                    .and_then(Value::as_str)
                    .and_then(normalize_outcome)
                    .unwrap_or(outcome),
                "points": [],
                "detail": row.get("detail").cloned().unwrap_or(Value::Null),
            }))
        })
        .collect();
    let bounds = QueryBounds {
        max_series: spec.max_series,
        max_points: spec.max_points,
        max_bytes: spec.max_bytes,
    };
    serde_json::json!({
        "queryId": spec.query_id,
        "sourceRef": spec.source_ref,
        "queryFingerprint": query_fingerprint(spec),
        "effectiveTimeRange": {"from": spec.from, "to": spec.to},
        "effectiveLimits": bounds,
        "effectiveBounds": bounds,
        "requestedBounds": bounds,
        "aggregation": {
            "requested": spec.aggregation,
            "effective": "RAW",
            "resolutionSeconds": spec.resolution_seconds,
            "detail": "no verified samples were obtained; no aggregation was executed and resolution was not re-bucketed"
        },
        "outcome": outcome,
        "series": series,
        "observations": 0,
        "warnings": ["no observation was obtained; this is not a zero measurement"],
        "truncation": {"truncated": false, "reason": Value::Null},
        "observedAt": observed_at,
        "evidenceRef": Value::Null,
        "payloadDigest": Value::Null,
        "originalPayloadDigest": Value::Null,
        "normalizedPayloadDigest": Value::Null,
        "normalizerVersion": NORMALIZER_VERSION,
        "sourceAttestationRef": Value::Null,
        "evidenceContentStatus": "LEGACY_REFERENCE",
        "evidenceVerifiedTrust": "UNVERIFIED",
        "normalization": {
            "version": NORMALIZER_VERSION,
            "supportedAggregations": SUPPORTED_AGGREGATIONS
        },
        "usage": {
            "queries": 1,
            "outboundCalls": 1,
            "series": series.len(),
            "points": 0,
            "bytes": 0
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
    let collect_url = format!("{base}sources/{}/query", spec.source_ref);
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
        .json(&plugin_query_body(spec))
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
        return Ok(serde_json::json!({
            "queryId": spec.query_id,
            "sourceRef": spec.source_ref,
            "collectionId": collection_id,
            "outcome": "TIMEOUT",
            "evidence": serde_json::Value::Null,
            "collection": body,
            "originalPayloadDigest": serde_json::Value::Null,
            "sourceAttestationRef": serde_json::Value::Null,
            "detail": "the collection finished after the deadline and was not attested"
        }));
    }
    let outcome = body
        .get("outcome")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("UNKNOWN");
    // A collection that never obtained data cannot be attested. Reporting that
    // outcome is honest; signing it as a measurement would not be.
    if matches!(
        outcome,
        "UNAVAILABLE" | "UNKNOWN" | "INVALID" | "TIMEOUT" | "UNSUPPORTED"
    ) {
        return Ok(serde_json::json!({
            "queryId": spec.query_id,
            "sourceRef": spec.source_ref,
            "outcome": outcome,
            "collectionId": collection_id,
            "evidenceRef": null,
            "payloadDigest": null,
            "collection": body,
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
        return Ok(serde_json::json!({
            "queryId": spec.query_id,
            "sourceRef": spec.source_ref,
            "collectionId": collection_id,
            "outcome": "TIMEOUT",
            "evidence": serde_json::Value::Null,
            "collection": body,
            "originalPayloadDigest": serde_json::Value::Null,
            "sourceAttestationRef": serde_json::Value::Null,
            "detail": "the attestation finished after the deadline; no evidence was stored"
        }));
    }
    Ok(serde_json::json!({
        "queryId": spec.query_id,
        "sourceRef": spec.source_ref,
        "collectionId": collection_id,
        "outcome": outcome,
        "evidence": attested_body.get("evidence").cloned().unwrap_or(serde_json::Value::Null),
        "collection": body,
        "originalPayloadDigest": body.get("contentRef").cloned().unwrap_or(serde_json::Value::Null),
        "sourceAttestationRef": attested_body
            .get("evidence")
            .and_then(|evidence| evidence.get("attestation"))
            .and_then(|attestation| attestation.get("adapterId"))
            .cloned()
            .unwrap_or(serde_json::Value::Null)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn spec() -> QuerySpec {
        QuerySpec {
            // Fixed so a collection built for this spec and the spec used by
            // the normalizer describe the same request.
            query_id: Uuid::parse_str("00000000-0000-4000-8000-000000000085").unwrap(),
            investigation_run_id: Uuid::parse_str("00000000-0000-4000-8000-000000000086").unwrap(),
            incident_id: Uuid::parse_str("00000000-0000-4000-8000-000000000087").unwrap(),
            source_ref: Uuid::parse_str("00000000-0000-4000-8000-000000000088").unwrap(),
            signal_kind: "METRIC".to_string(),
            entity_refs: vec![EntityRef {
                entity_type: "HOST".to_string(),
                native_id: "host-1".to_string(),
            }],
            metric_refs: vec!["item-1".to_string()],
            metric_entities: BTreeMap::new(),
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
    fn duplicate_metric_refs_are_refused_as_one_ambiguous_request() {
        let mut query = spec();
        query.metric_refs = vec!["item-1".into(), "item-1".into()];
        let result = validate_query_spec(&query);
        assert_eq!(result.code.as_deref(), Some("QUERY_METRIC_REFS_DUPLICATE"));
    }

    #[test]
    fn the_fingerprint_changes_when_the_requested_window_changes() {
        let first = spec();
        let mut second = first.clone();
        second.to = first.to + chrono::Duration::seconds(1);
        assert_ne!(query_fingerprint(&first), query_fingerprint(&second));
    }

    #[test]
    fn a_valid_aggregation_is_forwarded_to_the_connector() {
        let mut query = spec();
        query.aggregation = "MAX".to_string();
        let result = validate_query_spec(&query);
        assert_eq!(result.outcome, QueryOutcome::Verified);
        let body = plugin_query_body(&query);
        assert_eq!(body["aggregation"], "MAX");
        assert_eq!(body["schemaVersion"], SOURCE_QUERY_SCHEMA_VERSION);
        assert_eq!(body["metricRefs"][0], "item-1");
        assert_eq!(body["entityRefs"][0]["nativeId"], "host-1");
        assert_eq!(body["limits"]["maxSeries"], 4);
        assert!(body.get("itemIds").is_none());
    }

    #[test]
    fn the_connector_receives_the_requested_window_without_precision_loss() {
        let mut query = spec();
        query.from += chrono::Duration::milliseconds(123);
        query.to += chrono::Duration::milliseconds(456);
        let body = plugin_query_body(&query);
        assert_eq!(body["window"]["from"], "2026-12-04T00:00:00.123Z");
        assert_eq!(body["window"]["to"], "2026-12-04T00:05:00.456Z");
    }

    #[test]
    fn the_connector_request_binds_the_kernel_query_identity() {
        let query = spec();
        let body = plugin_query_body(&query);
        assert_eq!(body["queryId"], query.query_id.to_string());
        assert_eq!(body["queryFingerprint"], query_fingerprint(&query));
    }

    const CONTENT_REF: &str =
        "sha256:c2985c5ba6f7d2a55e768f92490ca09388e95bc4cccb9fdf11b15f4d42f93e73";

    fn collection_for(spec: &QuerySpec, samples: Value) -> Value {
        serde_json::json!({
            "schemaVersion": SOURCE_QUERY_SCHEMA_VERSION,
            "collectionId": Uuid::new_v4(),
            "sourceId": Uuid::new_v4(),
            "queryId": spec.query_id,
            "queryFingerprint": query_fingerprint(spec),
            "outcome": "OK",
            "requestedMetricRefs": ["item-1"],
            "answeredMetricRefs": ["item-1"],
            "limits": {"maxSeries": 4, "maxPoints": 100, "maxBytes": 65536},
            "truncation": {"truncated": false, "reason": null},
            "warnings": [],
            "series": [{
                "metricRef": "item-1",
                "entityRef": {"entityType": "HOST", "nativeId": "host-1"},
                "displayName": "CPU utilization",
                "unit": "%",
                "outcome": "OK",
                "labels": {"node": "web-01"},
                "points": samples
            }],
            "provenance": {
                "connectorId": "opsweave.zabbix-source",
                "queryTemplateVersion": "zabbix-history/v1"
            },
            "observedAt": "2026-12-04T00:05:01Z",
            "contentRef": CONTENT_REF
        })
    }

    fn collection(samples: Value) -> Value {
        collection_for(&spec(), samples)
    }

    fn verified(collection: Value) -> VerifiedCollection<'static> {
        let spec = Box::leak(Box::new(spec()));
        let collection = Box::leak(Box::new(collection));
        VerifiedCollection {
            spec,
            collection: collection.clone(),
            original_payload_digest: CONTENT_REF.to_string(),
            evidence_ref: Uuid::new_v4(),
            evidence_content_status: "STORED".to_string(),
            evidence_verified_trust: "SOURCE_ATTESTED".to_string(),
            source_attestation_ref: Some("zabbix-main".to_string()),
        }
    }

    #[test]
    fn a_real_zero_is_preserved_and_is_not_missing_data() {
        let result = normalize_verified_collection(verified(collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 0}
        ]))))
        .expect("a zero is a valid observation");
        assert_eq!(result.outcome, "VERIFIED");
        assert_eq!(result.observations, 1);
        assert_eq!(result.series[0].points[0].value, Some(0.0));
        assert_eq!(result.series[0].points[0].absence_reason, None);
    }

    #[test]
    fn a_missing_point_stays_null_with_a_reason_and_never_becomes_zero() {
        let result = normalize_verified_collection(verified(collection(serde_json::json!([
            {
                "observedAt": "2026-12-04T00:01:00Z",
                "value": null,
                "absenceReason": "NOT_RECORDED"
            }
        ]))))
        .expect("an explained absence is valid");
        assert_eq!(result.series[0].points[0].value, None);
        assert_eq!(
            result.series[0].points[0].absence_reason.as_deref(),
            Some("NOT_RECORDED")
        );
        assert_ne!(result.outcome, "VERIFIED");
    }

    #[test]
    fn an_unexplained_null_is_refused() {
        let failure = normalize_verified_collection(verified(collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": null}
        ]))))
        .expect_err("null with no reason is an unexplained hole");
        assert_eq!(failure.code, "QUERY_SAMPLE_ABSENCE_UNEXPLAINED");
    }

    #[test]
    fn a_numeric_sample_carrying_an_absence_reason_is_refused() {
        let failure = normalize_verified_collection(verified(collection(serde_json::json!([
            {
                "observedAt": "2026-12-04T00:01:00Z",
                "value": 0,
                "absenceReason": "NOT_RECORDED"
            }
        ]))))
        .expect_err("zero is not a missing observation");
        assert_eq!(failure.code, "QUERY_SAMPLE_ABSENCE_ON_NUMBER");
    }

    #[test]
    fn a_nan_string_is_refused_rather_than_converted_to_zero() {
        let failure = normalize_verified_collection(verified(collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": "NaN"}
        ]))))
        .expect_err("NaN is not a measurement");
        assert_eq!(failure.code, "QUERY_SAMPLE_NOT_FINITE");
    }

    #[test]
    fn a_sample_outside_the_requested_window_is_refused() {
        let failure = normalize_verified_collection(verified(collection(serde_json::json!([
            {"observedAt": "2026-12-03T23:59:59Z", "value": 12}
        ]))))
        .expect_err("returning an out-of-window sample is not a full answer");
        assert_eq!(failure.code, "QUERY_SAMPLE_OUT_OF_WINDOW");
    }

    #[test]
    fn duplicate_timestamps_in_one_series_are_refused() {
        let failure = normalize_verified_collection(verified(collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 1},
            {"observedAt": "2026-12-04T00:01:00Z", "value": 2}
        ]))))
        .expect_err("two observations at one instant have no defined order");
        assert_eq!(failure.code, "QUERY_DUPLICATE_TIMESTAMP");
    }

    #[test]
    fn a_series_for_another_host_is_refused() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 12}
        ]));
        source["series"][0]["entityRef"]["nativeId"] = serde_json::json!("host-2");
        let source = Box::leak(Box::new(source)).clone();
        let failure = normalize_verified_collection(verified(source))
            .expect_err("a host the request did not name is not this query's evidence");
        assert_eq!(failure.code, "QUERY_SERIES_WRONG_ENTITY");
    }

    #[test]
    fn more_points_than_the_request_allowed_is_truncated_as_partial() {
        let mut query = spec();
        query.max_points = 1;
        let source = collection_for(
            &query,
            serde_json::json!([
                {"observedAt": "2026-12-04T00:00:10Z", "value": 1},
                {"observedAt": "2026-12-04T00:00:20Z", "value": 2}
            ]),
        );
        let spec = Box::leak(Box::new(query));
        let collection = Box::leak(Box::new(source)).clone();
        let result = normalize_verified_collection(VerifiedCollection {
            spec,
            collection,
            original_payload_digest: CONTENT_REF.to_string(),
            evidence_ref: Uuid::new_v4(),
            evidence_content_status: "STORED".to_string(),
            evidence_verified_trust: "SOURCE_ATTESTED".to_string(),
            source_attestation_ref: Some("zabbix-main".to_string()),
        })
        .expect("a source over maxPoints is bounded, not turned into NO_DATA");
        assert_eq!(
            result.series[0].points.len(),
            1,
            "maxPoints bounds the normalized points"
        );
        assert_eq!(result.outcome, "PARTIAL");
        assert!(result.truncation.truncated);
    }

    #[test]
    fn more_series_than_the_request_allowed_is_truncated_as_partial() {
        let mut query = spec();
        query.metric_refs = vec!["item-1".into(), "item-2".into()];
        query.max_series = 1;
        let mut source = collection_for(
            &query,
            serde_json::json!([
                {"observedAt": "2026-12-04T00:01:00Z", "value": 1}
            ]),
        );
        let mut second = source["series"][0].clone();
        second["metricRef"] = serde_json::json!("item-2");
        source["series"].as_array_mut().unwrap().push(second);
        let spec = Box::leak(Box::new(query));
        let collection = Box::leak(Box::new(source)).clone();
        let result = normalize_verified_collection(VerifiedCollection {
            spec,
            collection,
            original_payload_digest: CONTENT_REF.to_string(),
            evidence_ref: Uuid::new_v4(),
            evidence_content_status: "STORED".to_string(),
            evidence_verified_trust: "SOURCE_ATTESTED".to_string(),
            source_attestation_ref: Some("zabbix-main".to_string()),
        })
        .expect("a source over maxSeries is bounded, not dropped");
        assert_eq!(result.series.len(), 1);
        assert_eq!(result.outcome, "PARTIAL");
        assert!(result.truncation.truncated);
    }

    #[test]
    fn an_original_digest_that_does_not_match_the_verified_collection_is_refused() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 1}
        ]));
        source["contentRef"] = serde_json::json!(format!("sha256:{}", "c".repeat(64)));
        let mut verified = verified(source);
        verified.original_payload_digest = format!("sha256:{}", "b".repeat(64));
        let failure = normalize_verified_collection(verified)
            .expect_err("normalization must bind to the bytes the Kernel verified");
        assert_eq!(failure.code, "QUERY_ORIGINAL_DIGEST_MISMATCH");
    }

    #[test]
    fn a_collection_without_the_request_query_id_is_refused() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 1}
        ]));
        source.as_object_mut().unwrap().remove("queryId");
        let failure =
            normalize_verified_collection(verified(source)).expect_err("queryId is mandatory");
        assert_eq!(failure.code, "QUERY_IDENTITY_MISSING");
    }

    #[test]
    fn a_collection_with_an_altered_query_id_is_refused() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 1}
        ]));
        source["queryId"] = serde_json::json!(Uuid::new_v4());
        let failure =
            normalize_verified_collection(verified(source)).expect_err("queryId must match");
        assert_eq!(failure.code, "QUERY_IDENTITY_MISMATCH");
    }

    #[test]
    fn a_collection_with_an_altered_query_fingerprint_is_refused() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 1}
        ]));
        source["queryFingerprint"] = serde_json::json!(format!("sha256:{}", "c".repeat(64)));
        let failure = normalize_verified_collection(verified(source))
            .expect_err("queryFingerprint must match");
        assert_eq!(failure.code, "QUERY_FINGERPRINT_MISMATCH");
    }

    #[test]
    fn a_missing_requested_series_is_partial_without_hiding_the_series_that_returned() {
        let mut query = spec();
        query.metric_refs = vec!["item-1".into(), "item-2".into()];
        let spec = Box::leak(Box::new(query));
        let collection = Box::leak(Box::new(collection_for(
            spec,
            serde_json::json!([
                {"observedAt": "2026-12-04T00:01:00Z", "value": 10}
            ]),
        )))
        .clone();
        let result = normalize_verified_collection(VerifiedCollection {
            spec,
            collection,
            original_payload_digest: CONTENT_REF.to_string(),
            evidence_ref: Uuid::new_v4(),
            evidence_content_status: "STORED".to_string(),
            evidence_verified_trust: "SOURCE_ATTESTED".to_string(),
            source_attestation_ref: Some("zabbix-main".to_string()),
        })
        .expect("a partial batch is still a result");
        assert_eq!(result.outcome, "PARTIAL");
        assert_eq!(result.series.len(), 1);
        assert!(result
            .warnings
            .iter()
            .any(|warning| warning.contains("every requested metric")));
    }

    #[test]
    fn a_connector_declared_window_truncation_is_partial() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 10}
        ]));
        source["outcome"] = serde_json::json!("PARTIAL");
        source["truncation"] = serde_json::json!({
            "truncated": true,
            "reason": "the connector covered only part of the requested window"
        });
        let result = normalize_verified_collection(verified(source)).unwrap();
        assert_eq!(result.outcome, "PARTIAL");
        assert!(result.truncation.truncated);
        assert!(result
            .truncation
            .reason
            .as_deref()
            .unwrap_or_default()
            .contains("connector covered only part"));
    }

    #[test]
    fn a_normalized_payload_over_the_requested_byte_bound_is_refused() {
        let mut query = spec();
        query.max_bytes = 64;
        let spec = Box::leak(Box::new(query));
        let source = collection_for(
            spec,
            serde_json::json!([
                {"observedAt": "2026-12-04T00:01:00Z", "value": 12}
            ]),
        );
        let collection = Box::leak(Box::new(source)).clone();
        let failure = normalize_verified_collection(VerifiedCollection {
            spec,
            collection,
            original_payload_digest: CONTENT_REF.to_string(),
            evidence_ref: Uuid::new_v4(),
            evidence_content_status: "STORED".to_string(),
            evidence_verified_trust: "SOURCE_ATTESTED".to_string(),
            source_attestation_ref: Some("zabbix-main".to_string()),
        })
        .expect_err("a normalized payload above maxBytes is not a success");
        assert_eq!(failure.code, "QUERY_RESULT_TOO_LARGE");
    }

    #[test]
    fn unknown_units_are_kept_and_reported_instead_of_being_rewritten() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 12}
        ]));
        source["series"][0]["unit"] = serde_json::json!("widgets per <hour>");
        let result =
            normalize_verified_collection(verified(source)).expect("the data is still usable");
        assert_eq!(result.series[0].unit.as_deref(), Some("widgets per <hour>"));
        assert!(result
            .warnings
            .iter()
            .any(|warning| warning.contains("unknown unit")));
    }

    #[test]
    fn an_empty_but_attested_collection_is_not_verified() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": null, "absenceReason": "NO_SAMPLE"}
        ]));
        source["outcome"] = serde_json::json!("EMPTY");
        source["series"][0]["outcome"] = serde_json::json!("EMPTY");
        let result =
            normalize_verified_collection(verified(source)).expect("EMPTY is still a result");
        assert_eq!(result.outcome, "EMPTY");
        assert_eq!(result.observations, 0);
        assert_eq!(result.series[0].status, "ABSENT");
    }

    #[test]
    fn the_original_and_normalized_digests_are_different_commitments() {
        let original = CONTENT_REF.to_string();
        let mut verified = verified(collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 12}
        ])));
        verified.original_payload_digest = original.clone();
        let result = normalize_verified_collection(verified).unwrap();
        assert_eq!(
            result.original_payload_digest.as_deref(),
            Some(original.as_str())
        );
        let normalized = result
            .normalized_payload_digest
            .as_deref()
            .expect("a normalized result carries its digest");
        assert!(normalized.starts_with("sha256:"));
        assert_ne!(normalized, result.original_payload_digest.unwrap());
        assert_eq!(
            result.source_attestation_ref.as_deref(),
            Some("zabbix-main")
        );
        assert_eq!(result.normalizer_version, NORMALIZER_VERSION);
    }

    #[test]
    fn the_model_projection_omits_raw_provider_fields_and_unverified_points() {
        let mut source = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 12}
        ]));
        source["series"][0]["key"] = serde_json::json!("system.cpu.util");
        source["series"][0]["points"][0]["raw"] = serde_json::json!("provider-only");
        let result = normalize_verified_collection(verified(source)).unwrap();
        let projection = result.into_model_projection();
        assert_eq!(projection["series"][0]["points"][0]["value"], 12.0);
        assert!(projection["series"][0].get("key").is_none());
        assert!(projection["series"][0]["points"][0].get("raw").is_none());
        assert_eq!(
            projection["verification"]["evidenceVerifiedTrust"],
            "SOURCE_ATTESTED"
        );
        assert_eq!(projection["citationPolicy"], "CITE_THE_EVIDENCE_REF_ONLY");

        let mut unverified = collection(serde_json::json!([
            {"observedAt": "2026-12-04T00:01:00Z", "value": 12}
        ]));
        unverified["series"][0]["outcome"] = serde_json::json!("PARTIAL");
        let projection = normalize_verified_collection(verified(unverified))
            .unwrap()
            .into_model_projection();
        assert_eq!(projection["series"].as_array().unwrap().len(), 0);
        assert_eq!(
            projection["citationPolicy"],
            "DO_NOT_CITE_UNVERIFIED_TELEMETRY"
        );
    }

    #[test]
    fn an_unverified_result_has_no_fake_digest_or_evidence_reference() {
        let query = spec();
        let result = unverified_query_result(
            &query,
            Some(&serde_json::json!({
                "outcome": "TIMEOUT",
                "observedAt": "2026-12-04T00:05:01Z",
                "series": [{
                    "metricRef": "item-1",
                    "outcome": "TIMEOUT",
                    "points": []
                }]
            })),
        );
        assert_eq!(result["outcome"], "TIMEOUT");
        assert_eq!(result["observations"], 0);
        assert!(result["evidenceRef"].is_null());
        assert!(result["payloadDigest"].is_null());
        assert!(result["originalPayloadDigest"].is_null());
        assert!(result["normalizedPayloadDigest"].is_null());
        assert_eq!(result["evidenceVerifiedTrust"], "UNVERIFIED");
        assert_eq!(result["series"][0]["status"], "NOT_VERIFIED");
    }
}
