use crate::config::Args;
use crate::docker::{container_name, CacheRejection, ContainerInfo, DockerAdapter, Ownership};
use crate::logs::{parse_docker_log_line, parse_level, LogBuffer};
use anyhow::Context;
use chrono::Utc;
use opsweave_contracts::{
    DesiredNodeState, DesiredWorkload, InstanceObservation, InstanceState, LogChannel,
    NodeEnrollRequest, NodeEnrollResponse, NodeHeartbeatRequest, NodeStatus, ResourceSnapshot,
    RuntimeInfo,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex as StdMutex,
};
use std::time::{Duration, Instant};
use tokio::sync::{watch, RwLock};
use uuid::Uuid;

pub const ADAPTER_VERSION: &str = "opsweave-node/0.0.1+docker-cli";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub node_id: Uuid,
    pub credential: String,
    pub data_token: String,
    pub generation: i64,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeState {
    Starting,
    Ready,
    Unhealthy,
    Stopped,
    Failed,
}

impl RuntimeState {
    pub fn as_contract(self) -> InstanceState {
        match self {
            RuntimeState::Starting => InstanceState::Starting,
            RuntimeState::Ready => InstanceState::Ready,
            RuntimeState::Unhealthy => InstanceState::Unhealthy,
            RuntimeState::Stopped => InstanceState::Stopped,
            RuntimeState::Failed => InstanceState::Unhealthy,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RuntimeStatus {
    pub state: RuntimeState,
    pub container_id: Option<String>,
    pub host_port: Option<u16>,
    pub restart_count: i32,
    pub error: Option<String>,
    pub observed_at: chrono::DateTime<Utc>,
}

impl Default for RuntimeStatus {
    fn default() -> Self {
        Self {
            state: RuntimeState::Starting,
            container_id: None,
            host_port: None,
            restart_count: 0,
            error: None,
            observed_at: Utc::now(),
        }
    }
}

#[derive(Clone)]
pub struct InstanceRuntime {
    pub workload: DesiredWorkload,
    pub status: Arc<StdMutex<RuntimeStatus>>,
    pub logs: Arc<LogBuffer>,
    // One rejection invalidates this attempt, even if a concurrent health
    // check succeeds. Only the next verified container resets the latch.
    probe_rejected: watch::Sender<bool>,
}

impl InstanceRuntime {
    pub fn new(workload: DesiredWorkload) -> Self {
        Self {
            workload,
            status: Arc::new(StdMutex::new(RuntimeStatus::default())),
            logs: Arc::new(LogBuffer::new()),
            probe_rejected: watch::channel(false).0,
        }
    }

    pub fn set_state(&self, state: RuntimeState, error: Option<String>) {
        if let Ok(mut status) = self.status.lock() {
            if state == RuntimeState::Ready && *self.probe_rejected.borrow() {
                return;
            }
            // A STOPPED INSTANCE HAS NO CONTAINER, AND SAYING SO IS THE POINT.
            //
            // `container_id` is the Kernel's only evidence that a process may exist.
            // ADR-030 D4 makes it load-bearing: a failed candidate whose instance
            // still references a container is not auto-reclaimed. Leaving the id of a
            // container that has gone would make that check permanently pessimistic -
            // every stopped instance would look like it might still be running, and
            // nothing would ever be reclaimable.
            //
            // Cleared here rather than at each of the six call sites, because a
            // seventh caller would otherwise reintroduce the stale id silently.
            if matches!(state, RuntimeState::Stopped) {
                status.container_id = None;
                status.host_port = None;
            }
            status.state = state;
            status.error = error;
            status.observed_at = Utc::now();
        }
    }

    fn reject_probe_binding(&self, id: &str) {
        if let Ok(mut status) = self.status.lock() {
            if matches!(status.state, RuntimeState::Ready | RuntimeState::Unhealthy)
                && status.container_id.as_deref() == Some(id)
            {
                status.state = RuntimeState::Unhealthy;
                status.error = Some("CACHE_PROBE_BINDING_UNAVAILABLE".into());
                status.observed_at = Utc::now();
                self.probe_rejected.send_replace(true);
            }
        }
    }

    pub fn status_copy(&self) -> RuntimeStatus {
        self.status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_default()
    }
}

pub struct Shared {
    pub args: Args,
    pub http: reqwest::Client,
    pub docker: DockerAdapter,
    pub docker_version: String,
    pub identity: RwLock<Identity>,
    pub desired: RwLock<DesiredNodeState>,
    pub runtimes: Arc<RwLock<HashMap<Uuid, InstanceRuntime>>>,
    pub tasks: Arc<tokio::sync::Mutex<HashMap<Uuid, TaskEntry>>>,
    pub lifecycle: Arc<tokio::sync::Mutex<()>>,
    pub metrics: Arc<StdMutex<MetricsState>>,
    pub quarantined: Arc<AtomicBool>,
    pub quarantine_error: Arc<StdMutex<Option<String>>>,
    pub lease_deadline: Arc<StdMutex<Option<Instant>>>,
    /// Set exactly once by the Unix signal handler; all supervision loops observe it.
    pub shutdown: Arc<tokio::sync::watch::Sender<bool>>,
    /// Parsed `OPSWEAVE_CONTAINER_LABELS`, stamped on every container this node
    /// creates so a caller can scope cleanup to its own install even when node
    /// ids collide.
    pub extra_container_labels: Vec<String>,
}

pub struct TaskEntry {
    pub cancel: watch::Sender<bool>,
    pub generation: i64,
}

#[derive(Default)]
#[allow(dead_code)]
pub struct MetricsState {
    previous_cpu: Option<(u64, u64)>,
    #[cfg(target_os = "linux")]
    previous_network: Option<crate::network::Sample>,
}

pub async fn enroll(args: &Args, http: &reqwest::Client) -> anyhow::Result<Identity> {
    let state_file = state_file(args);
    if let Some(identity) = load_identity(&state_file)? {
        let mut identity = identity;
        identity.generation += 1;
        save_identity(&state_file, &identity)?;
        tracing::info!(node_id = %identity.node_id, generation = identity.generation, "loaded node identity");
        return Ok(identity);
    }
    let token = args.enrollment_token.clone().ok_or_else(|| {
        anyhow::anyhow!(
            "no node identity at {} and OPSWEAVE_ENROLLMENT_TOKEN is not set",
            state_file.display()
        )
    })?;
    let request = NodeEnrollRequest {
        token,
        name: args.node_name.clone(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        labels: args.label_map(),
        capabilities: args.capabilities(),
    };
    let response = http
        .post(format!(
            "{}/api/v1/node-enrollment/redeem",
            args.kernel_url.trim_end_matches('/')
        ))
        .json(&request)
        .send()
        .await?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        anyhow::bail!("node enrollment failed ({status}): {body}");
    }
    let enrolled: NodeEnrollResponse = response.json().await?;
    let identity = Identity {
        node_id: enrolled.node_id,
        credential: enrolled.credential,
        data_token: enrolled.data_token,
        generation: 1,
        name: args.node_name.clone(),
    };
    // The enrolment token was consumed by the call above - the Kernel will refuse
    // it a second time. If the identity cannot be persisted, this node has no way
    // back: it will retry with a spent token on every restart until an operator
    // issues a new one. That is a state worth naming loudly rather than reporting
    // as a generic write error.
    save_identity(&state_file, &identity).map_err(|error| {
        anyhow::anyhow!(
            "enrolled as node {} but could not persist the identity to {}: {error}. \
             The enrolment token is now SPENT - issue a new one (opsctl node-token) \
             and restart this node; it cannot recover on its own.",
            identity.node_id,
            state_file.display()
        )
    })?;
    tracing::info!(node_id = %identity.node_id, "node enrolled");
    Ok(identity)
}

fn state_file(args: &Args) -> PathBuf {
    args.state_dir.join("node-identity.json")
}

/// The outcome of establishing this installation's Docker ownership identity.
#[derive(Debug, Clone)]
pub struct InstallationIdentity {
    pub installation_id: String,
    /// True when the operator chose `reinitialize`. The state directory is a
    /// clone, so the Kernel node identity in it belongs to the original and must
    /// not be reused. ADR-023 §2.2a.
    pub discard_node_identity: bool,
}

/// A reinitialize that has begun but not committed.
///
/// Written to disk BEFORE any identity file is touched, and removed only after
/// the new Kernel identity is durably persisted. Every start reads it first, so
/// a crash, a failed enrolment or a killed process leaves a directory that says
/// "this was mid-reinitialize" rather than one that silently looks settled.
///
/// Why this exists: the first implementation relied on restoring the old
/// `node-identity.json` from memory when enrolment failed. That restore does not
/// run if the process dies, and it also never undid the new `installation-id`
/// and binding - so the next start found a matching binding, concluded the
/// directory was settled, and loaded the *original's* Kernel identity. Measured
/// before the fix: a failed reinitialize followed by a plain restart rewrote
/// node A's data endpoint.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationRecord {
    /// Identity inherited from the installation this directory was cloned from.
    pub inherited_installation_id: String,
    /// The Kernel node id inherited with it, when the migration recorded one.
    ///
    /// A migration is only finished when BOTH halves are new. The installation
    /// id alone is not enough: C1.2.3's crash path could leave a fresh
    /// `installation-id` beside the original's `node-identity.json`, and
    /// clearing the marker there would settle the directory into the original's
    /// Kernel identity - the very defect C1.2.2 and C1.2.3 exist to close.
    /// `None` means it was not recorded (a marker written by C1.2.3, or before
    /// this field existed), in which case the installation identity is checked
    /// on its own.
    #[serde(default)]
    pub inherited_node_id: Option<String>,
    pub started_at: String,
}

fn migration_path(args: &Args) -> PathBuf {
    args.state_dir.join("reinitialize-in-progress.json")
}

/// Read a pending reinitialize, if any.
pub fn pending_migration(args: &Args) -> anyhow::Result<Option<MigrationRecord>> {
    let path = migration_path(args);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| {
                format!(
                    "read the reinitialize marker at {}; this directory may be mid-migration \
                     and cannot be started until it is known",
                    path.display()
                )
            })
        }
    };
    let record = serde_json::from_slice(&bytes).with_context(|| {
        format!(
            "the reinitialize marker at {} is not valid; this directory may be mid-migration",
            path.display()
        )
    })?;
    Ok(Some(record))
}

/// Record that a reinitialize has started. Durable before it returns.
fn begin_migration(args: &Args, inherited_installation_id: &str) -> anyhow::Result<()> {
    let record = MigrationRecord {
        inherited_installation_id: inherited_installation_id.to_string(),
        inherited_node_id: node_id_on_disk(args),
        started_at: chrono::Utc::now().to_rfc3339(),
    };
    let path = migration_path(args);
    write_atomic(&path, &serde_json::to_vec_pretty(&record)?).with_context(|| {
        format!(
            "record the start of reinitialize at {}; nothing was changed",
            path.display()
        )
    })?;
    Ok(())
}

/// The Kernel node id the directory carries right now, if it carries one.
///
/// Recorded at the start of a migration and re-read before committing it, so
/// `commit_migration` can tell whether the Kernel half actually happened. A
/// missing or unreadable file is `None`: this is a record, not a gate, and
/// `begin_migration` must not fail because the file it is about to set aside is
/// already gone.
fn node_id_on_disk(args: &Args) -> Option<String> {
    let bytes = std::fs::read(state_file(args)).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value.get("nodeId")?.as_str().map(str::to_string)
}

/// Clear the marker: the new identity is committed and durable.
///
/// Refuses unless BOTH halves of the migration are new. Clearing the marker is
/// the one operation that makes a half-migrated directory look settled, so it is
/// the one place worth checking twice:
///
///   * `installation-id` must exist, be valid, and differ from the inherited id.
///     Otherwise the clone keeps the original's Docker ownership token and every
///     cleanup scoped to that token reaches the original's containers.
///   * `node-identity.json` must not still hold the inherited node id.
///     Otherwise the next start resumes as the original node - the defect C1.2.3
///     fixed on the failure path, closed here on the success path.
///
/// A marker written by C1.2.3 has no `inheritedNodeId`, so the second check is
/// skipped for it; the first still holds, and `commit_migration` is only reached
/// after an enrolment that replaced the identity. ADR-023 §2.5.
pub fn commit_migration(args: &Args) -> anyhow::Result<()> {
    let Some(record) = pending_migration(args)? else {
        // Nothing to commit. The marker is already gone, which is the state the
        // caller wants, so this is a success rather than an error.
        return Ok(());
    };
    let identity_path = args.state_dir.join("installation-id");
    let current = std::fs::read_to_string(&identity_path)
        .with_context(|| format!("read {}", identity_path.display()))?;
    let current = current.trim();
    if !is_valid_installation_id(current) {
        anyhow::bail!(
            "INSTALLATION_MIGRATION_IN_PROGRESS: {} holds {current:?}, not an installation id, \
             so the migration cannot be committed",
            identity_path.display()
        );
    }
    if current == record.inherited_installation_id {
        anyhow::bail!(
            "INSTALLATION_MIGRATION_IN_PROGRESS: the migration cannot be committed while {} \
             still holds the INHERITED installation id {}. The clone would keep the original's \
             Docker ownership token, so a cleanup scoped to that token would reach the \
             original's containers. Continue the migration instead.",
            identity_path.display(),
            record.inherited_installation_id
        );
    }
    if let Some(inherited_node_id) = record.inherited_node_id.as_deref() {
        if node_id_on_disk(args).as_deref() == Some(inherited_node_id) {
            anyhow::bail!(
                "INSTALLATION_MIGRATION_IN_PROGRESS: the migration cannot be committed while {} \
                 still holds the inherited Kernel node identity {}. The next start would resume \
                 as the original node. Enrol as a new node first.",
                state_file(args).display(),
                inherited_node_id
            );
        }
    }
    let path = migration_path(args);
    remove_durable(&path)
        .with_context(|| format!("clear the reinitialize marker at {}", path.display()))
}

/// Remove a file and make the removal durable.
///
/// `remove_file` alone returns once the directory entry is gone from the page
/// cache. A power cut before the directory is written back can bring the marker
/// back, and bringing back a marker is only annoying - but the same call is used
/// for the identity files during a migration, where bringing one back means the
/// clone keeps the original's token. Sync the parent so "the file is gone" is a
/// fact and not a buffered intention.
fn remove_durable(path: &Path) -> anyhow::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("remove {}", path.display())),
    }
    sync_dir_of(path)
}

/// Flush a directory so renames and unlinks inside it survive power loss.
///
/// POSIX gives no ordering between a file's contents and its directory entry
/// unless the directory itself is synced. This is the step that makes the
/// reinitialize marker precede the destructive work that follows it.
///
/// Off Unix, and on filesystems where a directory cannot be opened for syncing,
/// this is a no-op - and then the durability claim in ADR-023 §2.5 does not
/// hold. It says so rather than implying otherwise.
#[cfg(unix)]
fn sync_dir_of(path: &Path) -> anyhow::Result<()> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    match std::fs::File::open(parent) {
        Ok(dir) => dir
            .sync_all()
            .with_context(|| format!("sync the directory {}", parent.display())),
        Err(error) => Err(error)
            .with_context(|| format!("open the directory {} to sync it", parent.display())),
    }
}

#[cfg(not(unix))]
fn sync_dir_of(_path: &Path) -> anyhow::Result<()> {
    Ok(())
}

/// Write `bytes` to `path` atomically and durably, replacing whatever was there.
///
/// Order, and why each step is where it is:
///
///   1. write the whole content to a uniquely named temporary file
///   2. `sync_all` it - the content must be on disk before any name points at it
///   3. `rename` over the destination - atomic; a reader sees old or new, never
///      a half-written file
///   4. sync the parent directory - without this the rename is only a page-cache
///      intention and a power cut can leave the OLD content under the name
///
/// Step 4 is the one that was missing. Under normal exit and SIGKILL the page
/// cache is still the kernel's, so a rename that returned is visible to every
/// process and survives the process dying; only power loss needs the sync. The
/// distinction is in ADR-023 §2.5, and the shift from one to the other is what
/// "durable" means here.
fn write_atomic(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("tmp.{}", Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> anyhow::Result<()> {
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temporary);
        return Err(error)
            .with_context(|| format!("write the temporary file for {}", path.display()));
    }
    // The publish step needs the same cleanup the write step has. Before this,
    // a failed `rename` returned with the temporary file still on disk: a
    // directory that accumulates `*.tmp.<uuid>` files after every failed
    // publish, with nothing to say they are debris rather than state.
    //
    // Deliberately NOT removed here: the target. A rename that failed because
    // the target is a directory (EISDIR) or because the caller lost permission
    // must leave the old value exactly as it was - deleting it would turn a
    // refused write into data loss.
    if let Err(error) = std::fs::rename(&temporary, path) {
        let cleanup = std::fs::remove_file(&temporary);
        return Err(error).with_context(|| match cleanup {
            Ok(()) => format!("publish {} (temporary file removed)", path.display()),
            // Both errors, because the second one decides whether the debris is
            // still there. Reporting only the rename would leave a caller
            // guessing about a file it may need to clean up by hand.
            Err(cleanup_error) => format!(
                "publish {} (the temporary file {} could not be removed either: {})",
                path.display(),
                temporary.display(),
                cleanup_error
            ),
        });
    }
    sync_dir_of(path)
}

/// What the operator says a mismatched binding means. See ADR-023 §2.2.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdentityAction {
    /// Unset: a mismatch is a hard error.
    None,
    /// The directory moved or was restored over. Keep the id, re-record the
    /// binding.
    Accept,
    /// This directory is a clone. Mint a new id; the original keeps its
    /// containers.
    Reinitialize,
}

impl IdentityAction {
    pub fn from_env() -> anyhow::Result<Self> {
        match std::env::var("OPSWEAVE_INSTALLATION_ID_ACTION") {
            Err(std::env::VarError::NotPresent) => Ok(Self::None),
            Err(std::env::VarError::NotUnicode(_)) => {
                anyhow::bail!("OPSWEAVE_INSTALLATION_ID_ACTION is not valid UTF-8")
            }
            Ok(value) => match value.trim().to_ascii_lowercase().as_str() {
                "" => Ok(Self::None),
                "accept" => Ok(Self::Accept),
                "reinitialize" => Ok(Self::Reinitialize),
                other => anyhow::bail!(
                    "OPSWEAVE_INSTALLATION_ID_ACTION={other:?} is not a recognised action; \
                     use `accept` (this directory is the same installation, moved or restored) \
                     or `reinitialize` (this directory is a clone and is a new installation)"
                ),
            },
        }
    }
}

/// Device and inode of a state directory, the two values a copy cannot preserve.
#[cfg(unix)]
fn directory_identity(dir: &Path) -> anyhow::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(dir)
        .with_context(|| format!("stat the node state directory {}", dir.display()))?;
    Ok((meta.dev(), meta.ino()))
}

#[cfg(not(unix))]
fn directory_identity(dir: &Path) -> anyhow::Result<(u64, u64)> {
    // The binding still exists off Unix so the file format is portable, but it
    // cannot detect a clone there. Say so rather than pretending.
    tracing::warn!(
        dir = %dir.display(),
        "installation identity binding cannot detect a copied state directory on this \
         platform; a clone will share this installation's ownership token"
    );
    Ok((0, 0))
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallationBinding {
    installation_id: String,
    state_dir_device: u64,
    state_dir_inode: u64,
    #[serde(default)]
    recorded_at: Option<String>,
}

fn binding_path(args: &Args) -> PathBuf {
    args.state_dir.join("installation-binding.json")
}

fn write_binding(args: &Args, token: &str) -> anyhow::Result<()> {
    let (device, inode) = directory_identity(&args.state_dir)?;
    let binding = InstallationBinding {
        installation_id: token.to_string(),
        state_dir_device: device,
        state_dir_inode: inode,
        recorded_at: Some(chrono::Utc::now().to_rfc3339()),
    };
    // The binding is a *record*, not a claim: `accept` rewrites it and a
    // concurrent mint reads the winner's id and records it. Replace it
    // atomically. The identity file is the opposite - it must never be
    // replaced, which is what `write_private`'s create_new enforces.
    let path = binding_path(args);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // A fixed `.tmp` name made concurrent starts fight: one rename moved the
    // temporary file out from under another writer, which then failed with
    // ENOENT - and the identity it had just minted had no binding at all.
    // Unique per write, so each rename is independent.
    let temporary = path.with_extension(format!("tmp.{}", Uuid::new_v4()));
    std::fs::write(&temporary, serde_json::to_vec_pretty(&binding)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temporary, &path)
        .with_context(|| format!("write the installation binding at {}", path.display()))?;
    Ok(())
}

/// Write a file that only this user can read, atomically, without ever
/// replacing an existing one.
///
/// `create_new` alone is not enough, and CI proved it: it reserves the *name*
/// atomically but fills it in a second step, so a concurrent Node that lost the
/// reserved the name and read it before `write_all` landed saw an EMPTY file and
/// failed with `is not a valid installation id ("")`. Measured on the first CI
/// run of `concurrent_mints_agree_on_one_identity`.
///
/// The content is written to a unique temporary file, synced, and then published
/// with `hard_link`, which fails with `AlreadyExists` when the target is there.
/// A reader therefore only ever sees a complete file: the name either points at
/// fully-written content or does not exist.
fn write_private(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("pub.{}", Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> anyhow::Result<()> {
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temporary);
        return Err(error)
            .with_context(|| format!("write the temporary file for {}", path.display()));
    }
    // Publish. `hard_link` is the atomic "create only if absent" primitive that
    // also carries the complete content, which `create_new` + `write` does not.
    let published = std::fs::hard_link(&temporary, path);
    let _ = std::fs::remove_file(&temporary);
    published.with_context(|| format!("publish {}", path.display()))?;
    Ok(())
}

/// Read, mint, or re-adopt this installation's ownership token.
///
/// The token is stored next to the enrolment identity rather than in the
/// database: a restored database is one of the ways two installations come to
/// share a node id, so a token kept there would be reproduced with the
/// collision and prove nothing.
///
/// A token alone is not enough. A full `cp -a` of the state directory carries
/// the token *and* the node identity, and then the clone answers "yes" to every
/// ownership question. The binding records the device and inode the token was
/// minted in - values a copy cannot preserve - so a clone is detected rather
/// than trusted. See ADR-023.
pub fn load_or_create_installation_id(args: &Args) -> anyhow::Result<InstallationIdentity> {
    load_or_create_installation_id_with(args, IdentityAction::from_env()?)
}

pub fn load_or_create_installation_id_with(
    args: &Args,
    action: IdentityAction,
) -> anyhow::Result<InstallationIdentity> {
    let path = args.state_dir.join("installation-id");

    // A pending reinitialize overrides everything below.
    //
    // Without this, a failed migration left a NEW installation-id and a NEW
    // binding that matched their own directory, so the binding comparison
    // concluded the directory was settled and returned
    // `discard_node_identity: false` - and the node then loaded the *original's*
    // Kernel identity. The marker is written before any file is touched and
    // cleared only after the new identity is durable, so its presence means
    // "this directory is mid-reinitialize" regardless of what the other files
    // now say.
    if let Some(record) = pending_migration(args)? {
        return finish_or_continue_migration(args, action, record, &path);
    }

    // Only `NotFound` means "absent". Every other read error used to fall
    // through to "mint a new one", which on an unreadable directory silently
    // produced a second identity and orphaned everything the first owned.
    let existing = match std::fs::read_to_string(&path) {
        Ok(value) => Some(value),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(error).with_context(|| {
                format!(
                    "cannot read the existing installation identity at {}; refusing to mint \
                     a second one, which would orphan every container this installation owns",
                    path.display()
                )
            })
        }
    };

    let Some(existing) = existing else {
        let minted = mint_installation_id(args, &path)?;
        return Ok(InstallationIdentity {
            installation_id: minted,
            discard_node_identity: false,
        });
    };
    let token = existing.trim();
    if !is_valid_installation_id(token) {
        anyhow::bail!(
            "{} exists but is not a valid installation id ({:?}); refusing to mint a second \
             one, because that would orphan every container this installation already owns",
            path.display(),
            token
        );
    }
    let token = token.to_string();

    let (device, inode) = directory_identity(&args.state_dir)?;
    let binding = read_binding(args)?;
    match binding {
        Some(binding)
            if binding.installation_id == token
                && binding.state_dir_device == device
                && binding.state_dir_inode == inode =>
        {
            Ok(InstallationIdentity {
                installation_id: token,
                discard_node_identity: false,
            })
        }
        Some(binding) if binding.installation_id != token => {
            // Identity file and binding disagree. One of them was edited or
            // partially restored; neither can be trusted to say what this
            // installation may delete.
            anyhow::bail!(
                "INSTALLATION_IDENTITY_CONFLICT: {} carries installation id {token} but the \
                 binding in {} names {}. Refusing to guess which is this installation's. \
                 Restore both files from the same backup, or set \
                 OPSWEAVE_INSTALLATION_ID_ACTION=reinitialize to treat this directory as a \
                 new installation.",
                path.display(),
                binding_path(args).display(),
                binding.installation_id
            )
        }
        Some(binding) => {
            // Same token, different directory: this is a copy of the state dir
            // the identity was minted in (or a restore into a new place). Which
            // one it is cannot be read off disk - only the operator knows.
            match action {
                IdentityAction::None => anyhow::bail!(
                    "INSTALLATION_IDENTITY_CONFLICT: {} was created in a directory with \
                     device/inode {}/{} but is now read from {}/{}. This directory is a COPY \
                     of the one the identity was minted in - a backup restored elsewhere, or \
                     a full clone - and two installations sharing one ownership token can \
                     delete each other's containers. Nothing was changed.\n  \
                     If this is the same installation moved or restored over: \
                     OPSWEAVE_INSTALLATION_ID_ACTION=accept\n  \
                     If this is a clone that must be its own installation: \
                     OPSWEAVE_INSTALLATION_ID_ACTION=reinitialize\n\
                     See ADR-023.",
                    path.display(),
                    binding.state_dir_device,
                    binding.state_dir_inode,
                    device,
                    inode
                ),
                IdentityAction::Accept => {
                    tracing::warn!(
                        installation_id = %token,
                        "this state directory is a copy; accepting the existing installation \
                         identity for it. Containers of the copy's original installation are \
                         now indistinguishable from this one's."
                    );
                    write_binding(args, &token)?;
                    Ok(InstallationIdentity {
                        installation_id: token,
                        discard_node_identity: false,
                    })
                }
                IdentityAction::Reinitialize => {
                    tracing::warn!(
                        previous = %token,
                        "reinitializing: this state directory is a clone and becomes a new \
                         installation. Containers created with the previous identity are left \
                         to the installation that still owns them."
                    );
                    // Durable record FIRST. Everything below is destructive, and
                    // without a marker a failure halfway leaves a directory that
                    // looks settled - which is exactly how a failed reinitialize
                    // used to end with the next start adopting the original's
                    // Kernel identity.
                    begin_migration(args, &token)?;
                    // Both files must go, or the next start reads the old token
                    // (or the old binding) again and asks the same question.
                    // Removed identity-first: a crash between the two leaves a
                    // binding with no identity, which mints cleanly, rather than
                    // an identity with a stale binding, which does not.
                    std::fs::remove_file(&path).with_context(|| {
                        format!("remove the inherited identity at {}", path.display())
                    })?;
                    let binding = binding_path(args);
                    match std::fs::remove_file(&binding) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => {
                            return Err(error).with_context(|| {
                                format!("remove the inherited binding at {}", binding.display())
                            })
                        }
                    }
                    let minted = mint_installation_id(args, &path)?;
                    Ok(InstallationIdentity {
                        installation_id: minted,
                        // The Kernel identity in this directory belongs to the
                        // installation this one was cloned from.
                        discard_node_identity: true,
                    })
                }
            }
        }
        None => {
            // Pre-C1.2.1 state directory: identity but no binding. It cannot be
            // verified, so adopt the directory it is in. This is the only silent
            // path, and ADR-023 §2.3 records why it exists and what it cannot
            // detect.
            tracing::warn!(
                installation_id = %token,
                "no installation binding found; adopting {} as the directory this identity \
                 belongs to. A clone made before this version cannot be detected.",
                args.state_dir.display()
            );
            write_binding(args, &token)?;
            Ok(InstallationIdentity {
                installation_id: token,
                discard_node_identity: false,
            })
        }
    }
}

/// A start that finds a pending reinitialize.
///
/// No path through this function may end with the inherited Kernel identity in
/// use. Every branch either continues the migration (`discard_node_identity:
/// true`) or refuses.
fn finish_or_continue_migration(
    args: &Args,
    action: IdentityAction,
    record: MigrationRecord,
    path: &Path,
) -> anyhow::Result<InstallationIdentity> {
    let current = std::fs::read_to_string(path).ok();
    let current = current.as_deref().map(str::trim).unwrap_or("");
    tracing::warn!(
        inherited = %record.inherited_installation_id,
        current = %current,
        started_at = %record.started_at,
        "this directory has an unfinished reinitialize; continuing it"
    );
    if action == IdentityAction::Accept {
        // `accept` means "this is the same installation, moved or restored".
        // That contradicts a half-finished clone migration; guessing which the
        // operator meant is how identities get mixed.
        anyhow::bail!(
            "INSTALLATION_MIGRATION_IN_PROGRESS: this directory has an unfinished \
             reinitialize (started {}). OPSWEAVE_INSTALLATION_ID_ACTION=accept would keep \
             the inherited identity, which is the opposite of what this directory was \
             being migrated to. Finish the reinitialize with a new enrolment token, or \
             restore the directory from a backup taken before it began.",
            record.started_at
        );
    }
    if current.is_empty() {
        // The previous attempt died between removing the identity and minting
        // the next one. Start that step again and continue as a clone.
        finish_migration_remove_binding(args)?;
        let minted = mint_installation_id(args, path)?;
        return Ok(InstallationIdentity {
            installation_id: minted,
            discard_node_identity: true,
        });
    }
    if !is_valid_installation_id(current) {
        anyhow::bail!(
            "INSTALLATION_MIGRATION_IN_PROGRESS: {} holds {current:?}, which is not a valid \
             installation id, and a reinitialize started at {} never finished. Refusing to \
             guess which identity this directory should have.",
            path.display(),
            record.started_at
        );
    }
    // Either still the inherited id (the mint never happened) or a new one
    // (it did) - except that the first case must NOT be returned as-is.
    //
    // C1.2.3 returned whatever was on disk here. When the process died between
    // `begin_migration()` and `remove_file(installation-id)`, that was the
    // INHERITED id: the clone finished its reinitialize keeping the original's
    // Docker ownership token, so every cleanup scoped to that token - the demo's
    // `demo_stop_containers`, the CI trap - reached the original's containers.
    // The Kernel half was replaced at the same time, which made the node look
    // isolated while the Docker half was not.
    //
    // Re-establishing the identity is exactly what the interrupted step would
    // have done, so doing it here is idempotent rather than a new path.
    if current == record.inherited_installation_id {
        tracing::warn!(
            inherited = %record.inherited_installation_id,
            "the unfinished reinitialize still carries the inherited installation identity; \
             completing the step it was interrupted at: minting this installation's own"
        );
        remove_durable(path)?;
        finish_migration_remove_binding(args)?;
        let minted = mint_installation_id(args, path)?;
        return Ok(InstallationIdentity {
            installation_id: minted,
            discard_node_identity: true,
        });
    }
    // A new id is on disk. Before trusting it, ask whether a binding attests it
    // TO THIS DIRECTORY - and if one does not, whether we can explain that.
    //
    // The lemma that makes the safe answer simple: while the marker is present
    // the node never reaches supervision. `commit_migration` refuses unless the
    // migration is complete, and `main` propagates that refusal, so no container
    // can carry an id that was minted during an uncommitted migration. An id
    // that no binding attests to this directory therefore owns nothing, and
    // replacing it can orphan nothing.
    //
    // The one state worth refusing is the one the node itself never writes: an
    // identity and a binding that attest the same directory but name each other
    // differently, with neither being the inherited id. That is an edited
    // directory, and guessing which half is true is how identities get mixed.
    let (device, inode) = directory_identity(&args.state_dir)?;
    let attested = match read_binding(args)? {
        Some(binding)
            if binding.installation_id == current
                && binding.state_dir_device == device
                && binding.state_dir_inode == inode =>
        {
            true
        }
        Some(binding)
            if binding.installation_id != record.inherited_installation_id
                && binding.state_dir_device == device
                && binding.state_dir_inode == inode =>
        {
            anyhow::bail!(
                "INSTALLATION_MIGRATION_IN_PROGRESS: {} holds installation id {current} but the \
                 binding names {}. Neither is the inherited id, so this is not a state the \
                 migration produces. Refusing to guess which identity this directory should \
                 have. Restore it from a backup, or delete installation-id and \
                 installation-binding.json to have the migration mint a new identity.",
                path.display(),
                binding.installation_id
            )
        }
        _ => false,
    };
    if !attested {
        tracing::warn!(
            installation_id = %current,
            "the unfinished reinitialize's identity is not attested by a binding for this \
             directory; minting one it can be held to"
        );
        remove_durable(path)?;
        finish_migration_remove_binding(args)?;
        let minted = mint_installation_id(args, path)?;
        return Ok(InstallationIdentity {
            installation_id: minted,
            discard_node_identity: true,
        });
    }
    // Both the installation half and the Kernel half must be new before the
    // marker may be cleared. The Kernel half is checked by `commit_migration` -
    // the caller that owns the enrolment - because this function runs before
    // the enrolment and cannot know its outcome.
    Ok(InstallationIdentity {
        installation_id: current.to_string(),
        discard_node_identity: true,
    })
}

fn finish_migration_remove_binding(args: &Args) -> anyhow::Result<()> {
    let binding = binding_path(args);
    match std::fs::remove_file(&binding) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error)
            .with_context(|| format!("remove the inherited binding at {}", binding.display())),
    }
}

fn read_binding(args: &Args) -> anyhow::Result<Option<InstallationBinding>> {
    let path = binding_path(args);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error)
                .with_context(|| format!("read the installation binding at {}", path.display()))
        }
    };
    let binding = serde_json::from_slice(&bytes).with_context(|| {
        format!(
            "the installation binding at {} is not valid JSON; it cannot say which directory \
             this identity belongs to",
            path.display()
        )
    })?;
    Ok(Some(binding))
}

fn mint_installation_id(args: &Args, path: &Path) -> anyhow::Result<String> {
    // NO `assert!(!path.exists())` here.
    //
    // There was one, and it contradicted the branch twenty lines below that
    // exists precisely to handle the case it forbade. The check is also useless:
    // it is a TOCTOU window, not a guarantee - two threads both observe "absent",
    // both enter, and only the atomic create decides the winner.
    //
    // Measured on `concurrent_mints_agree_on_one_identity` (8 threads, one state
    // dir, run on the `runtime-golden-path` job of PR #107):
    //
    //     thread '<unnamed>' panicked at runtime.rs:974:
    //     mint_installation_id must not be called when an identity exists
    //
    // The panic replaced the designed outcome. `write_private` opens with
    // `create_new`, so exactly one writer wins and the losers get `AlreadyExists`
    // - which the match below turns into "use the winner's id". That recovery is
    // the correct behaviour, it is documented there, and the assert made it
    // unreachable whenever the race was actually lost.
    //
    // The invariant that matters is kept: this function never OVERWRITES an
    // existing identity. It is enforced by `create_new` in the kernel, not by a
    // pre-flight `exists()` in userspace.
    let token = Uuid::new_v4().to_string();
    match write_private(path, token.as_bytes()) {
        Ok(()) => {}
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|io| io.kind() == std::io::ErrorKind::AlreadyExists) =>
        {
            // Another Node won the mint. Use its value rather than the one we
            // generated and failed to persist - the previous implementation
            // returned the loser's id and left the daemon labelled with it.
            let winner = std::fs::read_to_string(path)
                .with_context(|| format!("read the identity at {}", path.display()))?;
            let winner = winner.trim();
            if !is_valid_installation_id(winner) {
                anyhow::bail!(
                    "{} was created concurrently and is not a valid installation id ({:?})",
                    path.display(),
                    winner
                );
            }
            tracing::info!(
                installation_id = %winner,
                "another Node minted this installation identity first; adopting it"
            );
            write_binding(args, winner)?;
            return Ok(winner.to_string());
        }
        Err(error) => {
            return Err(error)
                .with_context(|| format!("create the installation identity at {}", path.display()))
        }
    }
    write_binding(args, &token)?;
    tracing::info!(
        installation_id = %token,
        path = %path.display(),
        "minted an installation identity; containers created before this point carry no \
         installation label and will be reported rather than swept"
    );
    Ok(token)
}

/// A UUID, which is what `load_or_create_installation_id` writes. Validated on
/// read so a truncated or hand-edited file cannot become a label wildcard.
fn is_valid_installation_id(value: &str) -> bool {
    Uuid::parse_str(value).is_ok()
}

/// Move the inherited Kernel identity aside so a fresh enrolment can happen.
///
/// Returns the bytes that were moved, so the caller can put them back if the
/// enrolment fails. `None` means there was no identity to move, which is a
/// normal first-run state and not an error.
pub fn set_aside_node_identity(args: &Args) -> anyhow::Result<Option<Vec<u8>>> {
    let path = state_file(args);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| {
                format!(
                    "read the inherited Kernel identity at {} before replacing it",
                    path.display()
                )
            })
        }
    };
    std::fs::remove_file(&path).with_context(|| {
        format!(
            "set aside the inherited Kernel identity at {}",
            path.display()
        )
    })?;
    tracing::warn!(
        path = %path.display(),
        "set aside the inherited Kernel identity; this clone must enrol as a new node"
    );
    Ok(Some(bytes))
}

/// Put back an identity that `set_aside_node_identity` moved.
///
/// Best effort by design: it runs on the failure path, where the caller is about
/// to exit with the original error. A restore that fails is logged; it must not
/// replace the reason the node could not start.
pub fn restore_node_identity(args: &Args, bytes: &[u8]) {
    let path = state_file(args);
    if let Err(error) = std::fs::write(&path, bytes) {
        tracing::error!(
            path = %path.display(),
            error = %error,
            "could not restore the previous Kernel identity; the directory is left as it was \
             after being set aside, and a fresh enrolment token is required"
        );
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    tracing::warn!(
        path = %path.display(),
        "restored the previous Kernel identity after the re-enrolment failed"
    );
}

fn load_identity(path: &Path) -> anyhow::Result<Option<Identity>> {
    if !path.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(path)?;
    let identity = serde_json::from_slice(&bytes)?;
    Ok(Some(identity))
}

fn save_identity(path: &Path, identity: &Identity) -> anyhow::Result<()> {
    // Durable, not merely atomic. The reinitialize marker may only be cleared
    // after this returns, and clearing it is what makes the directory settled -
    // so if this rename were still only a page-cache intention, a power cut
    // could restore the INHERITED node identity under a cleared marker, which
    // is precisely the state C1.2.3 exists to make unreachable.
    write_atomic(path, &serde_json::to_vec_pretty(identity)?)
        .with_context(|| format!("persist the node identity at {}", path.display()))
}

pub async fn lease_watchdog(shared: Arc<Shared>) {
    loop {
        if shared.quarantined.load(Ordering::SeqCst) {
            break;
        }
        let deadline = shared.lease_deadline.lock().ok().and_then(|value| *value);
        if let Some(deadline) = deadline {
            if Instant::now() >= deadline {
                quarantine(&shared, "node lease deadline expired").await;
                break;
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

pub async fn heartbeat_loop(shared: Arc<Shared>) {
    let mut orphans_cleaned = false;
    let mut last_success = Instant::now();
    let lease = Duration::from_secs(shared.args.lease_seconds.max(5));
    loop {
        if shared.quarantined.load(Ordering::SeqCst) {
            break;
        }
        let started = Instant::now();
        match send_heartbeat(&shared).await {
            Ok(interval) => {
                last_success = Instant::now();
                if let Ok(mut deadline) = shared.lease_deadline.lock() {
                    *deadline = Some(last_success + lease);
                }
                reconcile(shared.clone()).await;
                if !orphans_cleaned {
                    cleanup_orphans(&shared).await;
                    orphans_cleaned = true;
                }
                let elapsed = started.elapsed();
                let sleep = Duration::from_secs(interval.max(2)).saturating_sub(elapsed);
                tokio::time::sleep(sleep).await;
            }
            Err(HeartbeatError::Rejected(status, body))
                if status == 401 || status == 403 || status == 409 || status == 400 =>
            {
                tracing::error!(status = status, body = %body, "node credential rejected; quarantining workloads");
                quarantine(&shared, &format!("heartbeat rejected with {status}")).await;
                break;
            }
            Err(error) => {
                let expired = last_success.elapsed() >= lease;
                tracing::warn!(error = %error, expired, "node heartbeat failed");
                if expired {
                    quarantine(&shared, "node lease expired while Kernel was unreachable").await;
                    break;
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
}

enum HeartbeatError {
    Rejected(u16, String),
    Transport(anyhow::Error),
}

impl std::fmt::Display for HeartbeatError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Rejected(status, body) => write!(formatter, "rejected ({status}): {body}"),
            Self::Transport(error) => write!(formatter, "{error}"),
        }
    }
}

async fn send_heartbeat(shared: &Arc<Shared>) -> Result<u64, HeartbeatError> {
    let identity = shared.identity.read().await.clone();
    let snapshot = resource_snapshot(&shared.metrics, shared.args.network_scope == "host");
    let observations = collect_observations(shared).await;
    // Node status is the control-channel/adapter status. Instance readiness is
    // reported separately and must never make an otherwise healthy node
    // ineligible for placement.
    let status = NodeStatus::Ready;
    let request = NodeHeartbeatRequest {
        generation: identity.generation,
        observed_at: Utc::now(),
        status,
        resource_snapshot: snapshot,
        instances: observations,
        data_endpoint: shared.args.data_endpoint.clone(),
        runtime_adapter_version: format!("{ADAPTER_VERSION} docker/{}", shared.docker_version),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        labels: shared.args.label_map(),
        capabilities: shared.args.capabilities(),
    };
    let response = shared
        .http
        .post(format!(
            "{}/internal/v1/nodes/{}/heartbeat",
            shared.args.kernel_url.trim_end_matches('/'),
            identity.node_id
        ))
        .bearer_auth(&identity.credential)
        .json(&request)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|error| HeartbeatError::Transport(error.into()))?;
    if !response.status().is_success() {
        let status_code = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        return Err(HeartbeatError::Rejected(status_code, body));
    }
    let desired: DesiredNodeState = response
        .json()
        .await
        .map_err(|error| HeartbeatError::Transport(error.into()))?;
    let interval = desired.heartbeat_interval_seconds as u64;
    *shared.desired.write().await = desired;
    Ok(interval)
}

async fn quarantine(shared: &Arc<Shared>, reason: &str) {
    if shared.quarantined.swap(true, Ordering::SeqCst) {
        return;
    }
    tracing::error!(
        reason,
        "node entering quarantine; stopping all managed workloads"
    );
    let entries: Vec<TaskEntry> = {
        let mut tasks = shared.tasks.lock().await;
        tasks.drain().map(|(_, entry)| entry).collect()
    };
    for entry in entries {
        let _ = entry.cancel.send(true);
    }
    let node_id = shared.identity.read().await.node_id;
    let result = try_cleanup(shared, node_id, reason).await;
    match result {
        Ok(()) => {
            set_quarantine_error(shared, None);
            tracing::info!("quarantine cleanup confirmed no managed containers remain");
        }
        Err(error) => {
            tracing::error!(error = %error, "quarantine cleanup attempt failed; starting retry task");
            set_quarantine_error(shared, Some(error.clone()));
            mark_unhealthy(shared, &error);
            // Never scan/delete without the lifecycle barrier. Keep retrying
            // until the in-flight create/start leaves and a guarded sweep is
            // confirmed; the health endpoint exposes the unresolved state.
            tokio::spawn(cleanup_retry_loop(
                shared.clone(),
                node_id,
                reason.to_string(),
            ));
        }
    }
}

async fn try_cleanup(shared: &Arc<Shared>, node_id: Uuid, reason: &str) -> Result<(), String> {
    try_cleanup_with_timeout(
        shared,
        node_id,
        reason,
        Duration::from_secs(15),
        Duration::from_secs(45),
    )
    .await
}

async fn try_cleanup_with_timeout(
    shared: &Arc<Shared>,
    node_id: Uuid,
    reason: &str,
    lock_timeout: Duration,
    cleanup_timeout: Duration,
) -> Result<(), String> {
    let lifecycle_guard = tokio::time::timeout(lock_timeout, shared.lifecycle.lock())
        .await
        .map_err(|_| "QUARANTINE_CLEANUP_FAILED: lifecycle lock wait exceeded 15s".to_string())?;
    let result = tokio::time::timeout(cleanup_timeout, cleanup_locked(shared, node_id, reason))
        .await
        .map_err(|_| "QUARANTINE_CLEANUP_FAILED: cleanup exceeded 45s".to_string())?;
    drop(lifecycle_guard);
    result
}

async fn cleanup_retry_loop(shared: Arc<Shared>, node_id: Uuid, reason: String) {
    cleanup_retry_loop_with(
        shared,
        node_id,
        reason,
        Duration::from_secs(30),
        Duration::from_secs(45),
        Duration::from_secs(2),
    )
    .await;
}

async fn cleanup_retry_loop_with(
    shared: Arc<Shared>,
    node_id: Uuid,
    reason: String,
    lock_timeout: Duration,
    cleanup_timeout: Duration,
    retry_delay: Duration,
) {
    loop {
        if !shared.quarantined.load(Ordering::SeqCst) {
            return;
        }
        match tokio::time::timeout(lock_timeout, shared.lifecycle.lock()).await {
            Ok(lifecycle_guard) => {
                let result = tokio::time::timeout(
                    cleanup_timeout,
                    cleanup_locked(&shared, node_id, &reason),
                )
                .await;
                drop(lifecycle_guard);
                match result {
                    Ok(Ok(())) => {
                        set_quarantine_error(&shared, None);
                        tracing::info!("quarantine retry confirmed no managed containers remain");
                        return;
                    }
                    Ok(Err(error)) => {
                        set_quarantine_error(&shared, Some(error.clone()));
                        mark_unhealthy(&shared, &error);
                    }
                    Err(_) => {
                        let error = "QUARANTINE_CLEANUP_FAILED: retry exceeded 45s; host intervention may be required".to_string();
                        set_quarantine_error(&shared, Some(error.clone()));
                        mark_unhealthy(&shared, &error);
                    }
                }
            }
            Err(_) => {
                let error = "QUARANTINE_CLEANUP_FAILED: waiting for in-flight lifecycle operation; retrying".to_string();
                set_quarantine_error(&shared, Some(error.clone()));
                mark_unhealthy(&shared, &error);
            }
        }
        tokio::time::sleep(retry_delay).await;
    }
}

fn set_quarantine_error(shared: &Arc<Shared>, error: Option<String>) {
    if let Ok(mut slot) = shared.quarantine_error.lock() {
        *slot = error;
    }
}

fn mark_unhealthy(shared: &Arc<Shared>, error: &str) {
    if let Ok(runtimes) = shared.runtimes.try_read() {
        for runtime in runtimes.values() {
            runtime.set_state(RuntimeState::Unhealthy, Some(error.to_string()));
        }
    }
}

async fn cleanup_locked(shared: &Arc<Shared>, node_id: Uuid, reason: &str) -> Result<(), String> {
    let runtimes: Vec<InstanceRuntime> = shared.runtimes.read().await.values().cloned().collect();
    let mut failures: Vec<String> = Vec::new();
    for runtime in &runtimes {
        let name = container_name(node_id, runtime.workload.instance_id);
        if let Err(error) = shared.docker.stop_and_remove_owned(&name).await {
            failures.push(format!("{name}: {error}"));
        }
    }
    for attempt in 1..=3 {
        match shared.docker.list_managed(node_id).await {
            Ok(names) => {
                for name in names {
                    if let Err(error) = shared.docker.stop_and_remove_owned(&name).await {
                        failures.push(format!("{name}: {error}"));
                    }
                }
            }
            Err(error) => failures.push(format!("list managed containers: {error}")),
        }
        let remaining = shared
            .docker
            .list_managed(node_id)
            .await
            .map(|names| names.len())
            .unwrap_or(usize::MAX);
        if remaining == 0 {
            for runtime in &runtimes {
                runtime.set_state(RuntimeState::Stopped, Some(reason.to_string()));
            }
            return Ok(());
        }
        if attempt < 3 {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    let error = if failures.is_empty() {
        "QUARANTINE_CLEANUP_FAILED: managed containers may remain".to_string()
    } else {
        format!(
            "QUARANTINE_CLEANUP_FAILED: managed containers may remain: {}",
            failures.join("; ")
        )
    };
    // No confirmed cleanup: preserve an explicit failure state rather than
    // claiming the workload is STOPPED.
    for runtime in &runtimes {
        runtime.set_state(RuntimeState::Failed, Some(error.clone()));
    }
    Err(error)
}

async fn collect_observations(shared: &Arc<Shared>) -> Vec<InstanceObservation> {
    let runtimes = shared.runtimes.read().await;
    runtimes
        .values()
        .map(|runtime| {
            let status = runtime.status_copy();
            InstanceObservation {
                instance_id: runtime.workload.instance_id,
                deployment_id: runtime.workload.deployment_id,
                generation: runtime.workload.generation,
                state: status.state.as_contract(),
                observed_at: status.observed_at,
                container_id: status.container_id.clone(),
                image_digest: Some(runtime.workload.backend.image_ref.clone()),
                host_port: status.host_port,
                restart_count: status.restart_count,
                error: status.error.clone(),
                runtime_adapter_version: ADAPTER_VERSION.to_string(),
            }
        })
        .collect()
}

pub async fn reconcile(shared: Arc<Shared>) {
    if shared.quarantined.load(Ordering::SeqCst) {
        return;
    }
    let mut desired = shared.desired.read().await.clone();
    let direct = shared.docker.direct_ip().is_some();
    if direct && desired.desired.len() > 1 {
        // Do not select an arbitrary winner or race to reuse the single IP.
        tracing::warn!("CACHE_PROBE_AMBIGUOUS_DESIRED");
        desired.desired.clear();
    }
    let wanted: HashMap<Uuid, DesiredWorkload> = desired
        .desired
        .into_iter()
        .filter(|item| !direct || item.action == opsweave_contracts::DesiredAction::Start)
        .map(|workload| (workload.instance_id, workload))
        .collect();
    let mut tasks = shared.tasks.lock().await;

    // The sole private address cannot be reassigned until the old supervisor
    // has exited AND confirmed removal. Keep its observation visible meanwhile.
    if direct && !tasks.is_empty() {
        let runtimes = shared.runtimes.read().await;
        tasks.retain(|id, task| {
            let Some(runtime) = runtimes.get(id) else {
                task.cancel.send_replace(true);
                return !task.cancel.is_closed();
            };
            if !*task.cancel.borrow() && wanted.get(id) == Some(&runtime.workload) {
                return true;
            }
            if !task.cancel.is_closed() {
                if let Ok(mut status) = runtime.status.lock() {
                    if matches!(status.state, RuntimeState::Ready | RuntimeState::Starting) {
                        status.state = RuntimeState::Unhealthy;
                        status.error = Some("CACHE_PROBE_DRAINING".into());
                        status.observed_at = Utc::now();
                    }
                    task.cancel.send_replace(true);
                    runtime.probe_rejected.send_replace(true);
                }
                return true;
            }
            if let Some(id) = runtime.status_copy().container_id {
                record_unconfirmed(runtime, &id);
                return true;
            }
            runtime.set_state(RuntimeState::Stopped, None);
            false
        });
        if !tasks.is_empty() {
            return;
        }
    }

    for workload in wanted.values() {
        let needs_start = match tasks.get(&workload.instance_id) {
            None => true,
            Some(task) => task.generation != workload.generation,
        };
        if !needs_start {
            continue;
        }
        if let Some(previous) = tasks.remove(&workload.instance_id) {
            let _ = previous.cancel.send(true);
        }
        let runtime = {
            let mut runtimes = shared.runtimes.write().await;
            match runtimes.get(&workload.instance_id) {
                Some(existing) => {
                    if existing.workload.generation != workload.generation {
                        let new_runtime = InstanceRuntime::new(workload.clone());
                        runtimes.insert(workload.instance_id, new_runtime.clone());
                        new_runtime
                    } else {
                        existing.clone()
                    }
                }
                None => {
                    let runtime = InstanceRuntime::new(workload.clone());
                    runtimes.insert(workload.instance_id, runtime.clone());
                    runtime
                }
            }
        };
        let (cancel, mut cancel_rx) = watch::channel(false);
        tasks.insert(
            workload.instance_id,
            TaskEntry {
                cancel,
                generation: workload.generation,
            },
        );
        let shared_clone = shared.clone();
        let runtime_clone = runtime.clone();
        tokio::spawn(async move {
            supervise(shared_clone, runtime_clone, &mut cancel_rx).await;
        });
    }

    let stale: Vec<Uuid> = tasks
        .keys()
        .filter(|id| !wanted.contains_key(*id))
        .copied()
        .collect();
    for id in stale {
        if let Some(task) = tasks.remove(&id) {
            let _ = task.cancel.send(true);
        }
        if let Some(runtime) = shared.runtimes.read().await.get(&id) {
            runtime.set_state(RuntimeState::Stopped, None);
        }
    }
}

/// HOW MANY CONSECUTIVE FAILURES BEFORE THE INSTANCE IS DECLARED FAILED.
///
/// Exceeding this is what tells the Kernel to stop retrying and mark the instance
/// unhealthy for good, so the number is part of the failure contract - not a local
/// tuning knob. It was a literal `> 3` written twice in `supervise`, once per
/// error branch, and nothing held the two together.
const MAX_RESTART_ATTEMPTS: i32 = 3;

/// Whether the supervisor has given up.
///
/// The SAME call from both error branches - the container exiting and the runtime
/// call failing. Two inline comparisons of a literal drift apart the moment one is
/// edited, and each reads as correct on its own, which is why this is a function
/// rather than a comment telling the next person to change both.
fn exhausted_restart_budget(attempts: i32) -> bool {
    attempts > MAX_RESTART_ATTEMPTS
}

async fn supervise(
    shared: Arc<Shared>,
    runtime: InstanceRuntime,
    cancel: &mut watch::Receiver<bool>,
) {
    let workload = runtime.workload.clone();
    let mut restart_attempts = 0_i32;
    // Keep ownership local to the supervisor. An observation alone is not
    // authority to delete a container.
    let mut pinned_id = None;
    loop {
        if *cancel.borrow() {
            finish_attempt(&shared, &runtime, &mut pinned_id, true).await;
            return;
        }
        match run_once(&shared, &runtime, cancel, &mut pinned_id).await {
            Ok(RunOutcome::Cancelled) => {
                finish_attempt(&shared, &runtime, &mut pinned_id, true).await;
                return;
            }
            Ok(RunOutcome::Exited(error)) => {
                tracing::warn!(instance = %workload.instance_id, error = %error, attempt = restart_attempts + 1, "instance supervisor observed exit");
                restart_attempts += 1;
                if let Ok(mut status) = runtime.status.lock() {
                    status.restart_count = restart_attempts;
                }
                runtime.set_state(RuntimeState::Unhealthy, Some(error.clone()));
                if !finish_attempt(&shared, &runtime, &mut pinned_id, false).await {
                    return;
                }
                if exhausted_restart_budget(restart_attempts) {
                    runtime.set_state(RuntimeState::Failed, Some(error));
                    return;
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {},
                    _ = cancel.changed() => {
                        finish_attempt(&shared, &runtime, &mut pinned_id, true).await;
                        return;
                    }
                }
            }
            Err(error) => {
                if let Some(unconfirmed) =
                    error.downcast_ref::<crate::docker::UnconfirmedProbeCleanup>()
                {
                    record_unconfirmed(&runtime, &unconfirmed.0);
                    return;
                }
                if shared.docker.direct_ip().is_some() && *cancel.borrow() {
                    finish_attempt(&shared, &runtime, &mut pinned_id, true).await;
                    return;
                }
                tracing::warn!(instance = %workload.instance_id, error = %error, attempt = restart_attempts + 1, "instance supervisor error");
                restart_attempts += 1;
                // THE COUNT IS RECORDED ON BOTH PATHS, and it used to be recorded on
                // only one. The `Exited` branch above wrote `restart_count` before
                // moving to Unhealthy; this branch did not, so an instance that
                // failed because the RUNTIME call failed ended at `Failed` with
                // `restart_count = 0` - an operator reading the status saw a
                // container that never retried, which is the opposite of what
                // happened.
                //
                // Found by the first test that drove the loop rather than the
                // decision: `a_create_that_always_fails_exhausts_the_budget_and_fails`
                // asserted the count and got zero.
                if let Ok(mut status) = runtime.status.lock() {
                    status.restart_count = restart_attempts;
                }
                runtime.set_state(RuntimeState::Unhealthy, Some(error.to_string()));
                if !error.is::<CacheRejection>()
                    && !finish_attempt(&shared, &runtime, &mut pinned_id, false).await
                {
                    return;
                }
                if exhausted_restart_budget(restart_attempts) {
                    runtime.set_state(RuntimeState::Failed, Some(error.to_string()));
                    return;
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {},
                    _ = cancel.changed() => {
                        finish_attempt(&shared, &runtime, &mut pinned_id, true).await;
                        return;
                    }
                }
            }
        }
    }
}

enum RunOutcome {
    Cancelled,
    Exited(String),
}

fn workload_token_file(shared: &Arc<Shared>, workload: &DesiredWorkload) -> PathBuf {
    // Each mount exposes its entire directory. Keep generations as siblings,
    // never as children of a directory visible to an older container.
    let directory = if shared.docker.cache_only() {
        format!("{}-g{}", workload.instance_id, workload.generation)
    } else {
        workload.instance_id.to_string()
    };
    shared
        .args
        .state_dir
        .join("instances")
        .join(directory)
        .join("capability-tokens.json")
}

fn write_workload_tokens(
    shared: &Arc<Shared>,
    workload: &DesiredWorkload,
    env: &std::collections::BTreeMap<String, String>,
) -> anyhow::Result<PathBuf> {
    let path = workload_token_file(shared, workload);
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("token file has no parent"))?;
    std::fs::create_dir_all(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // The per-instance directory is visible to the container UID. Its
        // parent (the instances directory) is private to the Node host user.
        let instances = shared.args.state_dir.join("instances");
        if instances.exists() {
            std::fs::set_permissions(&instances, std::fs::Permissions::from_mode(0o700))?;
        }
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o755))?;
    }
    let raw = env
        .get("OPSWEAVE_CAPABILITY_TOKENS")
        .cloned()
        .unwrap_or_else(|| "{}".to_string());
    let value: serde_json::Value =
        serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({}));
    let temporary = path.with_extension("tmp");
    std::fs::write(&temporary, serde_json::to_vec(&value)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o644));
    }
    std::fs::rename(&temporary, &path)?;
    parent
        .canonicalize()
        .map(|dir| dir.join("capability-tokens.json"))
        .map_err(Into::into)
}

async fn workload_token_refresher(
    shared: Arc<Shared>,
    runtime: InstanceRuntime,
    cancel: watch::Receiver<bool>,
    container_id: String,
    host_port: u16,
) -> anyhow::Result<()> {
    let interval = Duration::from_secs(shared.args.token_refresh_seconds.max(1));
    loop {
        tokio::time::sleep(interval).await;
        if ensure_instance_active(&shared, &cancel).is_err() {
            break;
        }
        if !matches!(
            runtime.status_copy().state,
            RuntimeState::Starting | RuntimeState::Ready | RuntimeState::Unhealthy
        ) {
            break;
        }
        let node_id = shared.identity.read().await.node_id;
        match fetch_workload_env(&shared, &runtime.workload, node_id).await {
            Ok(env) => {
                if shared.docker.network_pinned() {
                    ensure_instance_active(&shared, &cancel)?;
                    shared
                        .docker
                        .verify_owned_binding(
                            &container_id,
                            runtime.workload.backend.container_port,
                            host_port,
                        )
                        .await?;
                    ensure_current_probe(&shared, &runtime.workload).await?;
                }
                if ensure_instance_active(&shared, &cancel).is_err() {
                    break;
                }
                anyhow::ensure!(
                    !*runtime.probe_rejected.borrow(),
                    "CACHE_PROBE_BINDING_UNAVAILABLE"
                );
                if let Err(error) = write_workload_tokens(&shared, &runtime.workload, &env) {
                    tracing::warn!(instance = %runtime.workload.instance_id, error = %error, "could not refresh workload token file");
                }
            }
            Err(error) => {
                tracing::warn!(instance = %runtime.workload.instance_id, error = %error, "workload token refresh failed; will retry");
            }
        }
    }
    Ok(())
}

async fn fetch_workload_env(
    shared: &Arc<Shared>,
    workload: &DesiredWorkload,
    node_id: Uuid,
) -> anyhow::Result<std::collections::BTreeMap<String, String>> {
    let url = format!(
        "{}/internal/v1/nodes/{}/instances/{}/env",
        shared.args.kernel_url.trim_end_matches('/'),
        node_id,
        workload.instance_id
    );
    let credential = shared.identity.read().await.credential.clone();
    let response = shared
        .http
        .get(url)
        .bearer_auth(credential)
        .timeout(Duration::from_secs(10))
        .send()
        .await?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(std::collections::BTreeMap::new());
    }
    if !response.status().is_success() {
        anyhow::bail!("workload environment request failed: {}", response.status());
    }
    #[derive(serde::Deserialize)]
    struct EnvResponse {
        env: std::collections::BTreeMap<String, String>,
    }
    let body: EnvResponse = response.json().await?;
    Ok(body.env)
}

/// Decide whether a container that already holds this instance's name may be
/// adopted.
///
/// Same name and same image is **not** proof of ownership: two installations
/// that share a node id run the same plugin version, so the image matches by
/// construction. Adopting on that alone makes this node report another
/// installation's container as its own, and then remove it on the next
/// reconcile.
///
/// Split out of `run_once` so the decision can be exercised directly: the
/// integration test would otherwise have to stand up a Kernel to reach it.
pub async fn adoptable(
    shared: &Arc<Shared>,
    name: &str,
    existing: Option<ContainerInfo>,
    image_ref: &str,
    instance_id: Uuid,
) -> Option<ContainerInfo> {
    let info = existing?;
    if !info.running || info.image != image_ref {
        return None;
    }
    match shared.docker.ownership_of(name).await {
        Ok(Ownership::Ours) => Some(info),
        Ok(_) => {
            tracing::warn!(
                %instance_id,
                container = %info.id,
                "a running container with this name belongs to another installation; \
                 not adopting it"
            );
            None
        }
        Err(error) => {
            // Cannot prove ownership, so cannot adopt. Falling through to create
            // makes the collision explicit rather than silent.
            tracing::warn!(%instance_id, error = %error, "could not establish container ownership; not adopting");
            None
        }
    }
}

async fn ensure_current_probe(shared: &Shared, workload: &DesiredWorkload) -> anyhow::Result<()> {
    if shared.docker.direct_ip().is_some() {
        let identity = shared.identity.read().await;
        let desired = shared.desired.read().await;
        anyhow::ensure!(
            !shared.quarantined.load(Ordering::SeqCst)
                && desired.node_id == identity.node_id
                && desired.node_generation == identity.generation
                && desired.desired.as_slice() == std::slice::from_ref(workload)
                && workload.action == opsweave_contracts::DesiredAction::Start,
            "CACHE_PROBE_STALE"
        );
    }
    Ok(())
}

/// This is a different authorization boundary from a periodic health check.
/// Re-read the desired generation and runtime after the Docker inspection.
pub async fn checked_probe_endpoint(
    shared: &Shared,
    instance_id: Uuid,
    plugin: &str,
    version: &str,
) -> anyhow::Result<String> {
    let ip = shared
        .docker
        .direct_ip()
        .context("CACHE_PROBE_CONFIG_INVALID")?;
    let runtime = shared
        .runtimes
        .read()
        .await
        .get(&instance_id)
        .cloned()
        .context("CACHE_PROBE_STALE")?;
    let workload = &runtime.workload;
    let port = workload.backend.container_port;
    shared.docker.check_probe_workload(workload, port)?;
    ensure_current_probe(shared, workload).await?;
    anyhow::ensure!(
        workload.instance_id == instance_id
            && workload.plugin_id == plugin
            && workload.version == version,
        "CACHE_PROBE_STALE"
    );
    let ready_id = |runtime: &InstanceRuntime| {
        let status = runtime.status_copy();
        if status.state == RuntimeState::Ready && status.host_port.is_none() {
            status.container_id
        } else {
            None
        }
    };
    let id = ready_id(&runtime).context("CACHE_PROBE_STALE")?;
    let node_id = shared.identity.read().await.node_id;
    // Time out the inspection itself. Timing out the entire handler would
    // drop the future before it could withdraw the unverified instance.
    let inspection = tokio::time::timeout(Duration::from_secs(1), async {
        shared
            .docker
            .check_probe_identity(&id, workload, node_id)
            .await?;
        shared.docker.verify_owned_binding(&id, port, port).await
    })
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("CACHE_PROBE_BINDING_TIMEOUT")));
    if let Err(error) = inspection {
        let runtimes = shared.runtimes.read().await;
        if let Some(current) = runtimes.get(&instance_id) {
            if Arc::ptr_eq(&runtime.status, &current.status) && current.workload == *workload {
                current.reject_probe_binding(&id);
            }
        }
        return Err(error);
    }
    ensure_current_probe(shared, workload).await?;
    let runtimes = shared.runtimes.read().await;
    let current = runtimes.get(&instance_id).context("CACHE_PROBE_STALE")?;
    anyhow::ensure!(
        !shared.quarantined.load(Ordering::SeqCst)
            && Arc::ptr_eq(&runtime.status, &current.status)
            && current.workload == *workload
            && ready_id(current).as_ref() == Some(&id),
        "CACHE_PROBE_STALE"
    );
    Ok(format!("http://{ip}:{port}"))
}

async fn run_once(
    shared: &Arc<Shared>,
    runtime: &InstanceRuntime,
    cancel: &mut watch::Receiver<bool>,
    pinned_id: &mut Option<String>,
) -> anyhow::Result<RunOutcome> {
    ensure_instance_active(shared, cancel)?;
    let workload = &runtime.workload;
    let node_id = shared.identity.read().await.node_id;
    let name = container_name(node_id, workload.instance_id);
    let image_ref = &workload.backend.image_ref;
    let port = workload.backend.container_port;

    // A running same-name container must pass cache admission too. Reject
    // before touching it or fetching credentials for a new instance.
    shared.docker.check_probe_workload(workload, port)?;
    ensure_current_probe(shared, workload)
        .await
        .map_err(|_| CacheRejection::network_mismatch())?;
    if shared.docker.cache_only() {
        shared.docker.verify_digest(image_ref).await?;
        ensure_instance_active(shared, cancel)?;
    }
    // Pull outside the lifecycle guard so a slow image cannot delay quarantine
    // for up to the full pull timeout. The create/start critical section is
    // still serialized with quarantine and re-checks the flag after the pull.
    let inspection = shared.docker.inspect(&name).await;
    let pinned = shared.docker.network_pinned();
    let existing = if pinned {
        // A failed lookup must not fall through to replacing an instance.
        let found = inspection.map_err(|_| CacheRejection::network_mismatch())?;
        if let Some(info) = &found {
            anyhow::ensure!(
                info.running
                    && info.image == *image_ref
                    && matches!(
                        shared.docker.ownership_of(&info.id).await,
                        Ok(Ownership::Ours)
                    ),
                CacheRejection::network_mismatch()
            );
        }
        found
    } else {
        adoptable(
            shared,
            &name,
            inspection.unwrap_or(None),
            image_ref,
            workload.instance_id,
        )
        .await
    };
    let direct = shared.docker.direct_ip().is_some();
    let (container_id, endpoint_port) = match existing {
        Some(info) => {
            let _lifecycle = shared.lifecycle.lock().await;
            ensure_instance_active(shared, cancel)?;
            let binding = if shared.docker.cache_only() {
                shared
                    .docker
                    .check_probe_identity(&info.id, workload, node_id)
                    .await?;
                let verified = shared
                    .docker
                    .verify_cached_adoption(&info.id, workload.generation, port)
                    .await?;
                ensure_instance_active(shared, cancel)?;
                verified
            } else {
                None
            };
            let endpoint_port = if direct {
                anyhow::ensure!(binding.is_none(), CacheRejection::network_mismatch());
                port
            } else if pinned {
                binding.ok_or_else(CacheRejection::network_mismatch)?
            } else {
                info.host_port
                    .ok_or_else(|| anyhow::anyhow!("adopted container has no published port"))?
            };
            tracing::info!(instance = %workload.instance_id, container = %info.id, "adopting running container");
            (info.id, endpoint_port)
        }
        None => {
            if !shared.docker.cache_only() {
                shared.docker.pull(image_ref).await?;
            }
            let _lifecycle = shared.lifecycle.lock().await;
            ensure_instance_active(shared, cancel)?;
            if !shared.docker.cache_only() {
                shared.docker.verify_digest(image_ref).await?;
                ensure_instance_active(shared, cancel)?;
            }
            let extra_env = fetch_workload_env(shared, workload, node_id).await?;
            let (id, binding) = shared
                .docker
                .create_and_start_guarded(
                    workload,
                    image_ref,
                    port,
                    node_id,
                    &extra_env,
                    &shared.extra_container_labels,
                    || ensure_instance_active(shared, cancel),
                    || write_workload_tokens(shared, workload, &extra_env).map(Some),
                )
                .await?;
            let endpoint_port = if direct {
                anyhow::ensure!(binding.is_none(), "CACHE_NETWORK_MISMATCH");
                port
            } else if pinned {
                binding.ok_or_else(|| anyhow::anyhow!("CACHE_NETWORK_MISMATCH"))?
            } else {
                let mut host_port = None;
                for _ in 0..20 {
                    if let Ok(Some(info)) = shared.docker.inspect(&name).await {
                        if let Some(value) = info.host_port {
                            host_port = Some(value);
                            break;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                host_port.ok_or_else(|| anyhow::anyhow!("container has no published host port"))?
            };
            runtime.logs.rotate();
            (id, endpoint_port)
        }
    };
    if pinned {
        *pinned_id = Some(container_id.clone());
        ensure_instance_active(shared, cancel)?;
    }
    let mut rejection = runtime.probe_rejected.subscribe();
    {
        if let Ok(mut status) = runtime.status.lock() {
            if direct {
                runtime.probe_rejected.send_replace(false);
                rejection.borrow_and_update();
            }
            status.container_id = Some(container_id.clone());
            status.host_port = (!direct).then_some(endpoint_port);
            status.state = RuntimeState::Starting;
            status.error = None;
            status.observed_at = Utc::now();
        }
    }
    let target = if pinned { &container_id } else { &name };
    spawn_log_pump(shared.clone(), runtime.clone(), target.clone());
    let refresh = workload_token_refresher(
        shared.clone(),
        runtime.clone(),
        cancel.clone(),
        container_id.clone(),
        endpoint_port,
    );
    // Drop the refresh future on every exit. A failed binding check during
    // refresh must take this attempt out of rotation, even between probes.
    let health = monitor_instance(shared, runtime, cancel, target, endpoint_port);
    tokio::pin!(health);
    tokio::select! {
        biased;
        _ = rejection.changed(), if direct => anyhow::bail!("CACHE_PROBE_BINDING_UNAVAILABLE"),
        result = refresh => { result?; health.await }
        outcome = &mut health => outcome,
    }
}

async fn monitor_instance(
    shared: &Arc<Shared>,
    runtime: &InstanceRuntime,
    cancel: &mut watch::Receiver<bool>,
    target: &str,
    endpoint_port: u16,
) -> anyhow::Result<RunOutcome> {
    let workload = &runtime.workload;
    let pinned = shared.docker.network_pinned();
    let port = workload.backend.container_port;
    let direct = shared.docker.direct_ip();
    let address = direct.unwrap_or(std::net::Ipv4Addr::LOCALHOST);
    let base = format!("http://{address}:{endpoint_port}");
    let check_direct = || async {
        if direct.is_some() {
            shared
                .docker
                .verify_owned_binding(target, port, endpoint_port)
                .await?;
            ensure_current_probe(shared, workload).await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    let startup_started = Instant::now();
    loop {
        if *cancel.borrow() {
            return Ok(RunOutcome::Cancelled);
        }
        if !shared.docker.is_running(target).await {
            return Ok(RunOutcome::Exited("container exited during startup".into()));
        }
        let path = workload
            .backend
            .startup_path
            .as_deref()
            .unwrap_or(&workload.backend.readiness_path);
        check_direct().await?;
        ensure_instance_active(shared, cancel)?;
        if probe(shared, &format!("{base}{path}")).await {
            break;
        }
        if startup_started.elapsed() > Duration::from_secs(90) {
            return Err(anyhow::anyhow!("startup probe timed out after 90s"));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    if workload.backend.startup_path.is_some() {
        let readiness_started = Instant::now();
        loop {
            if *cancel.borrow() {
                return Ok(RunOutcome::Cancelled);
            }
            check_direct().await?;
            ensure_instance_active(shared, cancel)?;
            if probe(
                shared,
                &format!("{base}{}", workload.backend.readiness_path),
            )
            .await
            {
                break;
            }
            if readiness_started.elapsed() > Duration::from_secs(60) {
                return Err(anyhow::anyhow!(
                    "readiness probe timed out after startup completed"
                ));
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    check_direct().await?;
    ensure_instance_active(shared, cancel)?;
    verify_runtime_info(shared, &base, workload).await?;
    if pinned {
        shared
            .docker
            .verify_owned_binding(target, port, endpoint_port)
            .await?;
        ensure_current_probe(shared, workload).await?;
        ensure_instance_active(shared, cancel)?;
    }
    runtime.set_state(RuntimeState::Ready, None);
    tracing::info!(instance = %workload.instance_id, port = endpoint_port, "instance READY");

    // TWO PROBES, TWO DIFFERENT QUESTIONS, AND THE SECOND HAD NO PROBER.
    //
    // Liveness asks "is this process still alive" - a restart question. It is
    // reported with the container's own existence, because the only failures it
    // can see are the ones a restart fixes.
    //
    // Readiness asks "should traffic go here right now" - a routing question. A
    // plugin whose database is unreachable is alive and must NOT receive traffic
    // (the Kernel's route query requires `i.state = 'READY'`), but restarting it
    // fixes nothing. Until this loop existed, the manifest's `readinessPath` was
    // consulted only DURING STARTUP (the loop above, which runs only when
    // `startupPath` is set) and never again - so an instance that became
    // incapable after boot stayed READY in the Kernel's eyes forever.
    //
    // Measured 2026-11-20 on the real data-catalog plugin: with five requests
    // parked on a held table lock, `/health/ready` answered 200 while every
    // data request hung. Nothing about that was visible to the Kernel because
    // nothing polled readiness.
    //
    // A readiness failure does NOT count toward the restart threshold. An
    // instance that is alive but not serving must be taken out of rotation, not
    // killed and rebuilt - a rebuild storms while the dependency is down, and
    // the dependency is usually the thing that is broken.
    let mut liveness_failures = 0;
    loop {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(10)) => {},
            _ = cancel.changed() => return Ok(RunOutcome::Cancelled),
        }
        if *cancel.borrow() {
            return Ok(RunOutcome::Cancelled);
        }
        if pinned {
            shared
                .docker
                .verify_owned_binding(target, port, endpoint_port)
                .await?;
            ensure_current_probe(shared, workload).await?;
            ensure_instance_active(shared, cancel)?;
        }
        let running = shared.docker.is_running(target).await;
        let alive = running
            && probe(
                shared,
                &format!("{}{}", base, workload.backend.liveness_path),
            )
            .await;
        // THE COUNTER BELONGS TO LIVENESS ALONE.
        //
        // This was inline `if alive { 0 } else { +1 }`, which read the same as
        // the rule it implements and hid the one thing worth asserting: that
        // readiness never touches it. Extracted so a test can prove it, because
        // a loop that folded readiness into this counter is exactly the change
        // that turns a dependency outage into a restart storm - and it is a
        // one-line edit away.
        liveness_failures = next_liveness_failures(liveness_failures, alive);

        // Readiness is only asked when the process is alive: an unreachable
        // process has no answer, and asking would double the probe traffic
        // during exactly the outage where it is most expensive.
        if alive && direct.is_some() {
            check_direct().await?;
            ensure_instance_active(shared, cancel)?;
        }
        let ready_now = alive
            && probe(
                shared,
                &format!("{}{}", base, workload.backend.readiness_path),
            )
            .await;

        match steady_state_decision(SteadyStateInputs {
            alive,
            ready: ready_now,
            currently_ready: runtime.status_copy().state == RuntimeState::Ready,
            liveness_failures,
        }) {
            SteadyStateDecision::Exit(reason) => return Ok(RunOutcome::Exited(reason)),
            SteadyStateDecision::MarkUnhealthy(reason) => {
                runtime.set_state(RuntimeState::Unhealthy, Some(reason));
            }
            SteadyStateDecision::MarkReady => {
                runtime.set_state(RuntimeState::Ready, None);
            }
            SteadyStateDecision::NoChange => {}
        }
    }
}

/// One pass of the steady-state probe loop, as a decision over its inputs.
///
/// Extracted so the rules can be asserted directly instead of by driving a
/// container: the loop above needs a Docker daemon, a running workload and a
/// ten-second clock, none of which a unit test can arrange - and a test that
/// cannot fail is not a test. `already_unready` is the state carried between
/// passes, which is what makes READY -> UNHEALTHY a transition rather than a
/// per-pass event.
#[derive(Debug, PartialEq, Eq)]
enum SteadyStateDecision {
    NoChange,
    MarkReady,
    MarkUnhealthy(String),
    Exit(String),
}

#[derive(Debug, Clone, Copy)]
struct SteadyStateInputs {
    /// Liveness answered AND the container is still running.
    alive: bool,
    /// Readiness answered. Only meaningful when `alive`.
    ready: bool,
    /// What the instance currently reports to the Kernel. This is the state the
    /// decision has to move away from, and reading it rather than carrying a
    /// local flag is what makes recovery correct: after a liveness blip that
    /// left the instance UNHEALTHY, the very next healthy pass must re-announce
    /// READY - a local "was unready" flag would not know that.
    currently_ready: bool,
    /// The liveness failure count INCLUDING this pass.
    liveness_failures: u32,
}

/// The liveness failure counter after one pass.
///
/// Takes only `alive`: readiness is not an input, and that is the point. A
/// signature that accepted it would invite the bug this prevents.
fn next_liveness_failures(previous: u32, alive: bool) -> u32 {
    if alive {
        0
    } else {
        previous.saturating_add(1)
    }
}

fn steady_state_decision(input: SteadyStateInputs) -> SteadyStateDecision {
    const LIVENESS_RESTART_THRESHOLD: u32 = 3;
    if !input.alive {
        if input.liveness_failures >= LIVENESS_RESTART_THRESHOLD {
            return SteadyStateDecision::Exit("liveness probe failed three times".into());
        }
        if input.currently_ready {
            return SteadyStateDecision::MarkUnhealthy(format!(
                "liveness probe failed ({}/{LIVENESS_RESTART_THRESHOLD})",
                input.liveness_failures
            ));
        }
        return SteadyStateDecision::NoChange;
    }
    if input.ready {
        // Recovery re-announces READY: the Kernel's route query requires
        // `i.state = 'READY'`, so an instance that never says it again stays
        // out of rotation for good.
        if input.currently_ready {
            SteadyStateDecision::NoChange
        } else {
            SteadyStateDecision::MarkReady
        }
    } else if input.currently_ready {
        // NOT ready but alive. This must never count toward the restart
        // threshold: a rebuild does not fix an unreachable dependency, and
        // restarting into the same condition is a crash loop with extra steps.
        SteadyStateDecision::MarkUnhealthy("readiness probe failed; alive but not serving".into())
    } else {
        SteadyStateDecision::NoChange
    }
}

async fn verify_runtime_info(
    shared: &Arc<Shared>,
    base: &str,
    workload: &DesiredWorkload,
) -> anyhow::Result<()> {
    let url = format!("{base}/_opsweave/runtime/v1/info");
    let response = shared
        .http
        .get(url)
        .timeout(Duration::from_secs(3))
        .send()
        .await?;
    if !response.status().is_success() {
        return Err(anyhow::anyhow!(
            "runtime info endpoint returned {}",
            response.status()
        ));
    }
    let info: RuntimeInfo = response.json().await?;
    verify_runtime_declaration(&info, workload)
}

fn verify_runtime_declaration(
    info: &RuntimeInfo,
    workload: &DesiredWorkload,
) -> anyhow::Result<()> {
    if info.plugin_id != workload.plugin_id
        || info.version != workload.version
        || info.runtime_protocol != "http-json-v1"
        || info.capability_digest != workload.backend.capability_digest
    {
        return Err(anyhow::anyhow!(
            "Runtime Info does not match signed manifest: plugin={}/{} protocol={} capability={}",
            info.plugin_id,
            info.version,
            info.runtime_protocol,
            info.capability_digest
        ));
    }
    Ok(())
}

fn spawn_log_pump(shared: Arc<Shared>, runtime: InstanceRuntime, name: String) {
    let Ok(mut child) = shared.docker.spawn_logs(&name) else {
        tracing::warn!(container = %name, "failed to spawn docker logs");
        return;
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    if let Some(stdout) = stdout {
        let runtime = runtime.clone();
        let shared = shared.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let (occurred_at, message) = parse_docker_log_line(&line);
                let level = parse_level(&message);
                runtime.logs.push(
                    shared.identity.read().await.node_id,
                    runtime.workload.instance_id,
                    LogChannel::Stdout,
                    level,
                    &message,
                    occurred_at,
                );
            }
        });
    }
    if let Some(stderr) = stderr {
        let runtime = runtime.clone();
        let shared = shared.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let (occurred_at, message) = parse_docker_log_line(&line);
                let level = parse_level(&message);
                runtime.logs.push(
                    shared.identity.read().await.node_id,
                    runtime.workload.instance_id,
                    LogChannel::Stderr,
                    level,
                    &message,
                    occurred_at,
                );
            }
        });
    }
    // Reap the child when it exits; logging readers end at EOF.
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
}

fn ensure_instance_active(
    shared: &Arc<Shared>,
    cancel: &watch::Receiver<bool>,
) -> anyhow::Result<()> {
    if shared.quarantined.load(Ordering::SeqCst) {
        anyhow::bail!("node is quarantined; refusing to create a workload");
    }
    anyhow::ensure!(!*cancel.borrow(), "WORKLOAD_CANCELLED");
    Ok(())
}

async fn cleanup_orphans(shared: &Arc<Shared>) {
    let desired = shared.desired.read().await.clone();
    let node_id = shared.identity.read().await.node_id;
    let wanted: std::collections::HashSet<String> = desired
        .desired
        .iter()
        .map(|workload| container_name(node_id, workload.instance_id))
        .collect();
    if let Ok(names) = shared.docker.list_managed(node_id).await {
        for name in names {
            if !wanted.contains(&name) {
                tracing::info!(container = %name, "removing managed container absent from desired state");
                if let Err(error) = shared.docker.stop_and_remove_owned(&name).await {
                    tracing::warn!(container = %name, error = %error, "orphan cleanup failed");
                }
            }
        }
    }
}

fn record_unconfirmed(runtime: &InstanceRuntime, id: &str) {
    if let Ok(mut status) = runtime.status.lock() {
        status.state = RuntimeState::Failed;
        status.container_id = Some(id.to_owned());
        status.error = Some("CONTAINER_CLEANUP_UNCONFIRMED".into());
        status.observed_at = Utc::now();
    }
}

/// A private probe cannot release its address or report STOPPED on a removal
/// acknowledgement alone. The daemon must confirm absence by the owned ID.
async fn finish_attempt(
    shared: &Arc<Shared>,
    runtime: &InstanceRuntime,
    pinned_id: &mut Option<String>,
    stopping: bool,
) -> bool {
    if shared.docker.direct_ip().is_some() {
        if let Some(id) = pinned_id.as_deref() {
            if !matches!(
                shared.docker.stop_and_remove_owned(id).await,
                Ok(Ownership::Ours | Ownership::Absent)
            ) {
                record_unconfirmed(runtime, id);
                return false;
            }
            *pinned_id = None;
            if let Ok(mut status) = runtime.status.lock() {
                status.container_id = None;
            }
        } else if let Some(id) = runtime.status_copy().container_id {
            // An observation without the supervisor's handle is not proof
            // of ownership. Preserve it for investigation.
            record_unconfirmed(runtime, &id);
            return false;
        }
    } else {
        cleanup(shared, &runtime.workload, pinned_id).await;
    }
    if stopping {
        runtime.set_state(RuntimeState::Stopped, None);
    }
    true
}

async fn cleanup(shared: &Arc<Shared>, workload: &DesiredWorkload, pinned_id: &mut Option<String>) {
    let name = if shared.docker.network_pinned() {
        let Some(id) = pinned_id.take() else { return };
        id
    } else {
        let node_id = shared.identity.read().await.node_id;
        container_name(node_id, workload.instance_id)
    };
    if let Err(error) = shared.docker.stop_and_remove_owned(&name).await {
        tracing::warn!(container = %name, error = %error, "workload cleanup failed");
    }
}

async fn probe(shared: &Arc<Shared>, url: &str) -> bool {
    match shared
        .http
        .get(url)
        .timeout(Duration::from_secs(2))
        .send()
        .await
    {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

#[allow(unused_mut, unused_variables)]
fn resource_snapshot(
    metrics: &Arc<StdMutex<MetricsState>>,
    collect_network: bool,
) -> ResourceSnapshot {
    let mut network = None::<(u64, u64)>;
    #[cfg(target_os = "linux")]
    if collect_network {
        let current = crate::network::sample();
        network = metrics
            .lock()
            .ok()
            .and_then(|mut state| crate::network::update(&mut state.previous_network, current));
    }
    let _ = metrics;
    let mut cpu_utilization = None;
    let mut memory_used_bytes = None;
    let mut memory_total_bytes = None;
    let mut filesystem_used_bytes = None;
    let mut filesystem_total_bytes = None;
    #[cfg(target_os = "linux")]
    {
        if let Ok(stat) = std::fs::read_to_string("/proc/stat") {
            if let Some(line) = stat.lines().next() {
                let values: Vec<u64> = line
                    .split_whitespace()
                    .skip(1)
                    .filter_map(|value| value.parse().ok())
                    .collect();
                if values.len() >= 4 {
                    let idle = values[3] + values.get(4).copied().unwrap_or(0);
                    let total: u64 = values.iter().sum();
                    if let Ok(mut state) = metrics.lock() {
                        if let Some((prev_idle, prev_total)) = state.previous_cpu {
                            let total_delta = total.saturating_sub(prev_total);
                            let idle_delta = idle.saturating_sub(prev_idle);
                            if total_delta > 0 {
                                cpu_utilization =
                                    Some((total_delta - idle_delta) as f64 / total_delta as f64);
                            }
                        }
                        state.previous_cpu = Some((idle, total));
                    }
                }
            }
        }
        if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
            let mut total = None;
            let mut available = None;
            for line in meminfo.lines() {
                if let Some(value) = line.strip_prefix("MemTotal:") {
                    total = value
                        .split_whitespace()
                        .next()
                        .and_then(|value| value.parse::<i64>().ok())
                        .map(|kb| kb * 1024);
                }
                if let Some(value) = line.strip_prefix("MemAvailable:") {
                    available = value
                        .split_whitespace()
                        .next()
                        .and_then(|value| value.parse::<i64>().ok())
                        .map(|kb| kb * 1024);
                }
            }
            if let (Some(total), Some(available)) = (total, available) {
                memory_total_bytes = Some(total);
                memory_used_bytes = Some(total - available);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = std::process::Command::new("sysctl")
            .args(["-n", "hw.memsize"])
            .output()
        {
            memory_total_bytes = String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse::<i64>()
                .ok();
        }
    }
    if let Ok(output) = std::process::Command::new("df").args(["-kP", "/"]).output() {
        let text = String::from_utf8_lossy(&output.stdout);
        if let Some(line) = text.lines().nth(1) {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() >= 3 {
                let total = fields[1].parse::<i64>().ok().map(|kb| kb * 1024);
                let used = fields[2].parse::<i64>().ok().map(|kb| kb * 1024);
                filesystem_total_bytes = total;
                filesystem_used_bytes = used;
            }
        }
    }
    ResourceSnapshot {
        sampled_at: Utc::now(),
        cpu_utilization,
        memory_used_bytes,
        memory_total_bytes,
        cpu_cores: schedulable_cpu_cores(),
        self_cpu_limit_cores: self_cpu_limit_cores(),
        self_memory_limit_bytes: self_memory_limit_bytes(),
        filesystem_used_bytes,
        filesystem_total_bytes,
        network_rx_bytes_per_second: network.map(|(rx, _)| rx),
        network_tx_bytes_per_second: network.map(|(_, tx)| tx),
    }
}

/// Host-schedulable CPU cores.
///
/// `available_parallelism()` answers a different question: it reports this
/// process's own cgroup quota (staging runs the node container with
/// `cpus: "1.0"`), so a 4 vCPU host reported 1 core while `/proc/meminfo`
/// reported the host's 3.7 GiB in the same snapshot. Plugin containers are
/// created by the host daemon and are siblings of this process, so the
/// placement budget is the host's cores, never this container's share.
fn schedulable_cpu_cores() -> Option<i64> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(cpuinfo) = std::fs::read_to_string("/proc/cpuinfo") {
            if let Some(cores) = parse_cpuinfo_cores(&cpuinfo) {
                return Some(cores);
            }
        }
    }
    std::thread::available_parallelism()
        .ok()
        .map(|count| count.get() as i64)
}

/// CPU cap of the Node Runtime's own cgroup, in cores. Diagnosis only: it never
/// bounds the plugin containers scheduled from this snapshot.
fn self_cpu_limit_cores() -> Option<f64> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(text) = std::fs::read_to_string("/sys/fs/cgroup/cpu.max") {
            return parse_cgroup_cpu_max(&text);
        }
        let quota = std::fs::read_to_string("/sys/fs/cgroup/cpu/cpu.cfs_quota_us").ok()?;
        let period = std::fs::read_to_string("/sys/fs/cgroup/cpu/cpu.cfs_period_us").ok()?;
        parse_cgroup_cpu_max(&format!("{} {}", quota.trim(), period.trim()))
    }
    #[cfg(not(target_os = "linux"))]
    None
}

/// Memory cap of the Node Runtime's own cgroup, in bytes. Diagnosis only, for
/// the same reason as `self_cpu_limit_cores`.
fn self_memory_limit_bytes() -> Option<i64> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(text) = std::fs::read_to_string("/sys/fs/cgroup/memory.max") {
            return parse_cgroup_memory_max(&text);
        }
        if let Ok(text) = std::fs::read_to_string("/sys/fs/cgroup/memory/memory.limit_in_bytes") {
            return parse_cgroup_memory_max(&text);
        }
    }
    None
}

#[allow(dead_code)]
fn parse_cpuinfo_cores(cpuinfo: &str) -> Option<i64> {
    let cores = cpuinfo
        .lines()
        .filter(|line| line.starts_with("processor"))
        .count();
    (cores > 0).then_some(cores as i64)
}

/// cgroup v2 `cpu.max` is "<quota> <period>" in microseconds, or
/// "max <period>" when the cgroup is unlimited. Returns whole/fractional cores.
#[allow(dead_code)]
fn parse_cgroup_cpu_max(text: &str) -> Option<f64> {
    let mut fields = text.split_whitespace();
    let quota: f64 = fields.next()?.parse().ok()?;
    let period: f64 = fields.next()?.parse().ok()?;
    if quota > 0.0 && period > 0.0 {
        Some(quota / period)
    } else {
        None
    }
}

/// cgroup v2 reports "max" for an unlimited cgroup and cgroup v1 reports a
/// sentinel near i64::MAX; both mean "no limit".
#[allow(dead_code)]
fn parse_cgroup_memory_max(text: &str) -> Option<i64> {
    let value: i64 = text.trim().parse().ok()?;
    (value > 0 && value < i64::MAX / 2).then_some(value)
}

#[cfg(test)]
mod resource_snapshot_tests {
    use super::{
        parse_cgroup_cpu_max, parse_cgroup_memory_max, parse_cpuinfo_cores, schedulable_cpu_cores,
    };
    use chrono::Utc;
    use opsweave_contracts::ResourceSnapshot;
    use serde_json::json;

    const FOUR_CORE_CPUINFO: &str = "processor	: 0
model name	: x

processor	: 1

processor	: 2

processor	: 3

";

    #[test]
    fn host_core_count_comes_from_cpuinfo_not_the_process_quota() {
        assert_eq!(parse_cpuinfo_cores(FOUR_CORE_CPUINFO), Some(4));
        assert_eq!(
            parse_cpuinfo_cores(
                "model name : no processors
"
            ),
            None
        );
    }

    #[test]
    fn cgroup_cpu_quota_is_reported_in_cores() {
        assert_eq!(parse_cgroup_cpu_max("100000 100000"), Some(1.0));
        assert_eq!(parse_cgroup_cpu_max("150000 100000"), Some(1.5));
        assert_eq!(parse_cgroup_cpu_max("max 100000"), None);
        for invalid in [
            "",
            "0 100000",
            "-1 100000",
            "100000 0",
            "100000 -1",
            "NaN 1",
        ] {
            assert_eq!(parse_cgroup_cpu_max(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn cgroup_memory_limit_is_reported_in_bytes() {
        assert_eq!(
            parse_cgroup_memory_max(
                "536870912
"
            ),
            Some(536_870_912)
        );
        assert_eq!(
            parse_cgroup_memory_max(
                "max
"
            ),
            None
        );
        assert_eq!(
            parse_cgroup_memory_max(
                "9223372036854771712
"
            ),
            None
        );
    }

    #[test]
    fn snapshot_separates_the_host_budget_from_the_agent_cgroup_limit() {
        // Constructed inputs, never the real cgroup: the contract under test is
        // that cpuCores carries the host budget while the self* fields only
        // describe the Node Runtime's own container.
        let snapshot = ResourceSnapshot {
            sampled_at: Utc::now(),
            cpu_utilization: Some(0.05),
            memory_used_bytes: Some(1_108_037_632),
            memory_total_bytes: Some(3_904_065_536),
            cpu_cores: parse_cpuinfo_cores(FOUR_CORE_CPUINFO),
            self_cpu_limit_cores: parse_cgroup_cpu_max("100000 100000"),
            self_memory_limit_bytes: parse_cgroup_memory_max("536870912"),
            filesystem_used_bytes: None,
            filesystem_total_bytes: None,
            network_rx_bytes_per_second: None,
            network_tx_bytes_per_second: None,
        };
        assert_eq!(snapshot.cpu_cores, Some(4));
        assert_eq!(snapshot.self_cpu_limit_cores, Some(1.0));
        let wire = serde_json::to_value(&snapshot).unwrap();
        assert!(wire.get("networkRxBytesPerSecond").is_none());
        assert!(wire.get("networkTxBytesPerSecond").is_none());
        let mut received: ResourceSnapshot = serde_json::from_value(wire.clone()).unwrap();
        received.network_rx_bytes_per_second = Some(17);
        received.network_tx_bytes_per_second = Some(0);
        let with_rates = serde_json::to_value(&received).unwrap();
        assert_eq!(with_rates["networkRxBytesPerSecond"], json!(17));
        assert_eq!(with_rates["networkTxBytesPerSecond"], json!(0));
        assert_eq!(wire["cpuCores"], json!(4));
        assert_eq!(wire["selfCpuLimitCores"], json!(1.0));
        assert_eq!(wire["selfMemoryLimitBytes"], json!(536_870_912));
        assert_eq!(wire["memoryTotalBytes"], json!(3_904_065_536_i64));
    }

    #[test]
    fn live_collection_stays_fail_closed_without_cpuinfo() {
        assert!(schedulable_cpu_cores().is_none_or(|cores| cores >= 1));
    }
}

#[cfg(test)]
mod tests {
    mod cache;

    use super::{
        cleanup_retry_loop_with, mint_installation_id, try_cleanup_with_timeout, write_atomic,
        Shared,
    };

    // ---- write_atomic under real filesystem faults -------------------------
    //
    // These live here rather than in `tests/` because `write_atomic` is private
    // and, more importantly, because driving it through
    // `load_or_create_installation_id` does NOT reach it: that path only reads
    // and mints, and `write_atomic` is called by `save_identity` after
    // enrolment. A test through the public entry point would pass while the
    // write path was broken - measured: reverting the `rename` error handling
    // left all five integration cases green.

    fn fault_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "opsweave-write-atomic-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755));
        }
        dir
    }

    fn temps_in(dir: &std::path::Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .filter(|n| n.contains(".tmp."))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn running_as_root() -> bool {
        // SAFETY: `geteuid` takes no arguments and cannot fail.
        unsafe { libc::geteuid() == 0 }
    }

    #[test]
    fn a_read_only_directory_makes_the_write_fail_and_leaves_no_temp_file() {
        let dir = fault_dir("readonly");
        let target = dir.join("identity.json");
        if running_as_root() {
            // Reported, not skipped silently. This used to `eprintln!` and return
            // 0, so on a root runner the suite showed a green test that measured
            // nothing. Nothing here can make a root CI report NOT_RUN through the
            // exit code without failing the job, so the compromise is explicit:
            // the message is prefixed NOT_RUN and names the test, and the
            // accompanying `cargo test` output keeps it visible.
            eprintln!("NOT_RUN a_read_only_directory_makes_the_write_fail_and_leaves_no_temp_file: mode 0555 does not stop uid 0");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).expect("chmod");
        }
        let result = write_atomic(&target, b"{}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755));
        }
        assert!(
            result.is_err(),
            "a write into a read-only directory must fail"
        );
        assert!(!target.exists(), "nothing may be published");
        assert!(
            temps_in(&dir).is_empty(),
            "a failed write must clean up its temp file: {:?}",
            temps_in(&dir)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_target_that_is_a_directory_makes_the_publish_fail() {
        // `rename(tmp, path)` fails with EISDIR. The failure must surface AND the
        // temp file must not be left behind - the cleanup path only runs for the
        // write phase, so this is the case that proves the rename error is
        // propagated rather than swallowed.
        let dir = fault_dir("target-is-dir");
        let target = dir.join("identity.json");
        std::fs::create_dir_all(&target).expect("directory at the target path");
        std::fs::write(target.join("keep"), b"x").expect("content");

        let result = write_atomic(&target, b"{}");
        assert!(result.is_err(), "publishing over a directory must fail");
        assert!(target.is_dir(), "the directory must not be replaced");
        assert!(target.join("keep").is_file(), "its contents must survive");
        // The half this file was missing. A publish that failed used to leave
        // `*.tmp.<uuid>` behind on every attempt; without this assertion the
        // cleanup could be removed and every other case would still pass.
        assert!(
            temps_in(&dir).is_empty(),
            "a failed publish must clean up its temp file: {:?}",
            temps_in(&dir)
        );
        // And the error must say the temp file is gone, so a caller reading the
        // message does not go looking for debris that is not there.
        let message = format!("{:#}", result.unwrap_err());
        assert!(
            message.contains("temporary file removed"),
            "the error must state the cleanup outcome: {message}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_publish_that_fails_keeps_the_previous_value_intact() {
        // The other half of "do not destroy the old file". A failed publish must
        // leave the previous content readable: an atomic write that loses data
        // on failure is worse than a plain write, because callers rely on the
        // old value surviving until the new one lands.
        let dir = fault_dir("publish-keeps-old");
        let target = dir.join("identity.json");
        std::fs::write(&target, b"{\"old\":true}").expect("seed");
        // Make the publish fail without touching the target: a directory that
        // the rename cannot replace while still holding the old file is not
        // constructible, so instead remove write permission on the PARENT after
        // seeding - `rename` then fails with EACCES on Linux and macOS.
        if running_as_root() {
            // Reported, not skipped silently: a test that returns 0 when it did
            // not run is the false-positive this repository keeps finding.
            eprintln!("NOT_RUN a_publish_that_fails_keeps_the_previous_value_intact: mode 0555 does not stop uid 0");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).expect("chmod");
        }
        let result = write_atomic(&target, b"{\"new\":true}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755));
        }
        assert!(result.is_err(), "the write must fail");
        assert_eq!(
            std::fs::read(&target).expect("the old value must still be readable"),
            b"{\"old\":true}",
            "a failed write must not disturb the previous value"
        );
        assert!(
            temps_in(&dir).is_empty(),
            "a failed write must leave no temp file: {:?}",
            temps_in(&dir)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_temporary_file_is_private_and_uniquely_named() {
        // Two properties the write path relies on and nothing asserted:
        //   * mode 0600, so an identity written into a group-writable directory
        //     is not readable by anyone else;
        //   * a name that differs per call, so two concurrent writers cannot
        //     collide on one temp path (create_new would then fail spuriously).
        let dir = fault_dir("temp-name");
        let target = dir.join("identity.json");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut handles = Vec::new();
        for i in 0..8 {
            let target = target.clone();
            let seen = seen.clone();
            handles.push(std::thread::spawn(move || {
                // Record what `write_atomic` chose by watching the directory is
                // racy; instead assert the observable outcome - all eight writes
                // succeed, so no two collided on a temp name.
                let payload = format!("{{\"i\":{i}}}");
                write_atomic(&target, payload.as_bytes()).expect("concurrent write");
                seen.lock().unwrap().push(i);
            }));
        }
        for h in handles {
            h.join().expect("thread");
        }
        assert_eq!(seen.lock().unwrap().len(), 8, "all eight writes completed");
        assert!(
            temps_in(&dir).is_empty(),
            "concurrent writes leave no temp files: {:?}",
            temps_in(&dir)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&target)
                .expect("stat")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(
                mode, 0o600,
                "the published identity must be mode 0600, got {mode:o}"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_successful_write_publishes_the_exact_bytes_and_leaves_no_temp_file() {
        // The control. Without it, a `write_atomic` that always failed would
        // satisfy the two cases above.
        let dir = fault_dir("control");
        let target = dir.join("identity.json");
        write_atomic(&target, b"{\"a\":1}").expect("the control write must succeed");
        assert_eq!(std::fs::read(&target).expect("read"), b"{\"a\":1}");
        assert!(
            temps_in(&dir).is_empty(),
            "no temp file after a successful write"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    use crate::config::Args;
    use crate::docker::DockerAdapter;
    use clap::Parser;
    use opsweave_contracts::DesiredNodeState;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex as StdMutex};
    use std::time::Duration;
    use tokio::sync::RwLock;
    use uuid::Uuid;

    /// The loser of a concurrent mint must adopt the winner's id, not panic.
    ///
    /// This is the deterministic form of `concurrent_mints_agree_on_one_identity`
    /// (in `tests/state_dir_clone.rs`): instead of racing 8 threads and hoping the
    /// interleaving lands in the window, it calls `mint_installation_id` on a path
    /// that ALREADY EXISTS - which is exactly the state the loser observes.
    ///
    /// Measured on CI (PR #107, `runtime-golden-path`):
    ///
    ///     thread '<unnamed>' panicked at runtime.rs:974:
    ///     mint_installation_id must not be called when an identity exists
    ///
    /// An `assert!(!path.exists())` sat above the `AlreadyExists` recovery and
    /// made that recovery unreachable whenever the race was actually lost. It
    /// could not be reproduced locally in 20 runs or with a 2 ms sleep in the
    /// window, because this machine's `create_new` is fast enough that the
    /// threads do not overlap - so the counterfactual is written here instead,
    /// where the losing state is not a matter of timing.
    #[test]
    fn a_lost_mint_race_adopts_the_winner_instead_of_panicking() {
        let dir = std::env::temp_dir().join(format!("opsweave-mint-race-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let path = dir.join("installation-id");
        let winner = Uuid::new_v4().to_string();
        std::fs::write(&path, &winner).expect("the winner's identity");

        let args = Args::parse_from([
            "opsweave-node",
            "--data-bind",
            "127.0.0.1:0",
            "--state-dir",
            dir.to_str().unwrap(),
        ]);
        let adopted = mint_installation_id(&args, &path)
            .expect("a lost race must adopt the winner, not fail");
        assert_eq!(adopted, winner, "the loser must use the winner's id");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read back"),
            winner,
            "the winner's identity must not be overwritten"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn simple_docker(exit_code: i32) -> String {
        let dir = std::env::temp_dir().join(format!("opsweave-test-docker-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("docker");
        std::fs::write(&script, format!("#!/bin/sh\nexit {exit_code}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        script.to_string_lossy().into_owned()
    }

    fn test_shared(docker_bin: &str) -> Arc<Shared> {
        let args = Args::parse_from(["opsweave-node", "--data-bind", "127.0.0.1:0"]);
        // Parsed before `args` is moved into the struct below.
        let extra_container_labels: Vec<String> = args
            .container_labels
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        let node_id = Uuid::new_v4();
        let identity = super::Identity {
            node_id,
            credential: "test".into(),
            data_token: "test".into(),
            generation: 1,
            name: "test".into(),
        };
        Arc::new(Shared {
            args,
            http: reqwest::Client::new(),
            // Production always stamps an installation identity in main.rs, and
            // cleanup cannot converge without one - it would loop forever on a
            // sweep it can never prove. The helper mirrors that.
            docker: DockerAdapter::new(docker_bin.to_string(), "unix://unused".into())
                .with_installation_id(Uuid::new_v4().to_string()),
            docker_version: "test".into(),
            identity: RwLock::new(identity),
            desired: RwLock::new(DesiredNodeState {
                node_id,
                node_generation: 1,
                heartbeat_interval_seconds: 5,
                max_instances: 1,
                desired: vec![],
            }),
            runtimes: Arc::new(RwLock::new(HashMap::new())),
            tasks: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            lifecycle: Arc::new(tokio::sync::Mutex::new(())),
            metrics: Arc::new(StdMutex::new(super::MetricsState::default())),
            quarantined: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            quarantine_error: Arc::new(StdMutex::new(None)),
            lease_deadline: Arc::new(StdMutex::new(None)),
            shutdown: Arc::new(tokio::sync::watch::channel(false).0),
            extra_container_labels,
        })
    }

    #[tokio::test]
    async fn lifecycle_lock_timeout_does_not_scan_containers() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("docker-called");
        let script = dir.path().join("docker");
        std::fs::write(
            &script,
            format!("#!/bin/sh\ntouch '{}'\nexit 0\n", marker.display()),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let shared = test_shared(script.to_str().unwrap());
        let guard = shared.lifecycle.lock().await;
        let error = try_cleanup_with_timeout(
            &shared,
            Uuid::new_v4(),
            "test",
            Duration::from_millis(20),
            Duration::from_millis(200),
        )
        .await
        .unwrap_err();
        assert!(error.contains("lifecycle lock"));
        assert!(
            !marker.exists(),
            "cleanup scanned Docker without the lifecycle lock"
        );
        drop(guard);
    }

    #[tokio::test]
    async fn lifecycle_lock_timeout_is_not_a_cleanup_success() {
        let shared = test_shared(&simple_docker(0));
        let guard = shared.lifecycle.lock().await;
        let error = try_cleanup_with_timeout(
            &shared,
            Uuid::new_v4(),
            "test",
            Duration::from_millis(20),
            Duration::from_millis(200),
        )
        .await
        .unwrap_err();
        assert!(error.contains("lifecycle lock"));
        drop(guard);
    }

    #[tokio::test]
    async fn retry_loop_reacquires_lock_and_clears_error_after_cleanup() {
        let shared = test_shared(&simple_docker(0));
        shared
            .quarantined
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let guard = shared.lifecycle.lock().await;
        let task = tokio::spawn(cleanup_retry_loop_with(
            shared.clone(),
            Uuid::new_v4(),
            "test".into(),
            Duration::from_millis(20),
            Duration::from_secs(10),
            Duration::from_millis(20),
        ));
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(shared
            .quarantine_error
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|error| error.contains("lifecycle")));
        drop(guard);
        // 15s was a latency budget. Under `cargo test` this file's cases run
        // concurrently and each spawns shells; on a loaded machine the retry
        // loop's own 20ms cadence is not the thing being measured here, the
        // convergence is. Give it room and keep it a hang detector.
        tokio::time::timeout(Duration::from_secs(60), task)
            .await
            .expect("retry task did not converge")
            .unwrap();
        assert!(shared.quarantine_error.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn retry_loop_keeps_error_when_docker_cleanup_never_succeeds() {
        let shared = test_shared(&simple_docker(1));
        shared
            .quarantined
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let task = tokio::spawn(cleanup_retry_loop_with(
            shared.clone(),
            Uuid::new_v4(),
            "test".into(),
            Duration::from_millis(20),
            Duration::from_millis(100),
            Duration::from_millis(20),
        ));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(shared
            .quarantine_error
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|error| error.contains("QUARANTINE_CLEANUP_FAILED")));
        task.abort();
    }

    // ---- steady-state readiness -------------------------------------------
    //
    // The measured defect: `/health/ready` answered 200 while every data
    // request hung, and nothing polled it, so the Kernel kept the instance in
    // rotation. The loop cannot be driven from a unit test (Docker daemon, a
    // running workload, a ten-second clock), so the rules are asserted here on
    // the decision function the loop calls.
    //
    // Each case below is the assertion that would have caught the old loop: the
    // old one only ever asked liveness, so `ready: true/false` was an input it
    // did not read at all.

    use super::{
        next_liveness_failures, steady_state_decision, SteadyStateDecision, SteadyStateInputs,
    };

    fn inputs(alive: bool, ready: bool, currently_ready: bool, failures: u32) -> SteadyStateInputs {
        SteadyStateInputs {
            alive,
            ready,
            currently_ready,
            liveness_failures: failures,
        }
    }

    #[test]
    fn a_live_but_unready_instance_is_taken_out_of_rotation() {
        // The whole point. Alive, was READY, and now cannot serve: the Kernel
        // must stop routing here, and the instance must NOT be restarted.
        assert_eq!(
            steady_state_decision(inputs(true, false, true, 0)),
            SteadyStateDecision::MarkUnhealthy(
                "readiness probe failed; alive but not serving".into()
            )
        );
    }

    #[test]
    fn a_readiness_failure_never_reaches_the_restart_threshold() {
        // Feeding the loop nothing but readiness failures must never produce
        // Exit, however many passes it sees. A rebuild does not fix an
        // unreachable dependency. This is the assertion that fails if someone
        // "simplifies" readiness into the liveness counter.
        //
        // The counter is advanced by the same function the loop uses, so a
        // change that folded readiness into it would show up here - passing a
        // literal 0 every pass (as the first version did) could not tell the
        // difference, because the loop's own bookkeeping was outside the test.
        let mut currently_ready = true;
        let mut liveness_failures = 0u32;
        for pass in 0..50 {
            let decision =
                steady_state_decision(inputs(true, false, currently_ready, liveness_failures));
            assert!(
                !matches!(decision, SteadyStateDecision::Exit(_)),
                "readiness failure on pass {pass} asked for a restart"
            );
            // The loop's own bookkeeping: liveness succeeded, readiness is not
            // consulted by it.
            liveness_failures = next_liveness_failures(liveness_failures, true);
            if matches!(decision, SteadyStateDecision::MarkUnhealthy(_)) {
                currently_ready = false;
            }
        }
        // And the count really is what gates the restart: a liveness failure
        // does advance it and does reach Exit.
        let mut failures = 0;
        for _ in 0..3 {
            failures = next_liveness_failures(failures, false);
        }
        assert_eq!(
            steady_state_decision(inputs(false, false, true, failures)),
            SteadyStateDecision::Exit("liveness probe failed three times".into())
        );
    }

    #[test]
    fn recovery_re_announces_ready() {
        // An instance left UNHEALTHY by a readiness failure must say READY again
        // once it can serve, or the route query (`i.state = 'READY'`) keeps it
        // out of rotation permanently.
        assert_eq!(
            steady_state_decision(inputs(true, true, false, 0)),
            SteadyStateDecision::MarkReady
        );
    }

    #[test]
    fn recovery_after_a_liveness_blip_also_re_announces_ready() {
        // The reason `currently_ready` comes from the runtime rather than a
        // local flag: a liveness failure marks the instance UNHEALTHY without
        // any readiness involvement, and the next healthy pass must still
        // restore READY. A carried "was unready" flag set by readiness alone
        // would leave this instance dark forever.
        assert_eq!(
            steady_state_decision(inputs(true, true, false, 0)),
            SteadyStateDecision::MarkReady
        );
    }

    #[test]
    fn a_healthy_ready_instance_is_left_alone() {
        // No status write every ten seconds: each one is a heartbeat write.
        assert_eq!(
            steady_state_decision(inputs(true, true, true, 0)),
            SteadyStateDecision::NoChange
        );
    }

    #[test]
    fn three_liveness_failures_still_restart() {
        // The liveness contract is unchanged. Dropping it while adding
        // readiness would have been the easy mistake.
        assert_eq!(
            steady_state_decision(inputs(false, false, true, 3)),
            SteadyStateDecision::Exit("liveness probe failed three times".into())
        );
        assert_eq!(
            steady_state_decision(inputs(false, false, true, 2)),
            SteadyStateDecision::MarkUnhealthy("liveness probe failed (2/3)".into())
        );
    }

    #[test]
    fn a_dead_instance_does_not_also_report_unready() {
        // Liveness owns the dead case. Reporting readiness on top of it would
        // replace a precise reason with a vaguer one.
        assert_eq!(
            steady_state_decision(inputs(false, false, true, 1)),
            SteadyStateDecision::MarkUnhealthy("liveness probe failed (1/3)".into())
        );
    }

    /// A minimal workload - the runtime only stores it, so the fields that matter are
    /// the ids.
    fn test_workload() -> opsweave_contracts::DesiredWorkload {
        opsweave_contracts::DesiredWorkload {
            instance_id: uuid::Uuid::nil(),
            deployment_id: uuid::Uuid::nil(),
            plugin_id: "test.plugin".into(),
            version: "0.0.1".into(),
            generation: 1,
            action: opsweave_contracts::DesiredAction::Start,
            backend: opsweave_contracts::DesiredBackend {
                image_ref: "registry.local/test:0.0.1".into(),
                container_port: 7000,
                capability_digest: "d".into(),
                readiness_path: "/readyz".into(),
                liveness_path: "/livez".into(),
                startup_path: None,
                api_prefix: "/api".into(),
            },
            resources: opsweave_contracts::ResourceRequirements {
                cpu_millis: 100,
                memory_mib: 128,
            },
            labels: std::collections::BTreeMap::new(),
        }
    }

    /// TASK-15: A STOPPED INSTANCE REPORTS NO CONTAINER.
    ///
    /// The Kernel treats `container_id` as its only evidence that a process may exist,
    /// and ADR-030 D4 refuses to reclaim a failed candidate that still names one. If a
    /// stopped instance kept the id of a container that has gone, every stopped
    /// instance would look like it might still be running and nothing would ever be
    /// reclaimable.
    ///
    /// The field is cleared in `set_state` rather than at each `Stopped` call site so a
    /// future seventh caller cannot reintroduce the stale id silently.
    #[test]
    fn stopping_clears_the_container_identity() {
        let runtime = super::InstanceRuntime::new(test_workload());
        // The instance was running a container.
        if let Ok(mut status) = runtime.status.lock() {
            status.state = super::RuntimeState::Ready;
            status.container_id = Some("ctr-1".into());
            status.host_port = Some(7000);
        }

        runtime.set_state(super::RuntimeState::Stopped, None);

        let status = runtime.status_copy();
        assert_eq!(status.state, super::RuntimeState::Stopped);
        assert_eq!(
            status.container_id, None,
            "a stopped instance must not name a container: the Kernel reads this field to \
             decide whether a process may still be running"
        );
        assert_eq!(
            status.host_port, None,
            "and the port it published is no longer its own"
        );
    }

    /// The clearing must not leak into other transitions: a restart sets the id again,
    /// and an unrelated state change keeps it.
    #[test]
    fn only_stopping_clears_the_container_identity() {
        let runtime = super::InstanceRuntime::new(test_workload());
        if let Ok(mut status) = runtime.status.lock() {
            status.state = super::RuntimeState::Ready;
            status.container_id = Some("ctr-1".into());
        }

        runtime.set_state(super::RuntimeState::Unhealthy, Some("probe failed".into()));
        assert_eq!(
            runtime.status_copy().container_id.as_deref(),
            Some("ctr-1"),
            "an unhealthy instance still HAS a container - that is what makes it \
             different from a stopped one"
        );
    }

    /// THE RESTART BUDGET, AND THE FACT THAT BOTH FAILURE PATHS SHARE IT.
    ///
    /// `supervise` has two error branches - the container exited, and the runtime
    /// call itself failed - and each used to compare its own `restart_attempts`
    /// against the literal `3`. Two copies of a threshold drift apart the moment
    /// one is edited, and each reads as correct on its own.
    ///
    /// The decision is now one function called from both. These assertions pin the
    /// BOUNDARY, not the shape: a change from `>` to `>=` gives the container one
    /// fewer attempt than the contract says, and a change to the constant changes
    /// how long a crashlooping plugin runs before the Kernel is told it failed.
    #[test]
    fn the_restart_budget_is_exceeded_on_the_fourth_failure() {
        // Three is the budget, so three consecutive failures are still retried.
        for attempts in 0..=super::MAX_RESTART_ATTEMPTS {
            assert!(
                !super::exhausted_restart_budget(attempts),
                "attempt {attempts} must still be retried: the budget is \
                 {} failures, and giving up ON the last one contradicts 'exceeds'",
                super::MAX_RESTART_ATTEMPTS
            );
        }
        // The next one is where it stops.
        assert!(
            super::exhausted_restart_budget(super::MAX_RESTART_ATTEMPTS + 1),
            "the attempt after the budget must give up, or the instance retries forever"
        );
    }

    /// The value itself is part of the failure contract.
    ///
    /// The Kernel declares an instance FAILED after this many consecutive failures.
    /// A silent change to 10 would turn a crashloop into ten container starts
    /// before any operator is told, and nothing else in the tree would notice.
    #[test]
    fn the_restart_budget_value_is_pinned() {
        assert_eq!(
            super::MAX_RESTART_ATTEMPTS,
            3,
            "if this number is meant to change, change this assertion in the same \
             commit - an edited constant should not be able to pass unnoticed"
        );
    }

    // ------------------------------------------------------------------
    // THE SUPERVISE LOOP ITSELF
    // ------------------------------------------------------------------
    //
    // Phase 9E covered the DECISIONS `supervise` makes - `steady_state_decision`,
    // `exhausted_restart_budget` - as pure functions, and `docker pull` and
    // `verify_digest` at the adapter. The LOOP that calls them had never been run:
    // nothing observed the sequence create -> start -> crash -> retry -> give up,
    // or the cancel path, or the interaction with the lifecycle lock.
    //
    // `test_shared` above already builds a real `Shared` around a fake docker
    // binary, so no production interface had to be extracted for any of this. That
    // is worth stating plainly: TASK-28's design section proposed four new traits,
    // and the existing helper made all of them unnecessary for the behaviour that
    // matters.

    /// A `docker` stand-in that behaves enough like the real one for `run_once`:
    /// pull and verify succeed, create/start succeed, inspect reports a published
    /// port, logs exits immediately.
    ///
    /// `$STATE_DIR/created` counts creates, so a test can assert HOW MANY TIMES the
    /// container was started - the restart budget is a count, not a status.
    fn fake_docker_for_supervise(dir: &std::path::Path, digest: &str) -> String {
        let store = dir.join("store");
        std::fs::create_dir_all(&store).unwrap();
        let script = dir.join("docker");
        std::fs::write(
            &script,
            format!(
                r#"#!/bin/sh
STORE="{store}"
case "$1" in
  pull) exit 0 ;;
  image) printf '%s' '["registry.local/app@{digest}"]' ; exit 0 ;;
  logs) exit 0 ;;
  inspect)
    # Used both for "is a container named X present" and for the port read.
    for a in "$@"; do
      case "$a" in
        *NetworkSettings*) echo '{{"7000/tcp":[{{"HostIp":"127.0.0.1","HostPort":"32768"}}]}}' ; exit 0 ;;
        *State.Running*) echo 'true' ; exit 0 ;;
        *Config.Image*) echo 'registry.local/app@{digest}' ; exit 0 ;;
      esac
    done
    # A bare inspect: the container exists with an id.
    echo 'cid-test|true|registry.local/app@{digest}'
    exit 0
    ;;
  rm|stop) exit 0 ;;
  create)
    count_file="$STORE/created"
    n=$(cat "$count_file" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > "$count_file"
    printf 'cid-%s' "$n"
    exit 0
    ;;
  start) exit 0 ;;
  *) exit 0 ;;
esac
"#,
                store = store.display(),
                digest = digest
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        script.to_string_lossy().into_owned()
    }

    fn workload_for(image: &str) -> opsweave_contracts::DesiredWorkload {
        let spec = serde_json::json!({
            "instanceId": Uuid::new_v4().to_string(),
            "deploymentId": Uuid::new_v4().to_string(),
            "pluginId": "test.supervise",
            "version": "1.0.0",
            "generation": 1,
            "action": "START",
            "backend": {
                "imageRef": image,
                "containerPort": 7000,
                "capabilityDigest": "digest",
                "readinessPath": "/readyz",
                "livenessPath": "/livez",
                "apiPrefix": "/api",
            },
            "labels": {},
            "resources": {"cpuMillis": 100, "memoryMiB": 128},
        });
        serde_json::from_value(spec).expect("workload deserializes")
    }

    fn creates(dir: &std::path::Path) -> i64 {
        std::fs::read_to_string(dir.join("store").join("created"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0)
    }

    /// A CANCEL THAT ARRIVES BEFORE ANY WORK STOPS THE LOOP WITHOUT STARTING A
    /// CONTAINER.
    ///
    /// Scenario E of TASK-28. The loop checks its cancel receiver at the top, so a
    /// signal that arrives first must not create anything - and the instance must
    /// end in `Stopped`, not `Failed`, because nothing went wrong.
    #[tokio::test]
    async fn a_cancel_before_the_first_pass_creates_nothing_and_stops() {
        let dir = tempfile::tempdir().unwrap();
        let digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let binary = fake_docker_for_supervise(dir.path(), digest);
        let shared = test_shared(&binary);
        let image = format!("registry.local/app@{digest}");
        let runtime = super::InstanceRuntime::new(workload_for(&image));
        let (tx, mut rx) = tokio::sync::watch::channel(true);

        // Cancelled already.
        let _ = tx.send(true);
        let runtime_for_task = runtime.clone();
        let handle =
            tokio::spawn(async move { super::supervise(shared, runtime_for_task, &mut rx).await });
        tokio::time::timeout(std::time::Duration::from_secs(5), handle)
            .await
            .expect("supervise must return promptly when cancelled")
            .expect("no panic");

        assert_eq!(
            creates(dir.path()),
            0,
            "a cancel that arrives before the first pass must not create a container"
        );
        assert_eq!(
            runtime.status_copy().state,
            super::RuntimeState::Stopped,
            "and the instance is Stopped - nothing failed"
        );
    }

    /// A CONTAINER THAT CANNOT BE CREATED CONSUMES THE RESTART BUDGET AND THEN
    /// GIVES UP.
    ///
    /// Scenario B of TASK-28, driven through the real loop. The fake accepts pull
    /// and verify but refuses `create`, so every pass fails at the same point. The
    /// assertions are the two numbers that matter: how many creates were ATTEMPTED,
    /// and that the final state is `Failed` rather than retrying forever.
    #[tokio::test]
    async fn a_create_that_always_fails_exhausts_the_budget_and_fails() {
        let dir = tempfile::tempdir().unwrap();
        let digest = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let store = dir.path().join("store");
        std::fs::create_dir_all(&store).unwrap();
        let script = dir.path().join("docker");
        std::fs::write(
            &script,
            format!(
                r#"#!/bin/sh
case "$1" in
  pull) exit 0 ;;
  image) printf '%s' '["registry.local/app@{digest}"]' ; exit 0 ;;
  logs) exit 0 ;;
  inspect)
    # The ownership probe asks for `{{.Id}}|{{index .Config.Labels ...}}` and
    # treats a NON-ZERO EXIT as an error, which `probe_ownership` propagates -
    # so answering 1 here makes `create_and_start` fail before it ever reaches
    # `docker create`, and the test would be measuring the probe instead.
    #
    # Printing a line with an EMPTY label is the "container exists, not ours"
    # shape... except that is Foreign and refuses. The shape wanted is ABSENT:
    # exit 1 with docker's own "No such object", which `inspect` maps to `None`.
    #
    # That is what the real adapter does - but only after waiting out its
    # 30-second hang detector when the format is the ownership one. Printing an
    # empty id|label pair instead lets the probe answer immediately.
    echo '|'
    exit 0
    ;;
  create) echo "create refused" >&2 ; exit 125 ;;
  rm|stop) exit 0 ;;
  *) exit 0 ;;
esac
"#,
                digest = digest
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let shared = test_shared(script.to_str().unwrap());
        let image = format!("registry.local/app@{digest}");
        let runtime = super::InstanceRuntime::new(workload_for(&image));
        let (_tx, mut rx) = tokio::sync::watch::channel(false);

        let runtime_for_task = runtime.clone();
        let handle =
            tokio::spawn(async move { super::supervise(shared, runtime_for_task, &mut rx).await });
        // Each failed pass cleans up before retrying, and cleanup waits on the
        // lifecycle lock with a 30 s bound. Four attempts therefore take far longer
        // than the 8 s the backoff alone would suggest.
        tokio::time::timeout(std::time::Duration::from_secs(180), handle)
            .await
            .expect("the loop must give up rather than retry forever")
            .expect("no panic");

        let status = runtime.status_copy();
        assert_eq!(
            status.state,
            super::RuntimeState::Failed,
            "a container that can never be created must end Failed, not Unhealthy \
             forever: {status:?}"
        );
        assert!(
            status.restart_count > super::MAX_RESTART_ATTEMPTS,
            "and it must have consumed the budget before giving up; restart_count is {} \
             against a budget of {}",
            status.restart_count,
            super::MAX_RESTART_ATTEMPTS
        );
        assert!(
            status.error.is_some(),
            "the failure must carry a reason an operator can read"
        );
    }
}
