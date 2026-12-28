//! A deployment may pin a pre-existing bridge. Never look it up by name,
//! create it, or connect a workload after it has already started.
use super::{CacheRejection, DockerAdapter};
use crate::docker::INSTALLATION_LABEL;
use anyhow::{ensure, Result};
use std::net::Ipv4Addr;

const BRIDGE: &str = concat!(
    "{{.Id}}|{{.Name}}|{{.Scope}}|{{.Driver}}|{{.Internal}}|{{.Ingress}}|",
    "{{.Attachable}}|{{.ConfigOnly}}|{{.EnableIPv6}}|{{.EnableIPv4}}|{{json .IPAM.Config}}"
);
const ATTACHMENT: &str = concat!(
    "{{.Id}}|{{.HostConfig.NetworkMode}}|{{.State.Running}}|{{.HostConfig.Privileged}}|",
    "{{.HostConfig.PublishAllPorts}}|{{len .NetworkSettings.Networks}}|",
    "{{range $name, $net := .NetworkSettings.Networks}}{{$name}}|{{$net.NetworkID}}{{end}}|",
    "{{json .NetworkSettings.Ports}}"
);

pub(in crate::docker) fn full_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn private_subnet(config: &str, probe: Option<Ipv4Addr>) -> Option<()> {
    #[derive(serde::Deserialize)]
    struct Pool {
        #[serde(rename = "Subnet")]
        subnet: String,
        #[serde(rename = "Gateway")]
        gateway: Option<String>,
    }
    let [pool] = serde_json::from_str::<[Pool; 1]>(config).ok()?;
    let (address, prefix) = pool.subnet.split_once('/')?;
    let ip = address.parse::<Ipv4Addr>().ok()?;
    let bits = prefix.parse::<u32>().ok()?;
    let min = match ip.octets() {
        [10, ..] => 8,
        [172, 16..=31, ..] => 12,
        [192, 168, ..] => 16,
        _ => return None,
    };
    if !(min..=30).contains(&bits) || bits.to_string() != prefix {
        return None;
    }
    let mask = u32::MAX >> bits;
    let network = u32::from(ip);
    if let Some(probe) = probe {
        let address = u32::from(probe);
        if address <= network
            || address >= (network | mask)
            || pool
                .gateway
                .as_deref()
                .is_some_and(|g| g == probe.to_string())
        {
            return None;
        }
    }
    (network & mask == 0).then_some(())
}

fn bridge_name<'a>(wire: &'a str, expected: &str, probe: Option<Ipv4Addr>) -> Option<&'a str> {
    let parts: Vec<_> = wire.split('|').collect();
    let [id, name, "local", "bridge", "true", "false", "false", "false", "false", "true", pools] =
        parts.as_slice()
    else {
        return None;
    };
    if *id != expected
        || matches!(*name, "" | "bridge" | "host" | "none" | "default")
        || full_id(name)
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
    {
        return None;
    }
    private_subnet(pools, probe)?;
    Some(*name)
}

fn loopback_binding(raw: &str, port: u16) -> Option<u16> {
    let serde_json::Value::Object(ports) = serde_json::from_str(raw).ok()? else {
        return None;
    };
    let [binding] = ports.get(&format!("{port}/tcp"))?.as_array()?.as_slice() else {
        return None;
    };
    let raw_port = binding["HostPort"].as_str()?;
    let host_port = raw_port.parse::<u16>().ok()?;
    (ports.values().filter(|v| !v.is_null()).count() == 1
        && binding["HostIp"] == "127.0.0.1"
        && host_port != 0
        && host_port.to_string() == raw_port)
        .then_some(host_port)
}

fn attached(
    wire: &str,
    id: &str,
    network: &str,
    name: &str,
    running_port: Option<u16>,
) -> Result<Option<u16>> {
    let parts: Vec<_> = wire.split('|').collect();
    let [actual, mode, running, "false", "false", "1", key, peer, ports] = parts.as_slice() else {
        return Err(CacheRejection::network_mismatch().into());
    };
    ensure!(
        *actual == id && (*mode == network || *mode == name) && (*key == network || *key == name),
        CacheRejection::network_mismatch()
    );
    match running_port {
        // The daemon may not populate NetworkID until it starts the endpoint.
        // In that case require the full pin in the immutable creation mode.
        None => {
            ensure!(
                *running == "false" && (*peer == network || (peer.is_empty() && *mode == network)),
                CacheRejection::network_mismatch()
            );
            Ok(None)
        }
        Some(port) => {
            ensure!(
                *running == "true" && *peer == network,
                CacheRejection::network_mismatch()
            );
            Ok(Some(
                loopback_binding(ports, port).ok_or_else(CacheRejection::network_mismatch)?,
            ))
        }
    }
}

impl DockerAdapter {
    pub fn with_cache_network_id(mut self, id: Option<String>) -> Result<Self> {
        ensure!(
            self.private_binding.is_none() || self.cache_network_id == id,
            "CACHE_PROBE_CONFIG_INVALID"
        );
        if let Some(id) = &id {
            ensure!(self.cache_only(), "CACHE_NETWORK_POLICY_REQUIRED");
            ensure!(full_id(id), "CACHE_NETWORK_ID_INVALID");
        }
        self.cache_network_id = id;
        Ok(self)
    }

    pub(crate) fn network_pinned(&self) -> bool {
        self.cache_network_id.is_some()
    }

    pub(in crate::docker) fn check_network_labels(&self, labels: &[String]) -> Result<()> {
        if self.network_pinned() {
            for label in labels {
                let key = label.split_once('=').map(|(k, _)| k.trim()).unwrap_or("");
                ensure!(
                    !matches!(
                        key,
                        "" | INSTALLATION_LABEL
                            | "opsweave.managed"
                            | "opsweave.node-id"
                            | "opsweave.instance-id"
                            | "opsweave.deployment-id"
                            | "opsweave.plugin-id"
                            | "opsweave.version"
                            | "opsweave.cache-generation"
                    ),
                    CacheRejection("CACHE_NETWORK_LABEL_CONFLICT")
                );
            }
        }
        Ok(())
    }

    pub(in crate::docker) async fn check_cache_network(&self) -> Result<Option<String>> {
        let Some(id) = self.cache_network_id.as_deref() else {
            return Ok(None);
        };
        let raw = self
            .run_with_timeout(&["network", "inspect", id, "--format", BRIDGE], 10)
            .await
            .map_err(|_| CacheRejection("CACHE_NETWORK_UNAVAILABLE"))?;
        let name = bridge_name(&raw, id, self.direct_ip())
            .ok_or(CacheRejection("CACHE_NETWORK_REJECTED"))?;
        Ok(Some(name.to_owned()))
    }

    pub(super) async fn check_attachment(
        &self,
        id: &str,
        port: Option<u16>,
    ) -> Result<Option<u16>> {
        let Some(network) = self.cache_network_id.as_deref() else {
            return Ok(None);
        };
        let mismatch = || CacheRejection("CACHE_NETWORK_MISMATCH");
        ensure!(full_id(id), mismatch());
        let name = self.check_cache_network().await?.ok_or_else(mismatch)?;
        if let Some(probe) = &self.private_binding {
            probe
                .check_attachment(self, id, network, &name, port)
                .await?;
            return Ok(None);
        }
        let wire = self
            .run_with_timeout(&["inspect", id, "--format", ATTACHMENT], 10)
            .await
            .map_err(|_| mismatch())?;
        attached(&wire, id, network, &name, port)
    }

    /// After creation/adoption we own this instance. A failure must take the
    /// supervisor's cleanup path, unlike a refusal to adopt a prior instance.
    pub(in crate::docker) async fn verify_owned_network(
        &self,
        id: &str,
        port: Option<u16>,
    ) -> Result<Option<u16>> {
        self.check_attachment(id, port)
            .await
            .map_err(|reason| anyhow::anyhow!("{reason}"))
    }

    pub(crate) async fn verify_owned_binding(
        &self,
        id: &str,
        port: u16,
        endpoint_port: u16,
    ) -> Result<()> {
        if self.network_pinned() {
            let current = self.verify_owned_network(id, Some(port)).await?;
            if self.private_binding.is_some() {
                ensure!(
                    current.is_none() && endpoint_port == port,
                    "CACHE_NETWORK_MISMATCH"
                );
            } else {
                ensure!(current == Some(endpoint_port), "CACHE_NETWORK_MISMATCH");
            }
        }
        Ok(())
    }
}
