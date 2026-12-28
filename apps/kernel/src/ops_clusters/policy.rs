use crate::config::Config;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs::File, io::Read, net::Ipv4Addr, path::Path};
use uuid::Uuid;

// Parse directly into closed structs. Deserializing to a Value first would
// silently choose the last occurrence of duplicate fields in policy or PUT.
pub(super) fn id<'de, D: Deserializer<'de>>(d: D) -> Result<Uuid, D::Error> {
    let raw = String::deserialize(d)?;
    parse_id(&raw).ok_or_else(|| serde::de::Error::custom("noncanonical id"))
}

pub(super) fn parse_id(raw: &str) -> Option<Uuid> {
    Uuid::parse_str(raw).ok().filter(|v| v.to_string() == raw)
}

pub(super) fn name<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let value = String::deserialize(d)?;
    let trimmed = value.trim();
    if !(1..=64).contains(&trimmed.chars().count())
        || value
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        || trimmed.contains(['/', '\\', '@', '?', '#', '='])
        || trimmed.parse::<std::net::IpAddr>().is_ok()
        || trimmed.to_ascii_lowercase().starts_with("bearer ")
    {
        return Err(serde::de::Error::custom("invalid display name"));
    }
    Ok(trimmed.to_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Policy {
    version: u8,
    #[serde(deserialize_with = "id")]
    pub workspace_id: Uuid,
    pub(super) collectors: Vec<Collector>,
    pub(super) profiles: Vec<Profile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Collector {
    #[serde(deserialize_with = "id")]
    pub collector_id: Uuid,
    #[serde(deserialize_with = "id")]
    pub node_id: Uuid,
    #[serde(deserialize_with = "name")]
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Profile {
    #[serde(deserialize_with = "id")]
    pub profile_id: Uuid,
    #[serde(deserialize_with = "id")]
    pub collector_id: Uuid,
    pub destination: Destination,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Destination {
    pub host: String,
    pub ipv4: Ipv4Addr,
    pub port: u16,
    pub path: String,
    pub tls: String,
}

impl Destination {
    pub fn digest(&self) -> String {
        let bytes = serde_json::to_vec(&(&self.host, self.ipv4, self.port, &self.path, &self.tls))
            .expect("fixed tuple is serializable");
        hex::encode(Sha256::digest(bytes))
    }

    fn valid(&self, allow_plain: bool) -> bool {
        let [a, b, c, d] = self.ipv4.octets();
        let blocked = matches!(
            (a, b, c, d),
            (0 | 127 | 224..=255, _, _, _)
                | (100, 64..=127, _, _)
                | (169, 254, _, _)
                | (192, 0, 0 | 2, _)
                | (192, 88, 99, _)
                | (198, 18 | 19, _, _)
                | (198, 51, 100, _)
                | (203, 0, 113, _)
                | (168, 63, 129, 16)
        );
        let host = self.host.as_bytes();
        !blocked
            && self.port != 0
            && (self.tls == "VERIFY" || (allow_plain && self.tls == "TEST_PLAINTEXT"))
            && (3..=253).contains(&host.len())
            && self
                .host
                .rsplit_once('.')
                .is_some_and(|(_, tld)| tld.as_bytes().first().is_some_and(u8::is_ascii_lowercase))
            && self.host.split('.').all(|s| {
                (1..=63).contains(&s.len())
                    && !s.starts_with('-')
                    && !s.ends_with('-')
                    && s.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            })
            && self.path.starts_with('/')
            && self.path.len() <= 256
            && !self.path.contains("//")
            && !self.path.split('/').any(|s| s == "." || s == "..")
            && self
                .path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._~/-".contains(&b))
    }

    pub fn overlaps(&self, url: &str) -> bool {
        url::Url::parse(url)
            .ok()
            .and_then(|u| {
                u.host_str()
                    .map(|h| h == self.host || h == self.ipv4.to_string())
            })
            .unwrap_or(false)
    }
}

impl Policy {
    pub fn read(path: &Path, cfg: &Config) -> Result<Self, &'static str> {
        if !path.is_absolute() || !path.is_file() {
            return Err("POLICY_FILE_INVALID");
        }
        let mut data = Vec::new();
        File::open(path)
            .and_then(|f| f.take(65537).read_to_end(&mut data))
            .map_err(|_| "POLICY_FILE_INVALID")?;
        let policy = Self::parse(&data, cfg.allow_insecure_source_endpoints)?;
        if policy.profiles.iter().any(|p| {
            [&cfg.public_url, &cfg.plugin_kernel_url, &cfg.database_url]
                .iter()
                .any(|s| p.destination.overlaps(s))
        }) {
            return Err("POLICY_ENDPOINT_DENIED");
        }
        Ok(policy)
    }

    fn parse(bytes: &[u8], allow_plain: bool) -> Result<Self, &'static str> {
        if bytes.len() > 65536 {
            return Err("POLICY_FILE_INVALID");
        }
        let policy: Self = serde_json::from_slice(bytes).map_err(|_| "POLICY_INVALID")?;
        let mut collectors = HashSet::new();
        let mut profiles = HashSet::new();
        let mut destinations = HashSet::new();
        if policy.version != 1
            || !(1..=4).contains(&policy.collectors.len())
            || !(1..=40).contains(&policy.profiles.len())
            || policy
                .collectors
                .iter()
                .any(|c| !collectors.insert(c.collector_id))
            || policy.profiles.iter().any(|p| {
                !profiles.insert(p.profile_id)
                    || !collectors.contains(&p.collector_id)
                    || !p.destination.valid(allow_plain)
                    || !destinations.insert((p.collector_id, p.destination.digest()))
            })
        {
            return Err("POLICY_INVALID");
        }
        Ok(policy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn fixture() -> Value {
        let mut p = serde_json::from_str::<Value>(include_str!(
            "../../../../contracts/examples/cluster-observation-v1.json"
        ))
        .unwrap()["valid"]["Policy"]
            .clone();
        for v in p["profiles"].as_array_mut().unwrap().iter_mut() {
            v["destination"]["ipv4"] = json!("10.80.0.3");
            v["destination"]["tls"] = json!("VERIFY");
        }
        p
    }

    #[test]
    fn closed_and_bounded_policy() {
        let mut p = fixture();
        let source = p.to_string();
        assert!(Policy::parse(source.as_bytes(), false).is_ok());
        let duplicate = source.replacen('{', r#"{"version":1,"#, 1);
        assert!(Policy::parse(duplicate.as_bytes(), false).is_err());
        assert!(Policy::parse(&vec![32; 65537], false).is_err());
        p["profiles"][0]["destination"]["tls"] = json!("TEST_PLAINTEXT");
        assert!(Policy::parse(p.to_string().as_bytes(), false).is_err());
        assert!(Policy::parse(p.to_string().as_bytes(), true).is_ok());
        for (field, bad) in [
            ("ipv4", "127.0.0.1"),
            ("ipv4", "169.254.169.254"),
            ("ipv4", "010.1.1.1"),
            ("host", "-x.example"),
            ("path", "/a/../s"),
            ("path", "//test"),
            ("path", "/x?a"),
            ("token", "not-allowed"),
        ] {
            let mut q = p.clone();
            q["profiles"][0]["destination"][field] = json!(bad);
            assert!(
                Policy::parse(q.to_string().as_bytes(), true).is_err(),
                "{field}"
            );
        }
        p["profiles"][1] = p["profiles"][0].clone();
        assert!(Policy::parse(p.to_string().as_bytes(), true).is_err());
    }
}
