//! TASK-83: automatic Zabbix Trigger -> Telemetry Event ingestion.
//!
//! This is a bounded polling loop, not a second authority. For each READY
//! source whose deployment configuration names `eventTriggerIds`, the Kernel:
//!
//!   1. issues an automation principal with `SOURCE_EVENT` for the source's
//!      live plugin instance (the same issuance path the Node uses);
//!   2. posts to the plugin's `/sources/{id}/events/poll` with the durable
//!      checkpoint;
//!   3. drops every event whose trigger id is not in the trusted allow-list;
//!   4. writes the surviving Events through the ONE Event writer, in one
//!      transaction with the checkpoint advance; and
//!   5. lets the existing durable job worker collect initial Evidence.
//!
//! The checkpoint moves only inside the transaction that commits the Events.
//! A crash before that commit re-reads the same page; an at-least-once retry is
//! deduplicated by the Event writer's idempotency key, so no Incident or
//! Evidence is duplicated.

use crate::automation;
use crate::state::AppState;
use crate::telemetry_events::{EventRequest, EventResponse};
use chrono::Utc;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::FromRow;
use std::time::Duration;
use uuid::Uuid;

/// How many upstream events one poll may ingest.
///
/// This is deliberately equal to the principal's collection budget: every
/// PROBLEM Event in a batch enqueues a collection job, and a larger batch would
/// create jobs the principal cannot pay for. A bigger backlog is read over
/// several polls; the checkpoint advances only past this batch, so nothing is
/// skipped.
const MAX_EVENTS_PER_POLL: i64 = 8;
/// How long one idle source waits before its next poll. A poll is a bounded
/// read, not a scrape every second.
const POLL_INTERVAL_SECONDS: u64 = 5;
const MAX_UPSTREAM_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, FromRow)]
struct PollSource {
    source_id: Uuid,
    workspace_id: Uuid,
    automation_event_trigger_ids: Vec<String>,
}

#[derive(Debug, Clone, FromRow)]
struct PollRoute {
    instance_id: Uuid,
    node_id: Uuid,
    data_endpoint: String,
    data_token: String,
    plugin_id: String,
    version: String,
    generation: i64,
}

fn sanitize_observed_at(raw: Option<&Value>) -> chrono::DateTime<Utc> {
    raw.and_then(Value::as_str)
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|value| value.with_timezone(&Utc))
        .unwrap_or_else(Utc::now)
}

fn canonical_payload(event: &Value) -> Value {
    // Payload is display metadata only: never Evidence, never authority. Keep
    // it small and free of the credential; the digest below binds exactly this
    // object the way the Event contract requires.
    json!({
        "trigger": event.get("description").and_then(Value::as_str).unwrap_or(""),
        "host": event.get("host").and_then(|host| host.get("name")).and_then(Value::as_str).unwrap_or(""),
        "zabbixEventId": event.get("sourceEventId").and_then(Value::as_str).unwrap_or(""),
        "triggerId": event.get("triggerId").and_then(Value::as_str).unwrap_or(""),
    })
}

fn event_request(
    source: &PollSource,
    event: &Value,
    observed_at: chrono::DateTime<Utc>,
) -> Option<EventRequest> {
    let native_id = event.get("sourceEventId")?.as_str()?.trim();
    let trigger_id = event.get("triggerId")?.as_str()?.trim();
    let trigger_state = event.get("triggerState")?.as_str()?;
    let severity = event.get("severity")?.as_str()?;
    let occurred_at = event
        .get("occurredAt")
        .and_then(Value::as_str)
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())?
        .with_timezone(&Utc);
    if native_id.is_empty() || trigger_id.is_empty() {
        return None;
    }
    // Defence in depth: the poller already filters, but the writer's trust
    // boundary must not depend on that call site staying correct.
    if !source
        .automation_event_trigger_ids
        .iter()
        .any(|allowed| allowed == trigger_id)
    {
        return None;
    }
    let payload = canonical_payload(event);
    let digest = format!(
        "sha256:{}",
        hex::encode(Sha256::digest(opsweave_contracts::canonical_json(&payload)))
    );
    Some(EventRequest {
        native_id: native_id.to_string(),
        correlation_key: event
            .get("correlationKey")
            .and_then(Value::as_str)
            .map(str::to_string),
        source_id: source.source_id,
        workspace_id: source.workspace_id,
        occurred_at,
        observed_at,
        severity: severity.to_string(),
        trigger_state: trigger_state.to_string(),
        payload_digest: digest,
        payload,
    })
}

async fn route_for(state: &AppState, source: &PollSource) -> anyhow::Result<PollRoute> {
    let route: Option<PollRoute> = sqlx::query_as(
        r#"
        SELECT n.data_endpoint, i.id AS instance_id, n.id AS node_id,
               n.data_token, d.plugin_id, d.version, r.generation
          FROM kernel.telemetry_sources s
          JOIN kernel.plugin_deployments d ON d.plugin_id = s.plugin_id
          JOIN kernel.activation_revisions r ON r.deployment_id = d.id AND r.status='ACTIVE'
          JOIN kernel.plugin_instances i ON i.deployment_id = d.id
          JOIN kernel.nodes n ON n.id = i.node_id
         WHERE s.source_id=$1
           AND s.state='READY'
           AND d.status='ACTIVE'
           AND i.state='READY'
           AND i.desired_action='START'
           AND n.revoked_at IS NULL
           AND n.status='READY'
           AND n.last_seen_at > now() - ($2 || ' seconds')::interval
         ORDER BY r.generation DESC, i.slot
         LIMIT 1
        "#,
    )
    .bind(source.source_id)
    .bind(state.config.node_stale_seconds)
    .fetch_optional(&state.db)
    .await?;
    let route =
        route.ok_or_else(|| anyhow::anyhow!("no READY plugin instance serves the source"))?;
    crate::nodes::validate_node_data_endpoint(&state.config, &route.data_endpoint)?;
    Ok(route)
}

async fn checkpoint(state: &AppState, source_id: Uuid) -> anyhow::Result<String> {
    Ok(sqlx::query_scalar(
        "SELECT checkpoint FROM kernel.event_poll_checkpoints WHERE source_id=$1",
    )
    .bind(source_id)
    .fetch_optional(&state.db)
    .await?
    .unwrap_or_else(|| "0".to_string()))
}

async fn poll_one(state: &AppState, source: &PollSource) -> anyhow::Result<usize> {
    let after = checkpoint(state, source.source_id).await?;
    let route = route_for(state, source).await?;
    // The poller issues its own SOURCE_EVENT principal. It cannot reuse a
    // user's session, and the plugin independently checks the source binding.
    let node_row: Option<crate::nodes::NodeRow> =
        sqlx::query_as("SELECT * FROM kernel.nodes WHERE id=$1 AND revoked_at IS NULL")
            .bind(route.node_id)
            .fetch_optional(&state.db)
            .await?;
    let Some(node) = node_row else {
        anyhow::bail!("the route node no longer exists");
    };
    let issued = automation::issue(
        state,
        &node,
        automation::IssueAutomationPrincipalRequest {
            instance_id: route.instance_id,
            source_id: source.source_id,
            // EVENT_POLL authorizes the read; the same principal supplies the
            // collection/evidence operations for the job the Event enqueues.
            allowed_ops: vec![
                automation::SOURCE_EVENT_OP.to_string(),
                "SOURCE_COLLECT".to_string(),
                "EVIDENCE_APPEND".to_string(),
            ],
            event_id: None,
            incident_id: None,
        },
    )
    .await?;
    // The HTTP request needs the short-lived token; the writer needs the
    // persisted principal it names.
    let execution = automation::load_principal_for_execution(state, issued.principal_id).await?;
    let url = format!(
        "{}/internal/v1/proxy/{}/sources/{}/events/poll",
        route.data_endpoint.trim_end_matches('/'),
        route.instance_id,
        source.source_id
    );
    let response = state
        .http
        .post(url)
        .bearer_auth(&route.data_token)
        .header("x-opsweave-request-id", Uuid::new_v4().to_string())
        .header("x-opsweave-plugin-id", &route.plugin_id)
        .header("x-opsweave-plugin-version", &route.version)
        .header(
            "x-opsweave-activation-revision",
            route.generation.to_string(),
        )
        .header("x-opsweave-automation-context", &issued.token)
        .json(&json!({
            "afterEventId": after,
            "maxEvents": MAX_EVENTS_PER_POLL,
            "budget": { "requestTimeoutMs": 8000 }
        }))
        .timeout(Duration::from_secs(
            state.config.request_timeout_seconds.max(5),
        ))
        .send()
        .await?;
    let status = response.status();
    let bytes = opsweave_http_body_guard::read_bounded(
        response,
        MAX_UPSTREAM_BYTES,
        Some(Duration::from_secs(
            state.config.request_timeout_seconds.max(5),
        )),
    )
    .await
    .map_err(|failure| anyhow::anyhow!("poll response unreadable: {}", failure.as_str()))?;
    let body: Value = serde_json::from_slice(&bytes)
        .map_err(|error| anyhow::anyhow!("poll response is not JSON: {error}"))?;
    if !status.is_success() {
        anyhow::bail!(
            "plugin refused the poll with {status}: {}",
            body.get("code")
                .and_then(Value::as_str)
                .unwrap_or("UNKNOWN")
        );
    }
    let outcome = body
        .get("outcome")
        .and_then(Value::as_str)
        .unwrap_or("UNKNOWN");
    let next = body
        .get("nextCheckpoint")
        .and_then(Value::as_str)
        .unwrap_or(after.as_str())
        .to_string();
    let observed_at = sanitize_observed_at(body.get("observedAt"));
    let diagnostics = body.get("diagnostics").cloned().unwrap_or(Value::Null);
    tracing::info!(
        source_id = %source.source_id,
        checkpoint = %after,
        outcome,
        next_checkpoint = %next,
        diagnostics = %diagnostics,
        "automatic event poll observed a bounded page"
    );
    let events = body
        .get("events")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut accepted = 0usize;
    let mut tx = state.db.begin().await?;
    for event in &events {
        let Some(request) = event_request(source, event, observed_at) else {
            // An event for another trigger is not an error; it is outside the
            // deployment's trusted scope and is not ingested.
            continue;
        };
        let key = crate::telemetry_events::idempotency_key_for(&request);
        let (_status, response) = crate::telemetry_events::write_event_in_transaction(
            &state.db, &execution, &request, &key, &mut tx,
        )
        .await?;
        audit_poll_event(&mut tx, source, &request, &response).await?;
        accepted += 1;
    }
    // Checkpoint and Events commit together. A failure above rolls back both,
    // so the next poll re-reads the same page.
    sqlx::query(
        "INSERT INTO kernel.event_poll_checkpoints
             (source_id,checkpoint,last_observed_at,last_outcome,last_error_code,updated_at)
         VALUES ($1,$2,$3,$4,NULL,now())
         ON CONFLICT (source_id) DO UPDATE
           SET checkpoint=EXCLUDED.checkpoint,
               last_observed_at=EXCLUDED.last_observed_at,
               last_outcome=EXCLUDED.last_outcome,
               last_error_code=NULL,
               updated_at=now()",
    )
    .bind(source.source_id)
    .bind(&next)
    .bind(observed_at)
    .bind(outcome)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(accepted)
}

async fn audit_poll_event(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    source: &PollSource,
    request: &EventRequest,
    response: &EventResponse,
) -> anyhow::Result<()> {
    crate::audit::record_in_tx(
        tx,
        "telemetry.event.polled",
        "AUTOMATION",
        "kernel",
        "TELEMETRY_EVENT",
        &response.event_id.to_string(),
        "SOURCE_EVENT",
        if response.deduplicated {
            "DEDUPLICATED"
        } else {
            "ACCEPTED"
        },
        json!({
            "sourceId": source.source_id,
            "nativeId": request.native_id,
            "triggerState": request.trigger_state,
            "correlationKey": request.correlation_key,
            "incidentId": response.incident_id,
        }),
        None,
    )
    .await?;
    Ok(())
}

pub async fn poll_once(state: &AppState) -> anyhow::Result<usize> {
    let sources: Vec<PollSource> = sqlx::query_as(
        "SELECT source_id,workspace_id,automation_event_trigger_ids
           FROM kernel.telemetry_sources
          WHERE state='READY'
            AND cardinality(automation_event_trigger_ids) > 0
          ORDER BY source_id",
    )
    .fetch_all(&state.db)
    .await?;
    // An empty scan is a deployment fact, not a healthy no-op. Log it with the
    // counts a reader needs to tell "no source is enrolled" from "a source is
    // not READY" without printing credentials or rows.
    if sources.is_empty() {
        let (enrolled, ready, allowlisted): (i64, i64, i64) = sqlx::query_as(
            "SELECT count(*),
                    count(*) FILTER (WHERE state='READY'),
                    count(*) FILTER (WHERE state='READY' AND cardinality(automation_event_trigger_ids) > 0)
               FROM kernel.telemetry_sources",
        )
        .fetch_one(&state.db)
        .await?;
        tracing::warn!(
            enrolled,
            ready,
            allowlisted,
            "automatic event poller has no READY source with a trigger allow-list"
        );
        return Ok(0);
    }
    let mut accepted = 0usize;
    for source in &sources {
        match poll_one(state, source).await {
            Ok(count) => accepted += count,
            Err(error) => {
                // A failed source is an observation, not a reason to stop the
                // other sources. The checkpoint did not move, so the next tick
                // retries the same page.
                sqlx::query(
                    "INSERT INTO kernel.event_poll_checkpoints
                         (source_id,checkpoint,last_observed_at,last_outcome,last_error_code,updated_at)
                     VALUES ($1,'0',now(),'UNAVAILABLE','POLL_FAILED',now())
                     ON CONFLICT (source_id) DO UPDATE
                       SET last_observed_at=now(), last_outcome='UNAVAILABLE',
                           last_error_code='POLL_FAILED', updated_at=now()",
                )
                .bind(source.source_id)
                .execute(&state.db)
                .await?;
                tracing::warn!(
                    source_id = %source.source_id,
                    error = %error,
                    "automatic event poll failed; the checkpoint was not advanced"
                );
            }
        }
    }
    Ok(accepted)
}

/// Read-only, secret-free poller diagnostics for the acceptance harness.
///
/// It answers "did the deployment enroll a pollable source, and if a poll ran,
/// what did the last bounded read say?" without returning a token, an endpoint,
/// or an upstream body. The route is admin-only and mounted only with the
/// business-ops build.
#[derive(Debug, serde::Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PollDiagnostic {
    pub source_id: Uuid,
    pub state: String,
    pub trigger_count: i64,
    pub checkpoint: Option<String>,
    pub last_outcome: Option<String>,
    pub last_error_code: Option<String>,
    pub last_observed_at: Option<chrono::DateTime<Utc>>,
}

pub async fn diagnostics(
    axum::extract::State(state): axum::extract::State<AppState>,
    auth: crate::auth::AuthUser,
) -> crate::error::AppResult<axum::Json<Vec<PollDiagnostic>>> {
    auth.require_admin()?;
    let rows = sqlx::query_as::<_, PollDiagnostic>(
        "SELECT s.source_id,
                s.state,
                cardinality(s.automation_event_trigger_ids)::bigint AS trigger_count,
                c.checkpoint,
                c.last_outcome,
                c.last_error_code,
                c.last_observed_at
           FROM kernel.telemetry_sources s
           LEFT JOIN kernel.event_poll_checkpoints c ON c.source_id = s.source_id
          ORDER BY s.source_id",
    )
    .fetch_all(&state.db)
    .await?;
    Ok(axum::Json(rows))
}

/// Run one poll per interval while the Kernel is up.
pub fn spawn(state: AppState) {
    tokio::spawn(async move {
        loop {
            if let Err(error) = poll_once(&state).await {
                tracing::warn!(error = %error, "automatic event poller failed; retrying");
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            tokio::time::sleep(Duration::from_secs(POLL_INTERVAL_SECONDS)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source() -> PollSource {
        PollSource {
            source_id: Uuid::new_v4(),
            workspace_id: Uuid::new_v4(),
            automation_event_trigger_ids: vec!["55".into()],
        }
    }

    fn event(trigger: &str) -> Value {
        json!({
            "sourceEventId": "9001",
            "triggerId": trigger,
            "correlationKey": trigger,
            "triggerState": "PROBLEM",
            "severity": "MAJOR",
            "occurredAt": "2026-12-05T10:00:00Z",
            "observedAt": "2026-12-05T10:00:01Z",
            "description": "CPU high",
            "host": { "hostId": "42", "name": "web" }
        })
    }

    #[test]
    fn only_an_allow_listed_trigger_becomes_an_event_request() {
        let source = source();
        assert!(event_request(&source, &event("55"), Utc::now()).is_some());
        assert!(
            event_request(&source, &event("99"), Utc::now()).is_none(),
            "a trigger outside the deployment allow-list is not ingested"
        );
    }

    #[test]
    fn an_empty_allow_list_disables_automatic_ingestion() {
        let mut source = source();
        source.automation_event_trigger_ids.clear();
        assert!(event_request(&source, &event("55"), Utc::now()).is_none());
    }

    #[test]
    fn the_event_payload_digest_covers_the_canonical_display_fields_only() {
        let request = event_request(&source(), &event("55"), Utc::now()).unwrap();
        let expected = format!(
            "sha256:{}",
            hex::encode(Sha256::digest(opsweave_contracts::canonical_json(
                &request.payload
            )))
        );
        assert_eq!(request.payload_digest, expected);
        assert_eq!(request.payload["trigger"], "CPU high");
    }

    #[test]
    fn an_event_without_its_trigger_identity_is_dropped() {
        let mut missing = event("");
        missing["triggerId"] = json!("");
        assert!(event_request(&source(), &missing, Utc::now()).is_none());
    }
}
