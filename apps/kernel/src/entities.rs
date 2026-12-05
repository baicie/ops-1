//! TASK-64/79: minimal entity identity, temporal topology and source metadata.
//!
//! Source-native identity is explicit. A Zabbix `hostid` resolves to a HOST only
//! through `resolve_entity`; a name similarity never merges two entities. The
//! module remains the one entity authority. TASK-79 adds an authorization-neutral
//! read surface over it and a source-metadata sync writer; HTTP authorization is
//! applied in `entity_api`, which passes an already-authorized workspace.

#![cfg_attr(not(feature = "business-ops"), allow(dead_code))]

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::error::{AppError, AppResult};

pub const ENTITY_TYPES: &[&str] = &["HOST", "SERVICE", "APPLICATION", "INSTANCE"];
#[cfg(test)]
pub const RELATION_KINDS: &[&str] = &["RUNS_ON", "CALLS", "DEPENDS_ON", "BELONGS_TO"];
#[cfg(test)]
pub const ASSERTION_KINDS: &[&str] = &["OBSERVED", "DECLARED", "INFERRED"];
pub const MAX_DEPTH: i32 = 2;
pub const MAX_NODES: i32 = 50;
pub const MAX_EDGES: i32 = 100;
pub const DEFAULT_LIST_LIMIT: i64 = 20;
pub const MAX_LIST_LIMIT: i64 = 50;
pub const MAX_RELATION_LIST: i64 = 100;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityView {
    pub entity_id: Uuid,
    pub workspace_id: Uuid,
    pub entity_type: String,
    pub display_name: String,
    pub source_ref: String,
    pub native_id: String,
    pub attributes: serde_json::Value,
    pub first_seen_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
}

#[derive(Debug, FromRow)]
struct EntityRow {
    entity_id: Uuid,
    workspace_id: Uuid,
    entity_type: String,
    display_name: String,
    source_ref: String,
    native_id: String,
    attributes: sqlx::types::Json<serde_json::Value>,
    first_seen_at: DateTime<Utc>,
    last_seen_at: DateTime<Utc>,
}

impl From<EntityRow> for EntityView {
    fn from(row: EntityRow) -> Self {
        Self {
            entity_id: row.entity_id,
            workspace_id: row.workspace_id,
            entity_type: row.entity_type,
            display_name: row.display_name,
            source_ref: row.source_ref,
            native_id: row.native_id,
            attributes: row.attributes.0,
            first_seen_at: row.first_seen_at,
            last_seen_at: row.last_seen_at,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveEntity {
    pub workspace_id: Uuid,
    pub entity_type: String,
    pub display_name: String,
    pub source_ref: String,
    pub native_id: String,
    #[serde(default)]
    pub attributes: serde_json::Value,
    pub observed_at: Option<DateTime<Utc>>,
}

/// Upsert one explicit source-native identity.
///
/// The unique key is `(workspace, source, nativeId, entityType)`, so the same
/// name from another source or workspace is a different row. An existing row is
/// updated, never merged by display name.
#[cfg(test)]
pub async fn resolve_entity(pool: &PgPool, input: &ResolveEntity) -> AppResult<EntityView> {
    validate_entity_input(input)?;
    let seen = input.observed_at.unwrap_or_else(Utc::now);
    let row = sqlx::query_as::<_, EntityRow>(
        "INSERT INTO kernel.investigation_entities
             (entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
              attributes, first_seen_at, last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
         ON CONFLICT (workspace_id, source_ref, native_id, entity_type)
         DO UPDATE SET display_name=EXCLUDED.display_name,
                       attributes=EXCLUDED.attributes,
                       last_seen_at=GREATEST(
                           kernel.investigation_entities.last_seen_at, EXCLUDED.last_seen_at)
         RETURNING entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
                   attributes, first_seen_at, last_seen_at",
    )
    .bind(Uuid::new_v4())
    .bind(input.workspace_id)
    .bind(&input.entity_type)
    .bind(&input.display_name)
    .bind(&input.source_ref)
    .bind(&input.native_id)
    .bind(sqlx::types::Json(&input.attributes))
    .bind(seen)
    .fetch_one(pool)
    .await?;
    Ok(row.into())
}

/// Resolve one source-native entity inside an existing transaction.
///
/// Sync writes a host and its metrics atomically, so it cannot call the pool-level
/// helper between statements. This is the same upsert and the same unique key,
/// deliberately, rather than a second identity rule.
pub(crate) async fn resolve_entity_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    input: &ResolveEntity,
) -> AppResult<EntityView> {
    validate_entity_input(input)?;
    let seen = input.observed_at.unwrap_or_else(Utc::now);
    let row = sqlx::query_as::<_, EntityRow>(
        "INSERT INTO kernel.investigation_entities
             (entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
              attributes, first_seen_at, last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
         ON CONFLICT (workspace_id, source_ref, native_id, entity_type)
         DO UPDATE SET display_name=EXCLUDED.display_name,
                       attributes=EXCLUDED.attributes,
                       last_seen_at=GREATEST(
                           kernel.investigation_entities.last_seen_at, EXCLUDED.last_seen_at)
         RETURNING entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
                   attributes, first_seen_at, last_seen_at",
    )
    .bind(Uuid::new_v4())
    .bind(input.workspace_id)
    .bind(&input.entity_type)
    .bind(&input.display_name)
    .bind(&input.source_ref)
    .bind(&input.native_id)
    .bind(sqlx::types::Json(&input.attributes))
    .bind(seen)
    .fetch_one(&mut **tx)
    .await?;
    Ok(row.into())
}

fn validate_entity_input(input: &ResolveEntity) -> AppResult<()> {
    if !ENTITY_TYPES.contains(&input.entity_type.as_str()) {
        return Err(AppError::bad_request(format!(
            "entityType must be one of {}",
            ENTITY_TYPES.join(", ")
        )));
    }
    if input.display_name.trim().is_empty()
        || input.display_name.len() > 300
        || input.source_ref.trim().is_empty()
        || input.source_ref.len() > 200
        || input.native_id.trim().is_empty()
        || input.native_id.len() > 300
    {
        return Err(AppError::bad_request(
            "displayName, sourceRef and nativeId must be non-empty and bounded",
        ));
    }
    if !input.attributes.is_object() {
        return Err(AppError::bad_request("attributes must be a JSON object"));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationView {
    pub relation_id: Uuid,
    pub workspace_id: Uuid,
    pub source_entity_id: Uuid,
    pub target_entity_id: Uuid,
    pub relation_kind: String,
    pub assertion_kind: String,
    pub valid_from: DateTime<Utc>,
    pub valid_to: Option<DateTime<Utc>>,
    pub observed_at: DateTime<Utc>,
    pub evidence_ref: Option<Uuid>,
    pub source_ref: String,
}

#[derive(Debug, FromRow)]
struct RelationRow {
    relation_id: Uuid,
    workspace_id: Uuid,
    source_entity_id: Uuid,
    target_entity_id: Uuid,
    relation_kind: String,
    assertion_kind: String,
    valid_from: DateTime<Utc>,
    valid_to: Option<DateTime<Utc>>,
    observed_at: DateTime<Utc>,
    evidence_ref: Option<Uuid>,
    source_ref: String,
}

impl From<RelationRow> for RelationView {
    fn from(row: RelationRow) -> Self {
        Self {
            relation_id: row.relation_id,
            workspace_id: row.workspace_id,
            source_entity_id: row.source_entity_id,
            target_entity_id: row.target_entity_id,
            relation_kind: row.relation_kind,
            assertion_kind: row.assertion_kind,
            valid_from: row.valid_from,
            valid_to: row.valid_to,
            observed_at: row.observed_at,
            evidence_ref: row.evidence_ref,
            source_ref: row.source_ref,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg(test)]
pub struct DeclareRelation {
    pub workspace_id: Uuid,
    pub source_entity_id: Uuid,
    pub target_entity_id: Uuid,
    pub relation_kind: String,
    pub assertion_kind: String,
    pub valid_from: DateTime<Utc>,
    pub valid_to: Option<DateTime<Utc>>,
    pub observed_at: DateTime<Utc>,
    pub evidence_ref: Option<Uuid>,
    pub source_ref: String,
}

#[cfg(test)]
pub async fn declare_relation(pool: &PgPool, input: &DeclareRelation) -> AppResult<RelationView> {
    if !RELATION_KINDS.contains(&input.relation_kind.as_str()) {
        return Err(AppError::bad_request(format!(
            "relationKind must be one of {}",
            RELATION_KINDS.join(", ")
        )));
    }
    if !ASSERTION_KINDS.contains(&input.assertion_kind.as_str()) {
        return Err(AppError::bad_request(format!(
            "assertionKind must be one of {}",
            ASSERTION_KINDS.join(", ")
        )));
    }
    if input.source_entity_id == input.target_entity_id {
        return Err(AppError::bad_request("an entity cannot relate to itself"));
    }
    if input.assertion_kind == "OBSERVED" && input.evidence_ref.is_none() {
        return Err(AppError::bad_request(
            "an OBSERVED relation needs an evidenceRef; otherwise it is DECLARED or INFERRED",
        ));
    }
    let row = sqlx::query_as::<_, RelationRow>(
        "INSERT INTO kernel.investigation_entity_relations
             (relation_id, workspace_id, source_entity_id, target_entity_id, relation_kind,
              assertion_kind, valid_from, valid_to, observed_at, evidence_ref, source_ref)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING relation_id, workspace_id, source_entity_id, target_entity_id,
                   relation_kind, assertion_kind, valid_from, valid_to, observed_at,
                   evidence_ref, source_ref",
    )
    .bind(Uuid::new_v4())
    .bind(input.workspace_id)
    .bind(input.source_entity_id)
    .bind(input.target_entity_id)
    .bind(&input.relation_kind)
    .bind(&input.assertion_kind)
    .bind(input.valid_from)
    .bind(input.valid_to)
    .bind(input.observed_at)
    .bind(input.evidence_ref)
    .bind(&input.source_ref)
    .fetch_one(pool)
    .await?;
    Ok(row.into())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubgraphView {
    pub root_entity_id: Uuid,
    pub as_of: DateTime<Utc>,
    pub max_depth: i32,
    pub max_nodes: i32,
    pub max_edges: i32,
    pub nodes: Vec<EntityView>,
    pub edges: Vec<RelationView>,
    pub truncated: bool,
}

/// A bounded temporal traversal. The recursive CTE stops at `maxDepth`; the
/// caller's limits are clamped to the Phase 11 defaults, never raised by a request.
///
/// `as_of` is a required semantic input, not a display filter. Validity is
/// evaluated inside the recursive term as well as on the edge projection, so a
/// relation established after the incident cannot introduce a node that did not
/// exist at incident time. `observed_at` remains provenance and is not substituted
/// for validity.
pub async fn bounded_subgraph(
    pool: &PgPool,
    workspace_id: Uuid,
    root_entity_id: Uuid,
    as_of: DateTime<Utc>,
    max_depth: Option<i32>,
    max_nodes: Option<i32>,
    max_edges: Option<i32>,
) -> AppResult<SubgraphView> {
    let depth = max_depth.unwrap_or(MAX_DEPTH).clamp(0, MAX_DEPTH);
    let nodes_limit = max_nodes.unwrap_or(MAX_NODES).clamp(1, MAX_NODES);
    let edges_limit = max_edges.unwrap_or(MAX_EDGES).clamp(1, MAX_EDGES);
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "WITH RECURSIVE reach(entity_id, depth, path) AS (
             SELECT entity_id, 0, ARRAY[entity_id] FROM kernel.investigation_entities
              WHERE entity_id=$1 AND workspace_id=$2
             UNION
             SELECT CASE WHEN r.source_entity_id=reach.entity_id
                         THEN r.target_entity_id ELSE r.source_entity_id END,
                    reach.depth + 1,
                    reach.path || CASE WHEN r.source_entity_id=reach.entity_id
                                       THEN r.target_entity_id ELSE r.source_entity_id END
               FROM reach
               JOIN kernel.investigation_entity_relations r
                 ON (r.source_entity_id=reach.entity_id OR r.target_entity_id=reach.entity_id)
                AND r.workspace_id=$2
                AND r.valid_from <= $5::timestamptz
                AND (r.valid_to IS NULL OR r.valid_to > $5::timestamptz)
                AND NOT (CASE WHEN r.source_entity_id=reach.entity_id
                              THEN r.target_entity_id ELSE r.source_entity_id END = ANY(reach.path))
              WHERE reach.depth < $3
         )
         SELECT DISTINCT entity_id FROM reach LIMIT $4",
    )
    .bind(root_entity_id)
    .bind(workspace_id)
    .bind(depth)
    .bind(nodes_limit + 1)
    .bind(as_of)
    .fetch_all(pool)
    .await?;
    let nodes_truncated = ids.len() > nodes_limit as usize;
    let ids: Vec<Uuid> = ids.into_iter().take(nodes_limit as usize).collect();
    if ids.is_empty() {
        return Err(AppError::not_found("entity not found in this workspace"));
    }
    let rows = sqlx::query_as::<_, EntityRow>(
        "SELECT entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
                attributes, first_seen_at, last_seen_at
           FROM kernel.investigation_entities
          WHERE workspace_id=$1 AND entity_id = ANY($2)
          ORDER BY entity_type, display_name",
    )
    .bind(workspace_id)
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let edge_rows = sqlx::query_as::<_, RelationRow>(
        "SELECT relation_id, workspace_id, source_entity_id, target_entity_id, relation_kind,
                assertion_kind, valid_from, valid_to, observed_at, evidence_ref, source_ref
           FROM kernel.investigation_entity_relations
          WHERE workspace_id=$1
            AND source_entity_id = ANY($2)
            AND target_entity_id = ANY($2)
            AND valid_from <= $4::timestamptz
            AND (valid_to IS NULL OR valid_to > $4::timestamptz)
          ORDER BY observed_at DESC, relation_id
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(&ids)
    .bind(edges_limit + 1)
    .bind(as_of)
    .fetch_all(pool)
    .await?;
    let edges_truncated = edge_rows.len() > edges_limit as usize;
    let edges: Vec<RelationView> = edge_rows
        .into_iter()
        .take(edges_limit as usize)
        .map(Into::into)
        .collect();
    Ok(SubgraphView {
        root_entity_id,
        as_of,
        max_depth: depth,
        max_nodes: nodes_limit,
        max_edges: edges_limit,
        nodes: rows.into_iter().map(Into::into).collect(),
        edges,
        truncated: nodes_truncated || edges_truncated,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricBindingView {
    pub binding_id: Uuid,
    pub workspace_id: Uuid,
    pub entity_id: Uuid,
    pub source_ref: String,
    pub native_host_id: String,
    pub metric_native_id: String,
    pub metric_key: String,
    pub display_name: String,
    pub unit: Option<String>,
    pub value_type: String,
    pub queryable: bool,
    pub first_seen_at: DateTime<Utc>,
    pub last_seen_at: DateTime<Utc>,
    pub observed_at: DateTime<Utc>,
}

#[derive(Debug, FromRow)]
struct MetricBindingRow {
    binding_id: Uuid,
    workspace_id: Uuid,
    entity_id: Uuid,
    source_ref: String,
    native_host_id: String,
    metric_native_id: String,
    metric_key: String,
    display_name: String,
    unit: Option<String>,
    value_type: String,
    queryable: bool,
    first_seen_at: DateTime<Utc>,
    last_seen_at: DateTime<Utc>,
    observed_at: DateTime<Utc>,
}

impl From<MetricBindingRow> for MetricBindingView {
    fn from(row: MetricBindingRow) -> Self {
        Self {
            binding_id: row.binding_id,
            workspace_id: row.workspace_id,
            entity_id: row.entity_id,
            source_ref: row.source_ref,
            native_host_id: row.native_host_id,
            metric_native_id: row.metric_native_id,
            metric_key: row.metric_key,
            display_name: row.display_name,
            unit: row.unit,
            value_type: row.value_type,
            queryable: row.queryable,
            first_seen_at: row.first_seen_at,
            last_seen_at: row.last_seen_at,
            observed_at: row.observed_at,
        }
    }
}

/// One metric as the source inventory reported it, before it is stored.
///
/// `TEXT` and `UNSUPPORTED` items are listed because their existence is a fact,
/// but they are not queryable numbers. This is the same distinction the source
/// contract makes; TASK-79 preserves it rather than turning every item into a
/// metric.
#[derive(Debug, Clone)]
pub struct SourceMetric {
    pub native_id: String,
    pub metric_key: String,
    pub display_name: String,
    pub unit: Option<String>,
    pub value_type: String,
}

pub(crate) async fn upsert_metric_binding_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    workspace_id: Uuid,
    entity: &EntityView,
    metric: &SourceMetric,
    observed_at: DateTime<Utc>,
) -> AppResult<MetricBindingView> {
    if metric.native_id.trim().is_empty()
        || metric.native_id.len() > 300
        || metric.metric_key.trim().is_empty()
        || metric.metric_key.len() > 500
        || metric.display_name.trim().is_empty()
        || metric.display_name.len() > 300
    {
        return Err(AppError::bad_request(
            "metric native id, key and display name must be non-empty and bounded",
        ));
    }
    if metric.unit.as_ref().is_some_and(|unit| unit.len() > 40) {
        return Err(AppError::bad_request(
            "metric unit must be at most 40 characters",
        ));
    }
    if !["FLOAT", "INTEGER", "TEXT", "UNSUPPORTED"].contains(&metric.value_type.as_str()) {
        return Err(AppError::bad_request(
            "metric valueType is not in the contract enum",
        ));
    }
    let queryable = matches!(metric.value_type.as_str(), "FLOAT" | "INTEGER");
    let row = sqlx::query_as::<_, MetricBindingRow>(
        "INSERT INTO kernel.investigation_entity_metric_bindings
             (binding_id, workspace_id, entity_id, source_ref, native_host_id,
              metric_native_id, metric_key, display_name, unit, value_type, queryable,
              first_seen_at, last_seen_at, observed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$12)
         ON CONFLICT (workspace_id, source_ref, entity_id, metric_native_id)
         DO UPDATE SET metric_key=EXCLUDED.metric_key,
                       display_name=EXCLUDED.display_name,
                       unit=EXCLUDED.unit,
                       value_type=EXCLUDED.value_type,
                       queryable=EXCLUDED.queryable,
                       last_seen_at=GREATEST(
                           kernel.investigation_entity_metric_bindings.last_seen_at,
                           EXCLUDED.last_seen_at),
                       observed_at=GREATEST(
                           kernel.investigation_entity_metric_bindings.observed_at,
                           EXCLUDED.observed_at)
         RETURNING binding_id, workspace_id, entity_id, source_ref, native_host_id,
                   metric_native_id, metric_key, display_name, unit, value_type, queryable,
                   first_seen_at, last_seen_at, observed_at",
    )
    .bind(Uuid::new_v4())
    .bind(workspace_id)
    .bind(entity.entity_id)
    .bind(&entity.source_ref)
    .bind(&entity.native_id)
    .bind(&metric.native_id)
    .bind(&metric.metric_key)
    .bind(&metric.display_name)
    .bind(metric.unit.as_deref())
    .bind(&metric.value_type)
    .bind(queryable)
    .bind(observed_at)
    .fetch_one(&mut **tx)
    .await?;
    Ok(row.into())
}

pub async fn list_metric_bindings(
    pool: &PgPool,
    workspace_id: Uuid,
    entity_id: Uuid,
) -> AppResult<Vec<MetricBindingView>> {
    let rows = sqlx::query_as::<_, MetricBindingRow>(
        "SELECT binding_id, workspace_id, entity_id, source_ref, native_host_id,
                metric_native_id, metric_key, display_name, unit, value_type, queryable,
                first_seen_at, last_seen_at, observed_at
           FROM kernel.investigation_entity_metric_bindings
          WHERE workspace_id=$1 AND entity_id=$2
          ORDER BY queryable DESC, display_name, metric_native_id",
    )
    .bind(workspace_id)
    .bind(entity_id)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(Into::into).collect())
}

/// Entities in one already-authorized workspace. The cursor is the last UUID,
/// authenticated with the workspace; it names no host path and cannot be edited
/// into another workspace's page.
pub async fn list_entities(
    pool: &PgPool,
    workspace_id: Uuid,
    entity_type: Option<&str>,
    limit: i64,
    cursor: Option<&str>,
    cursor_secret: &[u8],
) -> AppResult<(Vec<EntityView>, Option<String>)> {
    if entity_type.is_some_and(|value| !ENTITY_TYPES.contains(&value)) {
        return Err(AppError::bad_request(format!(
            "entityType must be one of {}",
            ENTITY_TYPES.join(", ")
        )));
    }
    let limit = limit.clamp(1, MAX_LIST_LIMIT);
    let cursor_id = decode_entity_cursor(cursor, workspace_id, cursor_secret)?;
    let rows = sqlx::query_as::<_, EntityRow>(
        "SELECT entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
                attributes, first_seen_at, last_seen_at
           FROM kernel.investigation_entities
          WHERE workspace_id=$1
            AND ($2::text IS NULL OR entity_type=$2)
            AND ($3::uuid IS NULL OR entity_id > $3)
          ORDER BY entity_id
          LIMIT $4",
    )
    .bind(workspace_id)
    .bind(entity_type)
    .bind(cursor_id)
    .bind(limit + 1)
    .fetch_all(pool)
    .await?;
    let has_more = rows.len() > limit as usize;
    let items: Vec<EntityView> = rows
        .into_iter()
        .take(limit as usize)
        .map(Into::into)
        .collect();
    let next_cursor = if has_more {
        items
            .last()
            .map(|entity| encode_entity_cursor(entity, workspace_id, cursor_secret))
            .transpose()?
    } else {
        None
    };
    Ok((items, next_cursor))
}

fn cursor_mac(workspace_id: Uuid, entity_id: Uuid, cursor_secret: &[u8]) -> AppResult<String> {
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    let mut mac = Hmac::<Sha256>::new_from_slice(cursor_secret)
        .map_err(|_| AppError::internal("cursor key is unusable"))?;
    mac.update(b"entity-cursor-v1|");
    mac.update(workspace_id.as_bytes());
    mac.update(b"|");
    mac.update(entity_id.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn encode_entity_cursor(
    entity: &EntityView,
    workspace_id: Uuid,
    cursor_secret: &[u8],
) -> AppResult<String> {
    let signature = cursor_mac(workspace_id, entity.entity_id, cursor_secret)?;
    Ok(format!("ec1.{}.{}", entity.entity_id, signature))
}

fn decode_entity_cursor(
    cursor: Option<&str>,
    workspace_id: Uuid,
    cursor_secret: &[u8],
) -> AppResult<Option<Uuid>> {
    let Some(raw) = cursor.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > 200 {
        return Err(AppError::bad_request("cursor is too long"));
    }
    let mut parts = raw.split('.');
    if parts.next() != Some("ec1") {
        return Err(AppError::bad_request("cursor is not valid"));
    }
    let id = parts
        .next()
        .ok_or_else(|| AppError::bad_request("cursor is not valid"))?
        .parse::<Uuid>()
        .map_err(|_| AppError::bad_request("cursor is not valid"))?;
    let signature = parts
        .next()
        .ok_or_else(|| AppError::bad_request("cursor is not valid"))?;
    if parts.next().is_some() {
        return Err(AppError::bad_request("cursor is not valid"));
    }
    let expected = cursor_mac(workspace_id, id, cursor_secret)?;
    if signature.len() != expected.len()
        || signature
            .as_bytes()
            .iter()
            .zip(expected.as_bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            != 0
    {
        return Err(AppError::bad_request("cursor is not valid"));
    }
    Ok(Some(id))
}

pub async fn find_entity(
    pool: &PgPool,
    workspace_id: Uuid,
    entity_id: Uuid,
) -> AppResult<Option<EntityView>> {
    let row = sqlx::query_as::<_, EntityRow>(
        "SELECT entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
                attributes, first_seen_at, last_seen_at
           FROM kernel.investigation_entities
          WHERE workspace_id=$1 AND entity_id=$2",
    )
    .bind(workspace_id)
    .bind(entity_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(Into::into))
}

pub async fn find_entities(
    pool: &PgPool,
    workspace_id: Uuid,
    entity_ids: &[Uuid],
) -> AppResult<Vec<EntityView>> {
    if entity_ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = sqlx::query_as::<_, EntityRow>(
        "SELECT entity_id, workspace_id, entity_type, display_name, source_ref, native_id,
                attributes, first_seen_at, last_seen_at
           FROM kernel.investigation_entities
          WHERE workspace_id=$1 AND entity_id = ANY($2)
          ORDER BY entity_type, display_name",
    )
    .bind(workspace_id)
    .bind(entity_ids)
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(Into::into).collect())
}

pub async fn entity_relations(
    pool: &PgPool,
    workspace_id: Uuid,
    entity_id: Uuid,
    as_of: Option<DateTime<Utc>>,
    limit: i64,
) -> AppResult<(Vec<RelationView>, bool)> {
    let limit = limit.clamp(1, MAX_RELATION_LIST);
    let rows = sqlx::query_as::<_, RelationRow>(
        "SELECT relation_id, workspace_id, source_entity_id, target_entity_id, relation_kind,
                assertion_kind, valid_from, valid_to, observed_at, evidence_ref, source_ref
           FROM kernel.investigation_entity_relations
          WHERE workspace_id=$1
            AND (source_entity_id=$2 OR target_entity_id=$2)
            AND ($3::timestamptz IS NULL OR (
                valid_from <= $3 AND (valid_to IS NULL OR valid_to > $3)))
          ORDER BY observed_at DESC, relation_id
          LIMIT $4",
    )
    .bind(workspace_id)
    .bind(entity_id)
    .bind(as_of)
    .bind(limit + 1)
    .fetch_all(pool)
    .await?;
    let truncated = rows.len() > limit as usize;
    Ok((
        rows.into_iter()
            .take(limit as usize)
            .map(Into::into)
            .collect(),
        truncated,
    ))
}
