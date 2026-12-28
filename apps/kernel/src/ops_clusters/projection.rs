use super::{missing, pg::Tx, Mode, PROBE};
use crate::{error::AppResult, gateway, state::AppState};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::FromRow;
use std::collections::BTreeMap;
use uuid::Uuid;

pub(super) fn instant(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[derive(FromRow)]
struct Row {
    cluster_id: Uuid,
    cluster_name: String,
    revision: i64,
    target_id: Uuid,
    name: String,
    collector: String,
    collector_id: Uuid,
    binding_generation: i64,
    effective_since: DateTime<Utc>,
    enabled: bool,
    approved: bool,
    route_epoch: i64,
    route_key: Option<String>,
    verified_until: Option<DateTime<Utc>>,
    generation: Option<i64>,
    epoch: Option<i64>,
    observed_at: Option<DateTime<Utc>>,
    reason: Option<String>,
    last_attempt: Option<Value>,
    last_http: Option<Value>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Counts {
    healthy: usize,
    unhealthy: usize,
    unknown: usize,
    no_data: usize,
    disabled: usize,
}

impl Counts {
    fn add(&mut self, state: &str) {
        match state {
            "HEALTHY" => self.healthy += 1,
            "UNHEALTHY" => self.unhealthy += 1,
            "NO_DATA" => self.no_data += 1,
            "DISABLED" => self.disabled += 1,
            _ => self.unknown += 1,
        }
    }
    fn state(&self) -> &'static str {
        match (self.healthy + self.unhealthy, self.unknown, self.no_data) {
            (0, 0, 0) => "DISABLED",
            (0, 0, _) => "NO_DATA",
            (0, _, _) => "UNKNOWN",
            (_, 0, 0) if self.unhealthy != 0 => "UNHEALTHY",
            (_, 0, 0) => "HEALTHY",
            _ => "PARTIAL",
        }
    }
}

fn classify(row: &Row, collecting: bool, live: bool, now: DateTime<Utc>) -> (&'static str, &str) {
    if !row.enabled {
        return ("DISABLED", "TARGET_DISABLED");
    }
    if !collecting {
        return ("UNKNOWN", "COLLECTION_PAUSED");
    }
    if !row.approved {
        return ("UNKNOWN", "POLICY_UNAVAILABLE");
    }
    if !live || row.verified_until.is_none_or(|t| t <= now) {
        return ("UNKNOWN", "COLLECTOR_UNAVAILABLE");
    }
    let current =
        row.generation == Some(row.binding_generation) && row.epoch == Some(row.route_epoch);
    let Some(observed) = row.observed_at.filter(|_| current) else {
        return if now - row.effective_since >= chrono::Duration::seconds(90) {
            ("UNKNOWN", "STALE")
        } else {
            ("NO_DATA", "AWAITING_SAMPLE")
        };
    };
    if observed > now || now - observed >= chrono::Duration::seconds(90) {
        return ("UNKNOWN", "STALE");
    }
    match row.reason.as_deref() {
        Some("HTTP_OK") => ("HEALTHY", "HTTP_OK"),
        Some("HTTP_STATUS") => ("UNHEALTHY", "HTTP_STATUS"),
        reason => ("UNKNOWN", reason.unwrap_or("BAD_RESULT")),
    }
}

pub(super) async fn snapshot(
    tx: &mut Tx<'_>,
    state: &AppState,
    mode: &Mode,
    ws: Uuid,
    cluster: Option<Uuid>,
) -> AppResult<Value> {
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT transaction_timestamp()")
        .fetch_one(&mut **tx)
        .await?;
    // At most one live collector. Re-resolve its trust gate once per snapshot,
    // never once per target. A read does not refresh the worker's lease.
    let mut live = None;
    if let Mode::Collect(policy, run) = mode {
        if ws == policy.workspace_id {
            let candidate:Option<(Uuid,Uuid)>=sqlx::query_as("SELECT c.collector_id,c.node_id FROM ops_observe.collectors c
                JOIN ops_observe.runtime r ON r.run_id=$2 AND NOT r.paused AND r.capacity_until>$3
                WHERE c.workspace_id=$1 AND c.approved AND c.verified_until>$3
                AND EXISTS(SELECT FROM ops_observe.targets t JOIN ops_observe.profiles p USING(workspace_id,profile_id)
                   WHERE t.workspace_id=c.workspace_id AND p.collector_id=c.collector_id AND t.enabled AND p.approved)
                ORDER BY c.collector_id LIMIT 1")
                .bind(ws).bind(run).bind(now).fetch_optional(&mut **tx).await?;
            if let Some((collector, node)) = candidate {
                live = gateway::pinned_route(tx, &state.config, PROBE, node, false)
                    .await?
                    .map(|r| (collector, r.route_key));
            }
        }
    }

    // The SQL builds only the public observation fields and never selects
    // the destination, ticket, node credential, or raw response.
    let rows = sqlx::query_as::<_, Row>(include_str!("snapshot.sql"))
        .bind(ws)
        .bind(cluster)
        .fetch_all(&mut **tx)
        .await?;
    let mut groups = BTreeMap::<_, Vec<Row>>::new();
    for r in rows {
        groups.entry(r.cluster_id).or_default().push(r)
    }
    let mut items = Vec::new();
    for (id, targets) in groups {
        let mut counts = Counts::default();
        let mut views = Vec::new();
        for row in &targets {
            let valid = live.as_ref().is_some_and(|(collector, key)| {
                *collector == row.collector_id && Some(key) == row.route_key.as_ref()
            });
            let (status, reason) = classify(row, matches!(mode, Mode::Collect(..)), valid, now);
            counts.add(status);
            if cluster.is_some() {
                views.push(
                    json!({"targetId":row.target_id,"name":row.name,"collectorName":row.collector,
                  "bindingGeneration":row.binding_generation,"state":status,"reason":reason,
                  "lastAttempt":row.last_attempt,"lastHttp":row.last_http}),
                );
            }
        }
        let summary = json!({"clusterId":id,"name":targets[0].cluster_name,"revision":targets[0].revision,
            "state":counts.state(),"counts":counts});
        if cluster.is_some() {
            return Ok(
                json!({"workspaceId":ws,"asOf":instant(now),"cluster":summary,"targets":views}),
            );
        }
        items.push(summary)
    }
    if cluster.is_some() {
        return Err(missing());
    }
    Ok(json!({"workspaceId":ws,"asOf":instant(now),"items":items}))
}
