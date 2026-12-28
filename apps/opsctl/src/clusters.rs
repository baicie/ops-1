//! The pilot configuration is a complete desired set. Never retransmit a PUT.
//! Verify the entire set on the same authenticated origin, even after success.
use crate::{load_session, StoredSession};
use reqwest::{Client, RequestBuilder, Response, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io::{Read, Write},
    path::PathBuf,
    time::Duration,
};
use uuid::Uuid;

const MAX_BYTES: usize = 32 * 1024;
const MAX_REVISION: u64 = (1 << 53) - 1;

#[derive(clap::Subcommand)]
pub enum Command {
    /// Create a blank three-service pilot file offline. Save the JSON receipt.
    Template {
        /// New file in a private directory. Never overwrites an existing file.
        #[arg(long)]
        file: PathBuf,
    },
    /// Apply one complete JSON document and verify it by reading configuration.
    Apply {
        #[command(flatten)]
        scope: Scope,
        #[arg(long)]
        file: PathBuf,
    },
    /// Read the approved references and revision (requires both cluster verbs).
    GetConfig {
        #[command(flatten)]
        scope: Scope,
    },
}

#[derive(clap::Args)]
pub struct Scope {
    #[arg(long, value_parser = canonical_uuid)]
    workspace: Uuid,
    #[arg(long, value_parser = canonical_uuid)]
    cluster: Uuid,
}

#[derive(Debug)]
pub struct Failure {
    pub exit: i32,
    pub message: String,
}

fn fail(exit: i32, code: &str) -> Failure {
    Failure {
        exit,
        message: code.to_owned(),
    }
}

fn canonical_uuid(text: &str) -> Result<Uuid, &'static str> {
    Uuid::parse_str(text)
        .ok()
        .filter(|id| id.to_string() == text)
        .ok_or("expected a lower-case hyphenated UUID")
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    target_id: String,
    name: String,
    profile_id: String,
    enabled: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Desired {
    expected_revision: u64,
    name: String,
    targets: Vec<Target>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Configuration {
    workspace_id: String,
    cluster_id: String,
    revision: u64,
    name: String,
    targets: Vec<Target>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    workspace_id: String,
    cluster_id: String,
    revision: u64,
    result: String,
}

// serde structs also accept positional arrays. The v1 wire format requires
// objects. Deserialize the original bytes into typed fields to detect duplicates.
fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Option<T> {
    let shape: Value = serde_json::from_slice(bytes).ok()?;
    let map = shape.as_object()?;
    if let Some(targets) = map.get("targets") {
        if !targets.as_array()?.iter().all(Value::is_object) {
            return None;
        }
    }
    serde_json::from_slice(bytes).ok()
}

fn valid_name(s: &str) -> bool {
    let folded = s.to_ascii_lowercase();
    (1..=64).contains(&s.chars().count())
        && s == s.trim()
        && !s.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        && !s.contains("://")
        && !s.contains('@')
        && !["password=", "token=", "secret=", "bearer "]
            .iter()
            .any(|key| folded.contains(key))
}

fn validate(name: &str, targets: &mut [Target]) -> bool {
    if !valid_name(name) || !(1..=20).contains(&targets.len()) {
        return false;
    }
    targets.sort_unstable_by(|a, b| a.target_id.cmp(&b.target_id));
    let mut names = HashSet::new();
    let mut active = HashSet::new();
    targets
        .windows(2)
        .all(|pair| pair[0].target_id != pair[1].target_id)
        && targets.iter().all(|t| {
            canonical_uuid(&t.target_id).is_ok()
                && canonical_uuid(&t.profile_id).is_ok()
                && valid_name(&t.name)
                && names.insert(&t.name)
                && (!t.enabled || active.insert(&t.profile_id))
        })
}

fn template(file: PathBuf) -> Result<Value, Failure> {
    let started = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let cluster = Uuid::new_v4();
    let mut ids = [Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4()];
    ids.sort_unstable();
    let draft = Desired {
        expected_revision: 0,
        name: String::new(),
        targets: ids
            .iter()
            .map(|id| Target {
                target_id: id.to_string(),
                name: String::new(),
                profile_id: String::new(),
                enabled: true,
            })
            .collect(),
    };
    let write_error = || fail(1, "CLUSTER_TEMPLATE_WRITE_FAILED");
    let mut bytes = serde_json::to_vec_pretty(&draft).map_err(|_| write_error())?;
    bytes.push(b'\n');
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(file).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => fail(2, "CLUSTER_TEMPLATE_EXISTS"),
        _ => write_error(),
    })?;
    out.write_all(&bytes)
        .and_then(|_| out.sync_all())
        .map_err(|_| write_error())?;
    Ok(json!({"clusterId": cluster, "targetIds": ids, "startedAt": started}))
}

fn read_desired(file: PathBuf) -> Result<Desired, Failure> {
    let invalid = || fail(2, "INVALID_CLUSTER_FILE");
    if !file
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= MAX_BYTES as u64)
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(file)
        .map_err(|_| invalid())?
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    let mut body: Desired = decode(&bytes).ok_or_else(invalid)?;
    if bytes.len() > MAX_BYTES
        || body.expected_revision > MAX_REVISION
        || !validate(&body.name, &mut body.targets)
    {
        return Err(invalid());
    }
    Ok(body)
}

fn origin(raw: &str) -> Result<Url, Failure> {
    let invalid = || fail(2, "INVALID_CLUSTER_ORIGIN");
    let url = Url::parse(raw).map_err(|_| invalid())?;
    let loopback = url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    if !(url.scheme() == "https" || url.scheme() == "http" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || raw.contains(['@', '\\'])
        || raw.chars().any(char::is_whitespace)
        || raw
            .strip_suffix('/')
            .unwrap_or(raw)
            .split_once("://")
            .is_none_or(|(_, host)| host.contains('/'))
    {
        return Err(invalid());
    }
    Ok(url)
}

struct Endpoint {
    client: Client,
    session: StoredSession,
    scope: Scope,
    path: Url,
}

impl Endpoint {
    fn new(scope: Scope, requested: Option<&str>) -> Result<Self, Failure> {
        let session = load_session().map_err(|_| fail(1, "SESSION_REQUIRED"))?;
        let mut path = origin(&session.url)?;
        if requested
            .map(origin)
            .transpose()?
            .is_some_and(|url| url != path)
        {
            return Err(fail(2, "SESSION_ORIGIN_MISMATCH"));
        }
        path.set_path(&format!(
            "/api/v1/apps/opsweave.ops/workspaces/{}/clusters/{}",
            scope.workspace, scope.cluster
        ));
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| fail(1, "CLIENT_UNAVAILABLE"))?;
        Ok(Self {
            client,
            session,
            scope,
            path,
        })
    }

    fn authenticated(&self, request: RequestBuilder) -> RequestBuilder {
        request
            .bearer_auth(&self.session.token)
            .header("x-csrf-token", &self.session.csrf)
    }

    fn in_scope(&self, workspace: &str, cluster: &str, revision: u64) -> bool {
        workspace == self.scope.workspace.to_string()
            && cluster == self.scope.cluster.to_string()
            && (1..=MAX_REVISION).contains(&revision)
    }

    async fn read(&self) -> Result<Configuration, Failure> {
        let response = self
            .authenticated(self.client.get(format!("{}/configuration", self.path)))
            .send()
            .await
            .map_err(|_| fail(1, "READ_FAILED"))?;
        if response.status() != StatusCode::OK {
            return Err(rejection(response).await);
        }
        let invalid = || fail(1, "INVALID_CONFIGURATION");
        let mut config: Configuration = bounded_json(response)
            .await
            .ok()
            .flatten()
            .ok_or_else(invalid)?;
        if !self.in_scope(&config.workspace_id, &config.cluster_id, config.revision)
            || !validate(&config.name, &mut config.targets)
        {
            return Err(invalid());
        }
        Ok(config)
    }

    async fn apply(&self, desired: Desired) -> Result<Value, Failure> {
        let unknown = || {
            fail(
                5,
                "WRITE_UNCONFIRMED inspect cluster get-config before retrying",
            )
        };
        let response = self
            .authenticated(self.client.put(self.path.clone()))
            .json(&desired)
            .send()
            .await;
        let receipt = match response {
            Ok(response)
                if matches!(
                    response.status(),
                    StatusCode::CONFLICT | StatusCode::TOO_MANY_REQUESTS
                ) =>
            {
                let mut error = rejection(response).await;
                if let Ok(current) = self.read().await {
                    error
                        .message
                        .push_str(&format!(" revision={}", current.revision));
                }
                error
                    .message
                    .push_str(" inspect cluster get-config before retrying");
                return Err(error);
            }
            Ok(response)
                if response.status().is_client_error()
                    && response.status() != StatusCode::REQUEST_TIMEOUT
                    || response.status().is_redirection() =>
            {
                return Err(rejection(response).await)
            }
            Ok(response) if response.status().is_success() => {
                let status = response.status().as_u16();
                // A truncated transport can be reconciled by a read. A complete
                // but invalid acknowledgement must never be treated as success.
                match bounded_json::<Receipt>(response).await {
                    Err(_) => Ok(None),
                    Ok(receipt) => receipt
                        .filter(|r| {
                            let expected = desired.expected_revision;
                            self.in_scope(&r.workspace_id, &r.cluster_id, r.revision)
                                && match (status, r.result.as_str()) {
                                    (201, "CREATED") => expected == 0 && r.revision == 1,
                                    (200, "UPDATED") => expected > 0 && r.revision == expected + 1,
                                    (200, "UNCHANGED") => r.revision >= expected,
                                    _ => false,
                                }
                        })
                        .map(Some)
                        .ok_or_else(unknown),
                }
            }
            _ => Ok(None),
        };
        // Only a full readback can confirm a lost acknowledgement, never a
        // revision, target count or name alone. No branch resends the write.
        let actual = self.read().await.map_err(|_| unknown())?;
        if actual.name != desired.name
            || actual.targets != desired.targets
            || actual.revision < desired.expected_revision
        {
            return Err(unknown());
        }
        if let Some(receipt) = receipt? {
            if receipt.revision != actual.revision {
                return Err(unknown());
            }
            return Ok(json!(receipt));
        }
        Ok(json!({
            "workspaceId": actual.workspace_id, "clusterId": actual.cluster_id,
            "revision": actual.revision, "confirmedBy": "CONFIGURATION_READBACK"
        }))
    }
}

async fn bounded_json<T: DeserializeOwned>(mut response: Response) -> reqwest::Result<Option<T>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(decode(&bytes))
}

async fn rejection(response: Response) -> Failure {
    let status = response.status();
    let exit = match status.as_u16() {
        409 => 4,
        400..=499 => 3,
        _ => 1,
    };
    // Only publish allowlisted codes, never a remote message or endpoint.
    let code = bounded_json::<opsweave_contracts::ApiErrorBody>(response)
        .await
        .ok()
        .flatten()
        .map(|e| e.code);
    match code.as_deref() {
        Some(
            code @ ("INVALID_REQUEST"
            | "BODY_TOO_LARGE"
            | "UNSUPPORTED_MEDIA_TYPE"
            | "UNAUTHENTICATED"
            | "CSRF_FAILED"
            | "APPLICATION_FORBIDDEN"
            | "APPLICATION_PERMISSION_FORBIDDEN"
            | "FORBIDDEN"
            | "CLUSTER_NOT_FOUND"
            | "OBSERVATION_DISABLED"
            | "BUSINESS_ROUTE_NOT_BUILT"
            | "REVISION_CONFLICT"
            | "IDENTITY_CONFLICT"
            | "TARGET_OMITTED"
            | "PROFILE_IN_USE"
            | "COLLECTOR_CONFLICT"
            | "OBSERVATION_READ_ONLY"
            | "PROFILE_NOT_APPROVED"
            | "OBSERVATION_CAPACITY"
            | "READ_RATE_LIMITED"
            | "MANAGEMENT_RATE_LIMITED"
            | "OBSERVATION_UNAVAILABLE"
            | "INTERNAL"),
        ) => fail(exit, code),
        _ => fail(exit, &format!("CLUSTER_HTTP_{}", status.as_u16())),
    }
}

impl Command {
    pub async fn run(self, requested: Option<&str>) -> Result<Value, Failure> {
        match self {
            Self::Template { file } => template(file),
            Self::GetConfig { scope } => Ok(json!(Endpoint::new(scope, requested)?.read().await?)),
            Self::Apply { scope, file } => {
                let desired = read_desired(file)?;
                Endpoint::new(scope, requested)?.apply(desired).await
            }
        }
    }
}
