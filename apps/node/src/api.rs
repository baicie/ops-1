use crate::runtime::Shared;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

#[derive(Clone)]
pub struct ApiState {
    pub shared: Arc<Shared>,
}

pub fn router(shared: Arc<Shared>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/internal/v1/instances/{instance_id}/logs", get(logs))
        .route("/internal/v1/proxy/{instance_id}/{*path}", any(proxy))
        .with_state(ApiState { shared })
}

async fn healthz(State(state): State<ApiState>) -> Json<serde_json::Value> {
    let identity = state.shared.identity.read().await;
    let quarantined = state
        .shared
        .quarantined
        .load(std::sync::atomic::Ordering::SeqCst);
    Json(serde_json::json!({
        "status": if quarantined { "quarantined" } else { "ok" },
        "quarantined": quarantined,
        "quarantineError": state.shared.quarantine_error.lock().ok().and_then(|value| value.clone()),
        "nodeId": identity.node_id,
        "name": identity.name,
        "generation": identity.generation,
        "adapter": "docker-cli",
        "dockerVersion": state.shared.docker_version,
        "dataEndpoint": state.shared.args.data_endpoint
    }))
}

#[derive(Debug, Deserialize)]
struct LogQuery {
    epoch: Option<i64>,
    after: Option<i64>,
}

async fn logs(
    State(state): State<ApiState>,
    Path(instance_id): Path<Uuid>,
    headers: HeaderMap,
    Query(query): Query<LogQuery>,
) -> Response {
    if !authorized(&state, &headers).await {
        return unauthorized();
    }
    let runtimes = state.shared.runtimes.read().await;
    let Some(runtime) = runtimes.get(&instance_id) else {
        return not_found("instance is not managed by this node");
    };
    let epoch = query.epoch.unwrap_or_else(|| runtime.logs.metadata().1);
    let batch = runtime.logs.batch(epoch, query.after.unwrap_or(0));
    Json(batch).into_response()
}

async fn proxy(
    State(state): State<ApiState>,
    Path((instance_id, path)): Path<(Uuid, String)>,
    method: Method,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !authorized(&state, &headers).await {
        return unauthorized();
    }
    if state
        .shared
        .quarantined
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return quarantined();
    }
    if !safe_forward_path(&path) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "code": "INVALID_PLUGIN_PATH",
                "message": "path traversal is not allowed",
                "retryable": false
            })),
        )
            .into_response();
    }
    let (host_port, running, version) = {
        let runtimes = state.shared.runtimes.read().await;
        let Some(runtime) = runtimes.get(&instance_id) else {
            return not_found("instance is not managed by this node");
        };
        let status = runtime.status_copy();
        (
            status.host_port,
            matches!(
                status.state,
                crate::runtime::RuntimeState::Ready | crate::runtime::RuntimeState::Starting
            ),
            runtime.workload.version.clone(),
        )
    };
    if !running {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({
                "code": "INSTANCE_NOT_READY",
                "message": "instance is not ready",
                "retryable": true
            })),
        )
            .into_response();
    }
    let base = if state.shared.docker.direct_ip().is_some() {
        let unavailable = || {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({
                    "code": "CACHE_PROBE_BINDING_UNAVAILABLE",
                    "message": "private probe binding could not be verified",
                    "retryable": false
                })),
            )
                .into_response()
        };
        let plugin = if let Some((plugin, prefix)) = state.shared.docker.private_service() {
            if !service_request(
                &headers,
                &method,
                &path,
                uri.query().is_some(),
                plugin,
                prefix,
                &version,
            ) {
                return unavailable();
            }
            plugin
        } else {
            if method != Method::POST
                || path != "internal/http-probe/v1/run"
                || uri.query().is_some()
                || unique(&headers, "x-opsweave-plugin-version") != Some(version.as_str())
            {
                return unavailable();
            }
            let Some(plugin) = unique(&headers, "x-opsweave-plugin-id") else {
                return unavailable();
            };
            plugin
        };
        let Ok(base) =
            crate::runtime::checked_probe_endpoint(&state.shared, instance_id, plugin, &version)
                .await
        else {
            return unavailable();
        };
        base
    } else if let Some(port) = host_port {
        format!("http://127.0.0.1:{port}")
    } else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({
                "code": "INSTANCE_NO_PORT",
                "message": "instance has no published port",
                "retryable": true
            })),
        )
            .into_response();
    };
    let query = uri
        .query()
        .map(|value| format!("?{value}"))
        .unwrap_or_default();
    let target = format!("{base}/{}{query}", path.trim_start_matches('/'));
    let mut request = state
        .shared
        .http
        .request(method, target)
        .timeout(Duration::from_secs(15));
    for (name, value) in headers.iter() {
        let name = name.as_str().to_ascii_lowercase();
        if matches!(
            name.as_str(),
            "host"
                | "authorization"
                | "cookie"
                | "content-length"
                | "connection"
                | "transfer-encoding"
        ) {
            continue;
        }
        request = request.header(name, value);
    }
    if !body.is_empty() {
        request = request.body(body);
    }
    match request.send().await {
        Ok(response) => {
            let status = response.status();
            let content_type = response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            // B2.2: bounded streaming read. `bytes()` buffered the whole body
            // before the limit was checked, so a plugin that streamed without a
            // Content-Length was fully materialised first.
            let bytes = match opsweave_http_body_guard::read_bounded(
                response,
                MAX_RESPONSE_BYTES,
                Some(Duration::from_secs(15)),
            )
            .await
            {
                Ok(bytes) => bytes,
                Err(opsweave_http_body_guard::ReadFailure::TooLarge) => {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(serde_json::json!({
                            "code": "UPSTREAM_RESPONSE_TOO_LARGE",
                            "message": "plugin response exceeded the 8 MiB gateway limit",
                            "retryable": false
                        })),
                    )
                        .into_response()
                }
                Err(failure) => {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(serde_json::json!({
                            "code": "UPSTREAM_BODY_ERROR",
                            "message": failure.as_str(),
                            "retryable": true
                        })),
                    )
                        .into_response()
                }
            };
            let mut out = (status, bytes).into_response();
            if let Some(content_type) = content_type {
                if let Ok(value) = header::HeaderValue::from_str(&content_type) {
                    out.headers_mut().insert(header::CONTENT_TYPE, value);
                }
            }
            out.headers_mut().insert(
                "x-opsweave-instance-id",
                header::HeaderValue::from_str(&instance_id.to_string()).unwrap(),
            );
            out
        }
        Err(error) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "code": "UPSTREAM_UNAVAILABLE",
                "message": error.to_string(),
                "retryable": true
            })),
        )
            .into_response(),
    }
}

const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

fn unique<'a>(headers: &'a HeaderMap, name: &'static str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    (values.next().is_none() && !value.trim().is_empty()).then_some(value)
}

// Only after Node data-token authentication. Context signatures and resource
// authorizations still belong to the Gateway and the target plugin.
fn service_request(
    headers: &HeaderMap,
    method: &Method,
    path: &str,
    query: bool,
    plugin: &str,
    prefix: &str,
    version: &str,
) -> bool {
    let Some(suffix) = path.strip_prefix(prefix.trim_start_matches('/')) else {
        return false;
    };
    if !(suffix.is_empty() || suffix.starts_with('/'))
        || !path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
        || path.contains("//")
    {
        return false;
    }
    let user = [
        "x-opsweave-plugin-id",
        "x-opsweave-plugin-version",
        "x-opsweave-user-id",
        "x-opsweave-user-context",
    ];
    let workload = [
        "x-opsweave-workload-id",
        "x-opsweave-workload-plugin-id",
        "x-opsweave-caller-context",
        "x-opsweave-capability",
    ];
    if workload.iter().all(|name| !headers.contains_key(*name)) {
        return unique(headers, user[0]) == Some(plugin)
            && unique(headers, user[1]) == Some(version)
            && unique(headers, user[2]).is_some()
            && unique(headers, user[3]).is_some();
    }
    user.iter().all(|name| !headers.contains_key(*name))
        && plugin == "opsweave.data-catalog"
        && method == Method::POST
        && !query
        && suffix
            .strip_prefix("/datasets/")
            .and_then(|p| p.strip_suffix("/records"))
            .is_some_and(|id| !id.is_empty() && !id.contains('/'))
        && unique(headers, workload[0]).is_some_and(|id| Uuid::parse_str(id).is_ok())
        && unique(headers, workload[1]) == Some("opsweave.data-integration")
        && unique(headers, workload[2]).is_some()
        && unique(headers, workload[3]) == Some("data.catalog.v1:1")
}

fn safe_forward_path(path: &str) -> bool {
    if path.contains('\0') || path.contains('\\') {
        return false;
    }
    for segment in path.split('/') {
        let decoded = urlencoding::decode(segment)
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| segment.to_string());
        if decoded == "." || decoded == ".." || decoded.contains('/') || decoded.contains('\\') {
            return false;
        }
    }
    true
}

fn quarantined() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(serde_json::json!({
            "code": "NODE_QUARANTINED",
            "message": "node credential or lease is invalid; workloads are isolated",
            "retryable": false
        })),
    )
        .into_response()
}

async fn authorized(state: &ApiState, headers: &HeaderMap) -> bool {
    if state
        .shared
        .quarantined
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return false;
    }
    let expected = state.shared.identity.read().await.data_token.clone();
    let Some(provided) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
    else {
        return false;
    };
    constant_time_eq(expected.as_bytes(), provided.trim().as_bytes())
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(serde_json::json!({
            "code": "NODE_AUTH_FAILED",
            "message": "node data credential is missing or invalid",
            "retryable": false
        })),
    )
        .into_response()
}

fn not_found(message: &str) -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(serde_json::json!({
            "code": "NOT_FOUND",
            "message": message,
            "retryable": false
        })),
    )
        .into_response()
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (a, b) in left.iter().zip(right) {
        diff |= a ^ b;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::{safe_forward_path, service_request, HeaderMap, Method};
    #[test]
    fn service_calls_have_one_identity_and_one_route() {
        let id = "opsweave.data-catalog";
        let route = "api/data-catalog/datasets/example/records";
        let allow = |h: &HeaderMap, m: Method, path: &str, q: bool| {
            service_request(h, &m, path, q, id, "/api/data-catalog", "0.0.1")
        };
        let mut h = HeaderMap::new();
        for (name, value) in [
            ("x-opsweave-plugin-id", id),
            ("x-opsweave-plugin-version", "0.0.1"),
            ("x-opsweave-user-context", "user"),
            ("x-opsweave-user-id", "42"),
        ] {
            assert!(!allow(&h, Method::GET, route, false));
            h.insert(name, value.parse().unwrap());
        }
        assert!(allow(&h, Method::GET, route, true));
        for bad in [
            "api/data-catalogue",
            "api/hello",
            "api/data-catalog/%2f",
            "api/data-catalog/#x",
            "api/data-catalog//x",
        ] {
            assert!(!allow(&h, Method::POST, bad, false));
        }
        h.append("x-opsweave-user-context", "user".parse().unwrap());
        assert!(!allow(&h, Method::GET, route, false));
        h.clear();
        for (name, value) in [
            (
                "x-opsweave-workload-id",
                "23e6710c-0f23-4aea-9714-45aa352df9ab",
            ),
            ("x-opsweave-workload-plugin-id", "opsweave.data-integration"),
            ("x-opsweave-caller-context", "caller"),
            ("x-opsweave-capability", "data.catalog.v1:1"),
        ] {
            assert!(!allow(&h, Method::POST, route, false));
            h.insert(name, value.parse().unwrap());
        }
        assert!(allow(&h, Method::POST, route, false));
        assert!(!allow(&h, Method::POST, route, true));
        assert!(!allow(&h, Method::GET, route, false));
        assert!(!allow(
            &h,
            Method::POST,
            "api/data-catalog/datasets/a/b/records",
            false
        ));
        h.insert("x-opsweave-user-id", "42".parse().unwrap());
        assert!(!allow(&h, Method::POST, route, false));
    }

    #[test]
    fn rejects_path_traversal_variants() {
        assert!(safe_forward_path("api/hello"));
        assert!(safe_forward_path("api/hello/items/1"));
        assert!(!safe_forward_path("api/../admin"));
        assert!(!safe_forward_path("api/%2e%2e/admin"));
        assert!(!safe_forward_path("api/%2fadmin"));
        assert!(!safe_forward_path("api\\admin"));
    }
}
