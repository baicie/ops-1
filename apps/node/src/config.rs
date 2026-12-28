use clap::Parser;
use std::collections::BTreeMap;
use std::path::PathBuf;

/// Local deployment policy, never supplied by an individual workload.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum ImagePolicy {
    Pull,
    CacheOnly,
}

#[derive(Debug, Clone, Parser)]
#[command(
    name = "opsweave-node",
    version,
    about = "OpsWeave Node Runtime (OCI reference adapter)"
)]
pub struct Args {
    #[arg(
        long,
        env = "OPSWEAVE_KERNEL_URL",
        default_value = "http://127.0.0.1:18181"
    )]
    pub kernel_url: String,
    #[arg(long, env = "OPSWEAVE_ENROLLMENT_TOKEN")]
    pub enrollment_token: Option<String>,
    #[arg(long, env = "OPSWEAVE_NODE_NAME", default_value = "node-a")]
    pub node_name: String,
    #[arg(long, env = "OPSWEAVE_NODE_LABELS", default_value = "role=node")]
    pub labels: String,
    /// Extra `key=value` labels stamped on every container this node creates.
    ///
    /// Exists so a caller that runs several installs against one Docker daemon
    /// can tell its containers apart. `opsweave.node-id` is not enough on its
    /// own: node ids survive a database restore or a copied state directory, so
    /// two unrelated installs can legitimately share one - and then a cleanup
    /// scoped to "my node id" deletes the other install's containers.
    #[arg(long, env = "OPSWEAVE_CONTAINER_LABELS", default_value = "")]
    pub container_labels: String,
    #[arg(
        long,
        env = "OPSWEAVE_NODE_DATA_BIND",
        default_value = "127.0.0.1:9101"
    )]
    pub data_bind: String,
    #[arg(
        long,
        env = "OPSWEAVE_NODE_DATA_ENDPOINT",
        default_value = "http://127.0.0.1:9101"
    )]
    pub data_endpoint: String,
    #[arg(
        long,
        env = "OPSWEAVE_DOCKER_HOST",
        default_value = "unix:///var/run/docker.sock"
    )]
    pub docker_host: String,
    #[arg(long, env = "OPSWEAVE_DOCKER_BIN", default_value = "docker")]
    pub docker_bin: String,
    /// Use only an independently verified local cache on an isolated rootless Node.
    #[arg(
        long,
        env = "OPSWEAVE_NODE_IMAGE_POLICY",
        value_enum,
        default_value = "pull"
    )]
    pub image_policy: ImagePolicy,
    /// Pin a pre-audited internal bridge by its full Docker ID (cache-only).
    #[arg(long)]
    pub cache_network_id: Option<String>,
    /// Connect directly to one isolated HTTP Probe on the pinned bridge.
    #[arg(long)]
    pub cache_probe_ip: Option<std::net::Ipv4Addr>,
    /// Bind this development node to one approved service (ADR-060).
    #[arg(long, requires_all = ["cache_service_ip", "cache_service_image", "cache_apparmor_profile"], conflicts_with = "cache_probe_ip")]
    pub cache_service_id: Option<String>,
    #[arg(long, requires = "cache_service_id")]
    pub cache_service_ip: Option<std::net::Ipv4Addr>,
    #[arg(long, requires = "cache_service_id")]
    pub cache_service_image: Option<String>,
    /// The independently loaded, enforcing AppArmor profile for this private instance.
    #[arg(long)]
    pub cache_apparmor_profile: Option<String>,
    #[arg(long, env = "OPSWEAVE_NODE_STATE_DIR", default_value = "./data/node-a")]
    pub state_dir: PathBuf,
    #[arg(long, env = "OPSWEAVE_NODE_MAX_INSTANCES", default_value_t = 8)]
    pub max_instances: u32,
    #[arg(
        long,
        env = "OPSWEAVE_NODE_LEASE_SECONDS",
        default_value_t = 30,
        help = "Stop workloads when the Kernel has not acknowledged a heartbeat within this lease"
    )]
    pub lease_seconds: u64,
    #[arg(long, env = "OPSWEAVE_NODE_HEARTBEAT_SECONDS", default_value_t = 5)]
    pub heartbeat_seconds: u64,
    /// Use host only when the Linux agent shares the host's network namespace.
    #[arg(
        long,
        env = "OPSWEAVE_NODE_NETWORK_SCOPE",
        value_parser = ["off", "host"],
        default_value = "off"
    )]
    pub network_scope: String,
    #[arg(
        long,
        env = "OPSWEAVE_NODE_TOKEN_REFRESH_SECONDS",
        default_value_t = 30,
        help = "Refresh the workload capability-token file even while the plugin is idle"
    )]
    pub token_refresh_seconds: u64,
    #[arg(
        long,
        env = "OPSWEAVE_NODE_STOP_WORKLOADS_ON_EXIT",
        default_value_t = true
    )]
    pub stop_workloads_on_exit: bool,
}

impl Args {
    pub fn label_map(&self) -> BTreeMap<String, String> {
        let mut labels = BTreeMap::new();
        for pair in self.labels.split(',') {
            let pair = pair.trim();
            if pair.is_empty() {
                continue;
            }
            if let Some((key, value)) = pair.split_once('=') {
                labels.insert(key.trim().to_string(), value.trim().to_string());
            }
        }
        labels
    }

    pub fn capabilities(&self) -> Vec<String> {
        vec![
            "oci.docker.v1".into(),
            std::env::consts::OS.to_string(),
            "rootless-docker-reference".into(),
            std::env::consts::ARCH.to_string(),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::Args;
    use clap::Parser;

    #[test]
    fn cache_only_is_an_explicit_closed_option() {
        for policy in ["pull", "cache-only"] {
            assert!(Args::try_parse_from(["node", "--image-policy", policy]).is_ok());
        }
        assert!(Args::try_parse_from(["node", "--image-policy", "prefer-cache"]).is_err());
    }
}
