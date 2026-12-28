use super::{
    policy::{Destination, Policy},
    projection::instant,
    PROBE,
};
use crate::{gateway::PinnedRoute, signing, state::AppState};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chrono::{DateTime, Utc};
use ed25519_dalek::Signer;
use serde::Deserialize;
use serde_json::json;
use sqlx::FromRow;
use std::time::Duration;
use uuid::Uuid;

#[derive(FromRow)]
pub(super) struct Claim {
    pub attempt_id: Uuid,
    pub target_id: Uuid,
    pub cluster_id: Uuid,
    pub generation: i64,
    pub collector_id: Uuid,
    pub profile_id: Uuid,
    pub claimed_at: DateTime<Utc>,
    pub deadline_at: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProbeReply {
    #[serde(deserialize_with = "super::policy::id")]
    attempt_id: Uuid,
    occurred_at: String,
    outcome: String,
    duration_ms: i32,
    // Missing is not equivalent to the explicit null on transport failure.
    http_status: serde_json::Value,
}

pub(super) struct Outcome {
    pub reason: &'static str,
    pub occurred_at: Option<DateTime<Utc>>,
    pub duration_ms: Option<i32>,
    pub http_status: Option<i32>,
}

impl Outcome {
    pub fn failure(reason: &'static str) -> Self {
        Self {
            reason,
            occurred_at: None,
            duration_ms: None,
            http_status: None,
        }
    }
    fn parse(bytes: &[u8], id: Uuid) -> Self {
        let bad = Self::failure("BAD_RESULT");
        let Ok(data) = serde_json::from_slice::<ProbeReply>(bytes) else {
            return bad;
        };
        if data.attempt_id != id || !(0..=3000).contains(&data.duration_ms) {
            return bad;
        }
        let Ok(t) = data.occurred_at.parse::<DateTime<Utc>>() else {
            return bad;
        };
        if data.occurred_at != instant(t) {
            return bad;
        }
        let status = if data.http_status.is_null() {
            None
        } else if let Some(n @ 200..=599) = data.http_status.as_i64() {
            Some(n as i32)
        } else {
            return bad;
        };
        let reason = match (data.outcome.as_str(), status) {
            ("HTTP_RESPONSE", Some(200..=299)) => "HTTP_OK",
            ("HTTP_RESPONSE", Some(_)) => "HTTP_STATUS",
            ("CONNECT_ERROR", None) => "CONNECT_ERROR",
            ("TLS_ERROR", None) => "TLS_ERROR",
            ("TIMEOUT", None) => "TIMEOUT",
            ("PROTOCOL_ERROR", None) => "PROTOCOL_ERROR",
            _ => return bad,
        };
        Self {
            reason,
            occurred_at: Some(t),
            duration_ms: Some(data.duration_ms),
            http_status: status,
        }
    }
}

fn ticket(
    state: &AppState,
    policy: &Policy,
    route: &PinnedRoute,
    claim: &Claim,
    destination: &Destination,
    now: DateTime<Utc>,
) -> String {
    let claims = json!({
      "v":1,"aud":PROBE,"op":"HTTP_GET_ONCE","attemptId":claim.attempt_id,
      "workspaceId":policy.workspace_id,"clusterId":claim.cluster_id,
      "targetId":claim.target_id,"profileId":claim.profile_id,"collectorId":claim.collector_id,
      "nodeId":route.node_id,"instanceId":route.instance_id,"bindingGeneration":claim.generation,
      "nodeGeneration":route.node_generation,"activationGeneration":route.generation,
      "pluginId":PROBE,"pluginVersion":route.version,"issuedAt":instant(now),
      "expiresAt":instant(now+chrono::Duration::seconds(5)),"destination":destination
    });
    let signed = format!("owp1.{}", B64.encode(claims.to_string()));
    let sig = signing::signing_key(state).sign(signed.as_bytes());
    format!("{signed}.{}", B64.encode(sig.to_bytes()))
}

pub(super) async fn send(
    state: &AppState,
    policy: &Policy,
    route: &PinnedRoute,
    claim: &Claim,
) -> Outcome {
    let Some(profile) = policy
        .profiles
        .iter()
        .find(|p| p.profile_id == claim.profile_id && p.collector_id == claim.collector_id)
    else {
        return Outcome::failure("PROBE_REJECTED");
    };
    let now = Utc::now();
    if now < claim.claimed_at - chrono::Duration::seconds(1)
        || now > claim.claimed_at + chrono::Duration::seconds(1)
        || now + chrono::Duration::seconds(4) >= claim.deadline_at
        || now >= route.valid_until
        || profile.destination.overlaps(&route.data_endpoint)
    {
        return Outcome::failure("PROBE_REJECTED");
    }
    let token = ticket(state, policy, route, claim, &profile.destination, now);
    let endpoint = format!(
        "{}/internal/v1/proxy/{}/internal/http-probe/v1/run",
        route.data_endpoint.trim_end_matches('/'),
        route.instance_id
    );
    let deadline = Duration::from_secs(4);
    tokio::time::timeout(deadline, async {
        let response = state
            .http
            .post(endpoint)
            .bearer_auth(&route.data_token)
            .header("x-opsweave-request-id", claim.attempt_id.to_string())
            .header("x-opsweave-plugin-id", PROBE)
            .header("x-opsweave-plugin-version", &route.version)
            .header(
                "x-opsweave-activation-revision",
                route.generation.to_string(),
            )
            .json(&json!({"ticket":token}))
            .timeout(deadline)
            .send()
            .await;
        let Ok(response) = response else {
            return Outcome::failure("PROBE_UNAVAILABLE");
        };
        match response.status().as_u16() {
            401 | 403 | 409 => return Outcome::failure("PROBE_REJECTED"),
            429 | 500..=599 => return Outcome::failure("PROBE_UNAVAILABLE"),
            200 => (),
            _ => return Outcome::failure("BAD_RESULT"),
        }
        if !response
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.split(';').next())
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
        {
            return Outcome::failure("BAD_RESULT");
        }
        match opsweave_http_body_guard::read_bounded(response, 2048, Some(deadline)).await {
            Ok(bytes) => Outcome::parse(&bytes, claim.attempt_id),
            Err(opsweave_http_body_guard::ReadFailure::TooLarge) => Outcome::failure("BAD_RESULT"),
            Err(_) => Outcome::failure("PROBE_UNAVAILABLE"),
        }
    })
    .await
    .unwrap_or_else(|_| Outcome::failure("PROBE_UNAVAILABLE"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn result_requires_a_matching_identity_and_exactly_one_valid_outcome() {
        let id = Uuid::new_v4();
        let mut data = json!({"attemptId":id,"outcome":"HTTP_RESPONSE","httpStatus":503,
            "durationMs":15,"occurredAt":instant(Utc::now())});
        let parse = |v: &serde_json::Value| Outcome::parse(v.to_string().as_bytes(), id);
        assert_eq!(parse(&data).reason, "HTTP_STATUS");
        data["httpStatus"] = json!(204);
        assert_eq!(parse(&data).reason, "HTTP_OK");
        data["outcome"] = json!("TIMEOUT");
        assert_eq!(parse(&data).reason, "BAD_RESULT");
        data["httpStatus"] = json!(null);
        assert_eq!(parse(&data).reason, "TIMEOUT");
        data["attemptId"] = json!(Uuid::new_v4());
        assert_eq!(parse(&data).reason, "BAD_RESULT");
        data["attemptId"] = json!(id);
        data.as_object_mut().unwrap().remove("httpStatus");
        assert_eq!(parse(&data).reason, "BAD_RESULT");
    }
}
