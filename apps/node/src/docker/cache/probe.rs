//! ADR-059/060. A single HTTP Probe or pinned service in the same isolated network namespace
//! as the Node. The interface and profile are operator input only.
use super::{full_id, CacheRejection, DockerAdapter};
use anyhow::{ensure, Result};
use opsweave_contracts::DesiredWorkload;
use std::net::Ipv4Addr;
use uuid::Uuid;

const ATTACHMENT: &str = concat!(
    "{{.Id}}|{{.HostConfig.NetworkMode}}|{{.State.Running}}|{{.HostConfig.Privileged}}|",
    "{{.HostConfig.PublishAllPorts}}|{{len .NetworkSettings.Networks}}|",
    "{{range $name, $net := .NetworkSettings.Networks}}{{$name}}|{{$net.NetworkID}}|",
    "{{$net.IPAMConfig.IPv4Address}}|{{$net.IPAddress}}{{end}}|",
    "{{.AppArmorProfile}}|{{json .HostConfig.SecurityOpt}}|",
    "{{json .HostConfig.PortBindings}}|{{json .NetworkSettings.Ports}}|{{.State.Pid}}"
);
const IDENTITY: &str = concat!(
    "{{.Id}}|{{.Config.Image}}|",
    r#"{{index .Config.Labels "opsweave.installation-id"}}|{{index .Config.Labels "opsweave.managed"}}|"#,
    r#"{{index .Config.Labels "opsweave.node-id"}}|{{index .Config.Labels "opsweave.instance-id"}}|"#,
    r#"{{index .Config.Labels "opsweave.deployment-id"}}|{{index .Config.Labels "opsweave.plugin-id"}}|"#,
    r#"{{index .Config.Labels "opsweave.version"}}|{{index .Config.Labels "opsweave.cache-generation"}}"#
);

#[derive(Clone, Debug)]
pub(in crate::docker) struct PrivateBinding {
    service: Option<ServicePin>,
    pub(in crate::docker) ip: Ipv4Addr,
    pub(in crate::docker) profile: String,
}

#[derive(Clone, Debug)]
struct ServicePin {
    id: String,
    api_prefix: &'static str,
    image: String,
}

fn enforcing_name(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == 24
            && suffix
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

impl DockerAdapter {
    /// Only local deployment arguments can choose the purpose of a private address.
    pub fn with_private_binding(mut self, args: &crate::config::Args) -> Result<Self> {
        let (id, ip, image, profile) = match (
            args.cache_service_id.as_deref(),
            args.cache_service_ip,
            args.cache_service_image.as_deref(),
            args.cache_apparmor_profile.as_deref(),
        ) {
            (None, None, None, _) => {
                return self.with_private_probe(
                    args.cache_probe_ip,
                    args.cache_apparmor_profile.clone(),
                    args.max_instances,
                )
            }
            (Some(id), Some(ip), Some(image), Some(profile)) => (id, ip, image, profile),
            _ => anyhow::bail!("CACHE_SERVICE_CONFIG_INVALID"),
        };
        let api_prefix = match id {
            "dev.opsweave.hello" => "/api/hello",
            "opsweave.data-catalog" => "/api/data-catalog",
            "opsweave.data-integration" => "/api/data-integration",
            _ => anyhow::bail!("CACHE_SERVICE_CONFIG_INVALID"),
        };
        ensure!(
            self.private_binding.is_none()
                && self.cache_only()
                && self.network_pinned()
                && args.cache_probe_ip.is_none()
                && args.max_instances == 1
                && ip.is_private()
                && enforcing_name(profile, "opsweave-p6-")
                && super::qualified_reference(image),
            "CACHE_SERVICE_CONFIG_INVALID"
        );
        self.private_binding = Some(PrivateBinding {
            ip,
            profile: profile.into(),
            service: Some(ServicePin {
                id: id.into(),
                api_prefix,
                image: image.into(),
            }),
        });
        Ok(self)
    }

    pub fn private_service(&self) -> Option<(&str, &str)> {
        let service = self.private_binding.as_ref()?.service.as_ref()?;
        Some((&service.id, service.api_prefix))
    }

    #[cfg(test)]
    pub fn private_probe_ip(&self) -> Option<Ipv4Addr> {
        self.private_binding
            .as_ref()
            .filter(|binding| binding.service.is_none())
            .map(|binding| binding.ip)
    }

    pub fn with_private_probe(
        mut self,
        ip: Option<Ipv4Addr>,
        profile: Option<String>,
        max_instances: u32,
    ) -> Result<Self> {
        let (ip, profile) = match (ip, profile) {
            (None, None) if self.private_binding.is_none() => return Ok(self),
            (Some(ip), Some(profile)) => (ip, profile),
            _ => anyhow::bail!("CACHE_PROBE_CONFIG_INVALID"),
        };
        ensure!(
            self.private_binding.is_none()
                && self.cache_only()
                && self.network_pinned()
                && max_instances == 1
                && ip.is_private()
                && enforcing_name(&profile, "opsweave-p3-"),
            "CACHE_PROBE_CONFIG_INVALID"
        );
        self.private_binding = Some(PrivateBinding {
            ip,
            profile,
            service: None,
        });
        Ok(self)
    }

    pub fn direct_ip(&self) -> Option<Ipv4Addr> {
        self.private_binding.as_ref().map(|p| p.ip)
    }

    pub(crate) fn check_probe_workload(&self, workload: &DesiredWorkload, port: u16) -> Result<()> {
        if let Some(service) = self
            .private_binding
            .as_ref()
            .and_then(|v| v.service.as_ref())
        {
            ensure!(
                workload.plugin_id == service.id
                    && workload.backend.image_ref == service.image
                    && workload.backend.api_prefix == service.api_prefix
                    && workload.backend.container_port == 8080
                    && port == 8080
                    && workload.backend.readiness_path == "/_opsweave/health/ready"
                    && workload.backend.liveness_path == "/_opsweave/health/live"
                    && workload.backend.startup_path.as_deref()
                        == Some("/_opsweave/health/startup"),
                CacheRejection("CACHE_SERVICE_WORKLOAD_REJECTED")
            );
            return Ok(());
        }
        ensure!(
            self.private_binding.is_none()
                || (workload.plugin_id == "opsweave.http-probe"
                    && workload.backend.container_port == 8080
                    && port == 8080),
            CacheRejection("CACHE_PROBE_WORKLOAD_REJECTED")
        );
        Ok(())
    }

    /// Image and labels are immutable for this full ID. Never adopt a
    /// same-name container from another deployment or generation.
    pub(crate) async fn check_probe_identity(
        &self,
        id: &str,
        workload: &DesiredWorkload,
        node_id: Uuid,
    ) -> Result<()> {
        if self.private_binding.is_none() {
            return Ok(());
        }
        self.check_probe_workload(workload, workload.backend.container_port)?;
        let mismatch = || CacheRejection("CACHE_PROBE_IDENTITY_MISMATCH");
        ensure!(full_id(id), mismatch());
        let installation = self
            .installation_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(mismatch)?;
        let wire = self
            .run_with_timeout(&["inspect", id, "--format", IDENTITY], 10)
            .await
            .map_err(|_| mismatch())?;
        let expected = format!(
            "{id}|{}|{installation}|true|{node_id}|{}|{}|{}|{}|{}",
            workload.backend.image_ref,
            workload.instance_id,
            workload.deployment_id,
            workload.plugin_id,
            workload.version,
            workload.generation,
        );
        ensure!(
            wire == expected && wire.split('|').count() == 10,
            mismatch()
        );
        Ok(())
    }
}

impl PrivateBinding {
    pub(super) async fn check_attachment(
        &self,
        docker: &DockerAdapter,
        id: &str,
        network: &str,
        name: &str,
        port: Option<u16>,
    ) -> Result<()> {
        let mismatch = CacheRejection::network_mismatch;
        let wire = docker
            .run_with_timeout(&["inspect", id, "--format", ATTACHMENT], 10)
            .await
            .map_err(|_| mismatch())?;
        if let Some(pid) = self.attachment_pid(&wire, id, network, name, port)? {
            // Rootless Docker can lose the displayed profile on start.
            // The configured option alone is never evidence of enforcement.
            let actual = tokio::fs::read_to_string(format!("/proc/{pid}/attr/current"))
                .await
                .map_err(|_| CacheRejection("CACHE_PROBE_APPARMOR_UNVERIFIED"))?;
            self.enforcing(&actual)?;
        }
        Ok(())
    }

    fn enforcing(&self, value: &str) -> Result<()> {
        ensure!(
            value.trim_end_matches('\n') == format!("{} (enforce)", self.profile),
            CacheRejection("CACHE_PROBE_APPARMOR_UNVERIFIED")
        );
        Ok(())
    }

    fn attachment_pid(
        &self,
        wire: &str,
        id: &str,
        network: &str,
        name: &str,
        port: Option<u16>,
    ) -> Result<Option<u32>> {
        let mismatch = CacheRejection::network_mismatch;
        let parts: Vec<_> = wire.split('|').collect();
        let [actual, mode, running, "false", "false", "1", key, peer, requested, address, profile, opts, bindings, ports, pid] =
            parts.as_slice()
        else {
            return Err(mismatch().into());
        };
        ensure!(
            *actual == id
                && *mode == network
                && *key == name
                && *requested == self.ip.to_string()
                && matches!(*bindings, "{}" | "null")
                && matches!(*ports, "{}" | "null" | r#"{"8080/tcp":null}"#),
            mismatch()
        );
        let options = serde_json::from_str::<[String; 2]>(opts).map_err(|_| mismatch())?;
        ensure!(
            options.contains(&format!("apparmor={}", self.profile))
                && options.iter().any(|opt| opt == "no-new-privileges"),
            mismatch()
        );
        match port {
            None => {
                ensure!(
                    *running == "false"
                        && *pid == "0"
                        && *profile == self.profile
                        && (peer.is_empty() || *peer == network)
                        && (matches!(*address, "" | "invalid IP") || *address == *requested),
                    mismatch()
                );
                Ok(None)
            }
            Some(8080) => {
                ensure!(
                    *running == "true"
                        && *peer == network
                        && *address == *requested
                        && (profile.is_empty() || *profile == self.profile),
                    mismatch()
                );
                let pid = pid
                    .parse::<u32>()
                    .ok()
                    .filter(|p| *p > 0)
                    .ok_or_else(mismatch)?;
                Ok(Some(pid))
            }
            _ => Err(mismatch().into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROFILE: &str = "opsweave-p3-0123456789abcdef01234567";
    fn probe() -> PrivateBinding {
        PrivateBinding {
            ip: Ipv4Addr::new(10, 231, 77, 3),
            profile: PROFILE.into(),
            service: None,
        }
    }

    #[test]
    fn only_the_requested_bridge_ip_profile_and_unpublished_port_are_accepted() {
        let probe = probe();
        let created = format!(
            r#"id|net|false|false|false|1|pilot||10.231.77.3|invalid IP|{PROFILE}|["apparmor={PROFILE}","no-new-privileges"]|{{}}|{{}}|0"#
        );
        let running = format!(
            r#"id|net|true|false|false|1|pilot|net|10.231.77.3|10.231.77.3||["apparmor={PROFILE}","no-new-privileges"]|{{}}|{{"8080/tcp":null}}|123"#
        );
        let parse = |raw: &str, port| probe.attachment_pid(raw, "id", "net", "pilot", port);
        assert_eq!(parse(&created, None).unwrap(), None);
        assert_eq!(parse(&running, Some(8080)).unwrap(), Some(123));
        assert!(parse(&created, Some(8080)).is_err());
        assert!(parse(&running, Some(8081)).is_err());
        assert!(parse(&running, None).is_err());
        for bad in [
            created.replace("invalid IP", "10.231.77.4"),
            created.replace("10.231.77.3", ""),
            created.replacen(PROFILE, "", 1),
            created.replace("pilot||", "pilot|other|"),
            created.replace("id|net|", "id|pilot|"),
            created.replace("|{}|{}|", r#"|{"8080/tcp":[]}|{}|"#),
        ] {
            assert!(parse(&bad, None).is_err());
        }
        for bad in [
            running.replace("id|net|", "foreign|net|"),
            running.replace("id|net|", "id|host|"),
            running.replace("pilot|net|", "pilot||"),
            running.replace("pilot|net|", "pilot|other|"),
            running.replace("|1|", "|2|"),
            running.replace("|false|false|", "|false|true|"),
            running.replace("|false|false|", "|true|false|"),
            running.replacen("10.231.77.3", "10.231.77.4", 1),
            running.replace("10.231.77.3||", "10.231.77.4||"),
            running.replace("10.231.77.3||", "10.231.77.3|unconfined|"),
            running.replace("10.231.77.3||", "invalid IP||"),
            running.replace(PROFILE, "unconfined"),
            running.replace("no-new-privileges", "seccomp=unconfined"),
            running.replace("null", r#"[{"HostPort":"8080"}]"#),
            running.replace("|123", "|0"),
        ] {
            assert!(parse(&bad, Some(8080)).is_err(), "{bad}");
        }
        assert!(probe.enforcing(&format!("{PROFILE} (enforce)\n")).is_ok());
        for bad in [
            "",
            "unconfined",
            "other (enforce)",
            &format!("{PROFILE} (complain)"),
        ] {
            assert!(probe.enforcing(bad).is_err());
        }
    }
}
