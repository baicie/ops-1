//! Node-local image admission. The deployer must separately establish OCI
//! publisher trust and actual resource/network isolation (ADR-055).
mod network;
mod probe;
pub(super) use network::full_id;
pub(super) use probe::PrivateBinding;

use super::DockerAdapter;
use crate::config::ImagePolicy;
use anyhow::{ensure, Result};
use std::fmt;

/// No container has been touched. The supervisor must not remove the previous
/// instance just because the proposed revision failed local admission.
#[derive(Debug)]
pub(crate) struct CacheRejection(&'static str);

impl CacheRejection {
    pub(crate) fn network_mismatch() -> Self {
        Self("CACHE_NETWORK_MISMATCH")
    }
}

impl fmt::Display for CacheRejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for CacheRejection {}

fn qualified_reference(value: &str) -> bool {
    // The common Manifest validator supplies the lower-case SHA-256 and
    // character allowlist. For a cache key, never rely on Docker expanding a
    // shorthand, tag, host alias or an implicit library path.
    if value.len() > 255 + 72 || !opsweave_contracts::is_image_ref(value) {
        return false;
    }
    let Some((registry, path)) = value
        .split_once('@')
        .and_then(|(name, _)| name.split_once('/'))
    else {
        return false;
    };
    let host = match registry.split_once(':') {
        Some((host, port))
            if port
                .parse::<u16>()
                .is_ok_and(|n| n > 0 && n.to_string() == port) =>
        {
            host
        }
        Some(_) => return false,
        None if registry == "localhost" || registry.contains('.') => registry,
        None => return false,
    };
    let valid_part = |s: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && !s.ends_with('-')
            && s.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    };
    host.split('.')
        .all(|label| label.len() <= 63 && valid_part(label))
        && path.split(['/', '.', '_']).all(valid_part)
}

impl DockerAdapter {
    pub fn with_image_policy(mut self, policy: ImagePolicy) -> Result<Self> {
        ensure!(
            policy == ImagePolicy::CacheOnly || self.cache_network_id.is_none(),
            "CACHE_NETWORK_POLICY_REQUIRED"
        );
        if policy == ImagePolicy::CacheOnly {
            ensure!(
                self.host
                    .strip_prefix("unix://")
                    .is_some_and(|path| path.starts_with('/') && path.len() > 1),
                "CACHE_LOCAL_SOCKET_REQUIRED"
            );
        }
        self.image_policy = policy;
        Ok(self)
    }

    pub(crate) fn cache_only(&self) -> bool {
        self.image_policy == ImagePolicy::CacheOnly
    }

    pub(crate) async fn verify_cached_adoption(
        &self,
        id: &str,
        expected: i64,
        port: u16,
    ) -> Result<Option<u16>> {
        ensure!(
            !self.network_pinned() || full_id(id),
            CacheRejection::network_mismatch()
        );
        let generation = self
            .run_with_timeout(
                &[
                    "inspect",
                    id,
                    "--format",
                    r#"{{index .Config.Labels "opsweave.cache-generation"}}"#,
                ],
                10,
            )
            .await
            .map_err(|_| CacheRejection("CACHE_GENERATION_MISMATCH"))?;
        ensure!(
            generation == expected.to_string(),
            CacheRejection("CACHE_GENERATION_MISMATCH")
        );
        self.check_attachment(id, Some(port)).await
    }

    pub(super) async fn check_cache_engine(&self) -> Result<()> {
        let raw = self
            .run_with_timeout(
                &[
                    "info",
                    "--format",
                    "{{json .SecurityOptions}}|{{.CgroupVersion}}|{{.CgroupDriver}}",
                ],
                10,
            )
            .await
            .map_err(|_| CacheRejection("CACHE_ENGINE_UNAVAILABLE"))?;
        let rootless = raw
            .strip_suffix("|2|systemd")
            .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
            .is_some_and(|opts| opts.iter().any(|opt| opt == "name=rootless"));
        ensure!(rootless, CacheRejection("CACHE_ROOTLESS_CGROUP_REQUIRED"));
        self.check_cache_network().await?;
        Ok(())
    }

    pub(super) async fn verify_cached_image(&self, image_ref: &str) -> Result<()> {
        ensure!(
            qualified_reference(image_ref),
            CacheRejection("CACHE_QUALIFIED_DIGEST_REQUIRED")
        );
        self.check_cache_engine().await?;
        let raw = self
            .run_with_timeout(
                &[
                    "image",
                    "inspect",
                    image_ref,
                    "--format",
                    "{{json .RepoDigests}}",
                ],
                10,
            )
            .await
            .map_err(|_| CacheRejection("CACHE_IMAGE_UNAVAILABLE"))?;
        let exact = serde_json::from_str::<Vec<String>>(&raw)
            .is_ok_and(|refs| refs.iter().any(|value| value == image_ref));
        ensure!(exact, CacheRejection("CACHE_DIGEST_MISMATCH"));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::qualified_reference;

    #[test]
    fn cache_only_requires_a_qualified_registry_path_and_digest() {
        let digest = "a".repeat(64);
        for valid in [
            "example.invalid/a/b-c",
            "localhost:5000/ops/http_probe",
            "example:443/a.b",
        ] {
            assert!(qualified_reference(&format!("{valid}@sha256:{digest}")));
        }
        for invalid in [
            "app",
            "team/app",
            "a.b/",
            "a.b/../../x",
            "a.b//c",
            "a.b/UPPER",
            "a.b/c:latest",
            "https://a.b/x",
            "a.b:65536/x",
            "a.b:-1/x",
            "a.b:/x",
            "a.b:00080/x",
            "a..b/x",
            "-a.b/x",
            "user@a.b/x",
            "a.b/x@sha256:abc",
        ] {
            assert!(
                !qualified_reference(&format!("{invalid}@sha256:{digest}")),
                "{invalid}"
            );
        }
        for invalid in [
            "a.b/x:latest",
            "a.b/x@sha256:abc",
            &format!("a.b/x@sha256:{}", digest.to_uppercase()),
        ] {
            assert!(!qualified_reference(invalid));
        }
    }
}
