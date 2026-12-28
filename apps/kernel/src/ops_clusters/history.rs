//! ADR-056: an opt-in, bounded local preview. Reads never refresh a route,
//! advance a schedule, or return anything used to authenticate a probe.
use super::{missing, pg::Tx, projection::instant};
use crate::{
    config::{Config, Environment},
    error::{AppError, AppResult},
};
use axum::{extract::Request, http::StatusCode};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use sqlx::FromRow;
use std::net::SocketAddr;
use uuid::Uuid;

// Only a trusted server layer can insert this marker. A header negotiates
// the response shape with old clients and never grants access.
#[derive(Clone)]
pub(super) struct Preview;

pub(super) fn enabled(config: &Config, request: &Request) -> bool {
    request.extensions().get::<Preview>().is_some()
        && config.environment == Environment::Development
        && config
            .bind
            .parse::<SocketAddr>()
            .is_ok_and(|addr| addr.ip().is_loopback())
}

fn bad_query() -> AppError {
    AppError::new(
        StatusCode::BAD_REQUEST,
        "HISTORY_QUERY_INVALID",
        "invalid history query",
    )
}

fn bad_cursor() -> AppError {
    AppError::new(
        StatusCode::BAD_REQUEST,
        "HISTORY_CURSOR_INVALID",
        "restart the history query",
    )
}

#[derive(Debug)]
struct Query<'a> {
    hours: u8,
    limit: u8,
    cursor: Option<&'a str>,
}

fn parse(raw: &str) -> AppResult<Query<'_>> {
    if raw.len() > 256 {
        return Err(bad_query());
    }
    let (mut hours, mut limit, mut cursor) = (None, None, None);
    if !raw.is_empty() {
        for part in raw.split('&') {
            let (key, value) = part.split_once('=').ok_or_else(bad_query)?;
            match key {
                "hours" if hours.is_none() => {
                    hours = Some(match value {
                        "1" => 1,
                        "6" => 6,
                        "24" => 24,
                        _ => return Err(bad_query()),
                    })
                }
                "limit"
                    if limit.is_none()
                        && !value.starts_with('0')
                        && value.bytes().all(|b| b.is_ascii_digit()) =>
                {
                    let size: u8 = value.parse().map_err(|_| bad_query())?;
                    if !(1..=100).contains(&size) {
                        return Err(bad_query());
                    }
                    limit = Some(size);
                }
                "cursor" if cursor.is_none() => cursor = Some(value),
                _ => return Err(bad_query()),
            }
        }
    }
    Ok(Query {
        hours: hours.unwrap_or(1),
        limit: limit.unwrap_or(100),
        cursor,
    })
}

#[derive(Clone, Copy)]
pub(super) struct Scope {
    pub user: Uuid,
    pub workspace: Uuid,
    pub cluster: Uuid,
    pub target: Uuid,
}

#[derive(Debug, PartialEq)]
struct Page {
    as_of: DateTime<Utc>,
    first_seq: i64,
    remaining: i64,
}

impl Scope {
    fn mac(self, key: &[u8], query: &Query<'_>) -> Hmac<Sha256> {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts a variable-length key");
        mac.update(b"opsweave.ops.target-history.v1:");
        for id in [self.user, self.workspace, self.cluster, self.target] {
            mac.update(id.as_bytes());
        }
        mac.update(&[query.hours, query.limit]);
        mac
    }
}

impl Page {
    // The opaque token carries only fixed-width pagination metadata.
    fn encode(&self, mut mac: Hmac<Sha256>) -> String {
        let mut bytes = Vec::with_capacity(56);
        for value in [
            self.as_of.timestamp_millis(),
            self.first_seq,
            self.remaining,
        ] {
            bytes.extend_from_slice(&value.to_be_bytes());
        }
        mac.update(&bytes);
        bytes.extend_from_slice(&mac.finalize().into_bytes());
        URL_SAFE_NO_PAD.encode(bytes)
    }

    fn decode(raw: &str, mut mac: Hmac<Sha256>, now: DateTime<Utc>) -> AppResult<Self> {
        if raw.len() != 75 {
            return Err(bad_cursor());
        }
        let bytes: [u8; 56] = URL_SAFE_NO_PAD
            .decode(raw)
            .map_err(|_| bad_cursor())?
            .try_into()
            .map_err(|_| bad_cursor())?;
        mac.update(&bytes[..24]);
        mac.verify_slice(&bytes[24..]).map_err(|_| bad_cursor())?;
        let field =
            |offset| i64::from_be_bytes(bytes[offset..offset + 8].try_into().expect("fixed field"));
        let as_of = DateTime::from_timestamp_millis(field(0)).ok_or_else(bad_cursor)?;
        if as_of > now || now - as_of >= Duration::minutes(5) {
            return Err(bad_cursor());
        }
        Ok(Self {
            as_of,
            first_seq: field(8),
            remaining: field(16),
        })
    }
}

#[derive(FromRow)]
struct Row {
    seq: i64,
    remaining: i64,
    generation: i64,
    route_epoch: i64,
    scheduled_at: DateTime<Utc>,
    collector_name: String,
    observed_at: DateTime<Utc>,
    occurred_at: Option<DateTime<Utc>>,
    duration_ms: Option<i32>,
    http_status: Option<i32>,
    reason: String,
}

impl Row {
    fn boundary(&self, older: &Self) -> Option<&'static str> {
        if self.generation != older.generation {
            Some("BINDING_CHANGED")
        } else if self.route_epoch != older.route_epoch {
            Some("ROUTE_CHANGED")
        } else if self.seq - older.seq != 1
            || self.scheduled_at - older.scheduled_at != Duration::seconds(30)
        {
            Some("GAP")
        } else {
            None
        }
    }

    fn public(&self, older: Option<&Self>) -> Value {
        json!({
            "observation": {
                "bindingGeneration": self.generation, "collectorName": self.collector_name,
                "observedAt": instant(self.observed_at), "occurredAt": self.occurred_at.map(instant),
                "durationMs": self.duration_ms, "httpStatus": self.http_status, "reason": self.reason,
            },
            "olderBoundary": older.and_then(|row| self.boundary(row)),
        })
    }
}

pub(super) async fn read(tx: &mut Tx<'_>, key: &[u8], scope: Scope, raw: &str) -> AppResult<Value> {
    // Validate the object inside this authorized snapshot even for an empty
    // history. A cursor can never be used to enter another target.
    let now: DateTime<Utc> = sqlx::query_scalar(
        "SELECT date_trunc('milliseconds', transaction_timestamp()) FROM ops_observe.targets
         WHERE workspace_id=$1 AND cluster_id=$2 AND target_id=$3",
    )
    .bind(scope.workspace)
    .bind(scope.cluster)
    .bind(scope.target)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)?;
    let query = parse(raw)?;
    let mac = scope.mac(key, &query);
    let page = query
        .cursor
        .map(|token| Page::decode(token, mac.clone(), now))
        .transpose()?;
    let as_of = page.as_ref().map_or(now, |p| p.as_of);
    let from = as_of - Duration::hours(i64::from(query.hours));

    // Seek on (workspace_id, target_id, seq), not on a timestamp or an offset.
    // Only settled records are immutable. Count the remaining window so a
    // retention pass cannot silently truncate pagination. Compare at the same
    // millisecond precision as the public instants, never the plugin clock.
    let rows = sqlx::query_as::<_, Row>(
        "SELECT seq, count(*) OVER () AS remaining, generation, route_epoch, scheduled_at,
                collector_name, observed_at, occurred_at, duration_ms, http_status, reason
         FROM ops_observe.attempts
         WHERE workspace_id=$1 AND target_id=$2 AND seq<=$3 AND phase='SETTLED'
           AND observed_at >= $4 AND observed_at < $5 AND observed_at <= transaction_timestamp()
         ORDER BY seq DESC LIMIT $6",
    )
    .bind(scope.workspace)
    .bind(scope.target)
    .bind(page.as_ref().map_or(i64::MAX, |p| p.first_seq))
    .bind(from + Duration::milliseconds(1))
    .bind(as_of + Duration::milliseconds(1))
    .bind(i64::from(query.limit) + 1)
    .fetch_all(&mut **tx)
    .await?;
    if let Some(page) = page {
        let first = rows.first().ok_or_else(bad_cursor)?;
        if first.seq != page.first_seq || first.remaining != page.remaining {
            return Err(bad_cursor());
        }
    }
    let limit = usize::from(query.limit);
    let next = rows.get(limit).map(|row| {
        Page {
            as_of,
            first_seq: row.seq,
            remaining: row.remaining - i64::from(query.limit),
        }
        .encode(mac)
    });
    let items: Vec<_> = rows
        .iter()
        .take(limit)
        .enumerate()
        .map(|(i, row)| row.public(rows.get(i + 1)))
        .collect();
    Ok(json!({
        "workspaceId": scope.workspace, "clusterId": scope.cluster, "targetId": scope.target,
        "asOf": instant(as_of), "from": instant(from), "hours": query.hours,
        "items": items, "nextCursor": next,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;

    #[test]
    fn history_requires_local_development_and_a_server_opt_in() {
        let mut config = Config::from_env();
        config.bind = "127.0.0.1:8181".to_owned();
        config.environment = Environment::Development;
        let mut req = Request::builder()
            .header("x-opsweave-history-preview", "1")
            .body(Body::empty())
            .unwrap();
        assert!(!enabled(&config, &req));
        req.extensions_mut().insert(Preview);
        assert!(enabled(&config, &req));
        config.bind = "[::1]:8181".to_owned();
        assert!(enabled(&config, &req));
        for bind in ["0.0.0.0:8181", "[::]:8181", "bad"] {
            config.bind = bind.to_owned();
            assert!(!enabled(&config, &req));
        }
        config.bind = "127.0.0.1:8181".to_owned();
        for env in [
            Environment::Production,
            Environment::Staging,
            Environment::Unknown,
        ] {
            config.environment = env;
            assert!(!enabled(&config, &req));
        }
    }

    #[test]
    fn history_rejects_unknown_or_unbounded_queries() {
        for raw in [
            "hours=0",
            "hours=01",
            "hours=48",
            "hours=2",
            "hours=1&hours=6",
            "limit=",
            "limit=-1",
            "limit=+1",
            "limit=0",
            "limit=01",
            "limit=101",
            "limit=999",
            "limit=2&limit=2",
            "target=a",
            "cursor=a&cursor=b",
            "hours=6&",
        ] {
            assert_eq!(
                parse(raw).unwrap_err().code,
                "HISTORY_QUERY_INVALID",
                "{raw}"
            );
        }
        assert!(parse(&"x".repeat(257)).is_err());
        let default = parse("").unwrap();
        assert_eq!(
            (default.hours, default.limit, default.cursor),
            (1, 100, None)
        );
        assert_eq!(parse("limit=1&hours=24").unwrap().hours, 24);
    }

    #[test]
    fn history_cursor_is_scoped_and_expires() {
        let scope = Scope {
            user: Uuid::new_v4(),
            workspace: Uuid::new_v4(),
            cluster: Uuid::new_v4(),
            target: Uuid::new_v4(),
        };
        let query = parse("hours=6&limit=2").unwrap();
        let mac = scope.mac(b"test-only", &query);
        let now = DateTime::from_timestamp_millis(1_800_000_000_000).unwrap();
        let page = Page {
            as_of: now,
            first_seq: 12,
            remaining: 6,
        };
        let token = page.encode(mac.clone());
        assert_eq!(Page::decode(&token, mac.clone(), now).unwrap(), page);
        for other in [
            Scope {
                user: Uuid::new_v4(),
                ..scope
            },
            Scope {
                workspace: Uuid::new_v4(),
                ..scope
            },
            Scope {
                cluster: Uuid::new_v4(),
                ..scope
            },
            Scope {
                target: Uuid::new_v4(),
                ..scope
            },
        ] {
            assert_eq!(
                Page::decode(&token, other.mac(b"test-only", &query), now)
                    .unwrap_err()
                    .code,
                "HISTORY_CURSOR_INVALID"
            );
        }
        for raw in ["hours=6&limit=3", "hours=1&limit=2"] {
            assert!(
                Page::decode(&token, scope.mac(b"test-only", &parse(raw).unwrap()), now).is_err()
            );
        }
        assert!(Page::decode(&token, mac.clone(), now + Duration::minutes(5)).is_err());
        assert!(Page::decode(&token, mac.clone(), now - Duration::seconds(1)).is_err());
        assert!(Page::decode("", mac.clone(), now).is_err());
        assert!(Page::decode(&"A".repeat(75), mac, now).is_err());
    }
}
