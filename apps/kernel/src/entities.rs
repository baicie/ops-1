//! TASK-64: minimal entity identity and temporal topology.
//!
//! Source-native identity is explicit. A Zabbix `hostid` resolves to a HOST only
//! through `resolve_entity`; a name similarity never merges two entities. The
//! module is a service layer: HTTP routes are deliberately not mounted yet, so
//! there is no model-visible write path.

#![allow(dead_code)]

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::error::{AppError, AppResult};

pub const ENTITY_TYPES: &[&str] = &["HOST", "SERVICE", "APPLICATION", "INSTANCE"];
pub const RELATION_KINDS: &[&str] = &["RUNS_ON", "CALLS", "DEPENDS_ON", "BELONGS_TO"];
pub const ASSERTION_KINDS: &[&str] = &["OBSERVED", "DECLARED", "INFERRED"];
pub const MAX_DEPTH: i32 = 2;
pub const MAX_NODES: i32 = 50;
pub const MAX_EDGES: i32 = 100;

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
pub async fn resolve_entity(pool: &PgPool, input: &ResolveEntity) -> AppResult<EntityView> {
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
    pub max_depth: i32,
    pub max_nodes: i32,
    pub max_edges: i32,
    pub nodes: Vec<EntityView>,
    pub edges: Vec<RelationView>,
    pub truncated: bool,
}

/// A bounded traversal. The recursive CTE stops at `maxDepth`; the caller's
/// limits are clamped to the Phase 11 defaults, never raised by a request.
pub async fn bounded_subgraph(
    pool: &PgPool,
    workspace_id: Uuid,
    root_entity_id: Uuid,
    max_depth: Option<i32>,
    max_nodes: Option<i32>,
    max_edges: Option<i32>,
) -> AppResult<SubgraphView> {
    let depth = max_depth.unwrap_or(MAX_DEPTH).clamp(0, MAX_DEPTH);
    let nodes_limit = max_nodes.unwrap_or(MAX_NODES).clamp(1, MAX_NODES);
    let edges_limit = max_edges.unwrap_or(MAX_EDGES).clamp(1, MAX_EDGES);
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "WITH RECURSIVE reach(entity_id, depth) AS (
             SELECT entity_id, 0 FROM kernel.investigation_entities
              WHERE entity_id=$1 AND workspace_id=$2
             UNION
             SELECT CASE WHEN r.source_entity_id=reach.entity_id
                         THEN r.target_entity_id ELSE r.source_entity_id END,
                    reach.depth + 1
               FROM reach
               JOIN kernel.investigation_entity_relations r
                 ON (r.source_entity_id=reach.entity_id OR r.target_entity_id=reach.entity_id)
                AND r.workspace_id=$2
              WHERE reach.depth < $3
         )
         SELECT DISTINCT entity_id FROM reach LIMIT $4",
    )
    .bind(root_entity_id)
    .bind(workspace_id)
    .bind(depth)
    .bind(nodes_limit + 1)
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
          ORDER BY observed_at DESC, relation_id
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(&ids)
    .bind(edges_limit + 1)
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
        max_depth: depth,
        max_nodes: nodes_limit,
        max_edges: edges_limit,
        nodes: rows.into_iter().map(Into::into).collect(),
        edges,
        truncated: nodes_truncated || edges_truncated,
    })
}
