//! Loopback wire tests against the published synthetic Cluster v1 examples.
//! No inherited session, credentials, proxies or running Kernel are used.
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::PathBuf,
    process::{Command, Output},
    thread,
    time::{Duration, Instant},
};

const WS: &str = "00000000-0000-4000-8000-000000000100";
const CLUSTER: &str = "00000000-0000-4000-8000-000000000200";

fn example(name: &str) -> Value {
    let all: Value = serde_json::from_str(include_str!(
        "../../../contracts/examples/cluster-observation-v1.json"
    ))
    .unwrap();
    all["valid"][name].clone()
}

struct Fixture {
    home: PathBuf,
    listener: TcpListener,
    url: String,
}

impl Fixture {
    fn new() -> Self {
        let temp = Command::new("mktemp").arg("-d").output().unwrap();
        assert!(temp.status.success());
        let home = fs::canonicalize(String::from_utf8(temp.stdout).unwrap().trim()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        fs::create_dir(home.join(".opsweave")).unwrap();
        fs::write(
            home.join(".opsweave/session.json"),
            json!({
                "url": url, "token": "fixture-only-token", "csrf": "fixture-only-csrf"
            })
            .to_string(),
        )
        .unwrap();
        Self {
            home,
            listener,
            url,
        }
    }

    fn command(&self, command: &str) -> Command {
        let mut cli = Command::new(env!("CARGO_BIN_EXE_opsctl"));
        cli.env_clear().env("HOME", &self.home).args([
            "cluster",
            command,
            "--workspace",
            WS,
            "--cluster",
            CLUSTER,
        ]);
        cli
    }

    fn apply(&self, desired: &str) -> Command {
        let file = self.home.join("desired.json");
        fs::write(&file, desired).unwrap();
        let mut cli = self.command("apply");
        cli.arg("--file").arg(file);
        cli
    }

    fn run(
        &self,
        mut command: Command,
        replies: Vec<(&'static str, u16, Value)>,
        exit: i32,
    ) -> Output {
        let listener = self.listener.try_clone().unwrap();
        let file = self.home.join("desired.json");
        listener.set_nonblocking(true).unwrap();
        let server = thread::spawn(move || {
            for (method, status, body) in replies {
                let start = Instant::now();
                let mut socket = loop {
                    if let Ok((socket, _)) = listener.accept() {
                        break socket;
                    }
                    assert!(
                        start.elapsed() < Duration::from_secs(12),
                        "missing {method}"
                    );
                    thread::sleep(Duration::from_millis(10));
                };
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut input = BufReader::new(&socket);
                let mut lines = Vec::new();
                loop {
                    let mut line = String::new();
                    assert!(input.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    lines.push(line.trim().to_string());
                }
                let suffix = if method == "PUT" {
                    ""
                } else {
                    "/configuration"
                };
                let path =
                    format!("/api/v1/apps/opsweave.ops/workspaces/{WS}/clusters/{CLUSTER}{suffix}");
                assert_eq!(lines[0], format!("{method} {path} HTTP/1.1"));
                assert!(lines
                    .iter()
                    .any(|l| l.eq_ignore_ascii_case("authorization: Bearer fixture-only-token")));
                assert!(lines
                    .iter()
                    .any(|l| l.eq_ignore_ascii_case("x-csrf-token: fixture-only-csrf")));
                if method == "PUT" {
                    let len = lines
                        .iter()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .unwrap()
                        .parse()
                        .unwrap();
                    let mut payload = vec![0; len];
                    input.read_exact(&mut payload).unwrap();
                    assert_eq!(
                        serde_json::from_slice::<Value>(&payload).unwrap(),
                        serde_json::from_slice::<Value>(&fs::read(&file).unwrap()).unwrap()
                    );
                }
                if status == 0 {
                    // Connection lost after accepting the complete write.
                    continue;
                }
                if status == 1 {
                    thread::sleep(Duration::from_millis(5200)); // exceeds the real write deadline
                    continue;
                }
                let output = body.to_string();
                write!(
                    socket,
                    "HTTP/1.1 {status} Test\r\nConnection: close\r\nLocation: /wrong\r\n\
                     Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{output}",
                    output.len()
                )
                .unwrap();
            }
        });
        let out = command.output().unwrap();
        server.join().unwrap();
        assert!(
            self.listener.accept().is_err(),
            "unexpected request or retried write"
        );
        assert_eq!(out.status.code(), Some(exit), "{out:?}");
        for secret in ["fixture-only-token", "fixture-only-csrf", "sentinel-detail"] {
            for stream in [&out.stderr, &out.stdout] {
                assert!(!String::from_utf8_lossy(stream).contains(secret));
            }
        }
        out
    }
}

#[test]
fn template_is_offline_private_stable_and_requires_approved_inputs() {
    let f = Fixture::new();
    let file = f.home.join("desired.json");
    let generate = |path: &std::path::Path| {
        let mut cli = Command::new(env!("CARGO_BIN_EXE_opsctl"));
        cli.env_clear()
            .env("HOME", f.home.join("no-session"))
            .args(["cluster", "template", "--file"])
            .arg(path);
        cli
    };
    let receipt = f.run(generate(&file), vec![], 0);
    let meta: Value = serde_json::from_slice(&receipt.stdout).unwrap();
    let stamp = meta["startedAt"].as_str().unwrap();
    assert!(stamp.ends_with('Z') && stamp.len() == 24);
    chrono::DateTime::parse_from_rfc3339(stamp).unwrap();
    let ids = meta["targetIds"].as_array().unwrap();
    assert_eq!(ids.len(), 3);
    let mut seen = std::collections::HashSet::new();
    for value in ids.iter().chain([&meta["clusterId"]]) {
        let id = uuid::Uuid::parse_str(value.as_str().unwrap()).unwrap();
        assert_eq!(id.get_version_num(), 4);
        assert!(seen.insert(id));
    }
    let bytes = fs::read(&file).unwrap();
    let draft: Value = serde_json::from_slice(&bytes).unwrap();
    let rows: Vec<_> = ids
        .iter()
        .map(|id| {
            json!({
                "targetId":id, "name":"", "profileId":"", "enabled":true
            })
        })
        .collect();
    assert_eq!(
        draft,
        json!({"expectedRevision":0, "name":"", "targets":rows})
    );
    let mut apply = f.command("apply");
    apply.arg("--file").arg(&file);
    f.run(apply, vec![], 2);
    let error = f.run(generate(&file), vec![], 2);
    assert!(error.stdout.is_empty());
    assert_eq!(
        String::from_utf8(error.stderr).unwrap().trim(),
        "CLUSTER_TEMPLATE_EXISTS"
    );
    assert!(f
        .run(generate(&f.home.join("missing/draft")), vec![], 1)
        .stdout
        .is_empty());
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let link = f.home.join("link");
        symlink(&file, &link).unwrap();
        f.run(generate(&link), vec![], 2);
    }
    assert_eq!(fs::read(file).unwrap(), bytes);
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let checked = Command::new("bash")
            .current_dir(root)
            .env("WORKSPACE_ROOT", self.home.parent().unwrap())
            .args(["scripts/ci/workspace-safety.sh", "check-remove"])
            .arg(&self.home)
            .arg("--owned")
            .arg(&self.home)
            .output()
            .unwrap();
        assert!(checked.status.success(), "{checked:?}");
        fs::remove_dir_all(&self.home).unwrap();
    }
}

#[test]
fn create_replay_rename_disable_and_get_config() {
    let f = Fixture::new();
    let mut cfg = example("Configuration");
    let mut desired = example("ApplyCluster");
    let mut receipt = example("Receipt");
    for (status, result, rev) in [
        (201, "CREATED", 1),
        (200, "UNCHANGED", 1),
        (200, "UPDATED", 2),
    ] {
        if rev == 2 {
            desired["expectedRevision"] = json!(1);
            desired["targets"][1]["enabled"] = json!(false);
            desired["name"] = json!("renamed");
            cfg["name"] = desired["name"].clone();
            cfg["targets"] = desired["targets"].clone();
            cfg["revision"] = json!(2);
        }
        receipt["result"] = json!(result);
        receipt["revision"] = json!(rev);
        cfg["targets"].as_array_mut().unwrap().reverse();
        let output = f.run(
            f.apply(&desired.to_string()),
            vec![("PUT", status, receipt.clone()), ("GET", 200, cfg.clone())],
            0,
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            receipt
        );
    }
    let mut get = f.command("get-config");
    get.env("OPSWEAVE_URL", &f.url);
    let output = f.run(get, vec![("GET", 200, cfg)], 0);
    let got: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(got["targets"], desired["targets"]);
    assert_eq!(got["name"], desired["name"]);
    assert_eq!(got["revision"], 2);
}

#[test]
fn timeout_and_loss_confirm_only_exact_readback() {
    let f = Fixture::new();
    for status in [0, 1, 503] {
        let out = f.run(
            f.apply(&example("ApplyCluster").to_string()),
            vec![
                ("PUT", status, Value::Null),
                ("GET", 200, example("Configuration")),
            ],
            0,
        );
        let confirmed: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(confirmed["confirmedBy"], "CONFIGURATION_READBACK");
        assert!(confirmed.get("result").is_none());
    }
}

#[test]
fn incompatible_or_cross_scope_receipt_is_not_a_lost_acknowledgement() {
    let f = Fixture::new();
    for (field, bad) in [
        ("workspaceId", json!(CLUSTER)),
        ("clusterId", json!(WS)),
        ("result", json!("UPDATED")),
        ("secret", json!("sentinel-detail")),
        ("futureField", json!("x".repeat(32 * 1024))),
    ] {
        let mut receipt = example("Receipt");
        receipt[field] = bad;
        f.run(
            f.apply(&example("ApplyCluster").to_string()),
            vec![
                ("PUT", 201, receipt),
                ("GET", 200, example("Configuration")),
            ],
            5,
        );
    }
}

#[test]
fn mismatched_inaccessible_or_unknown_configuration_never_confirms() {
    let f = Fixture::new();
    for (field, bad) in [
        ("workspaceId", json!(CLUSTER)),
        ("clusterId", json!(WS)),
        ("name", json!("changed")),
        ("revision", json!(2)),
        ("secret", json!("sentinel-detail")),
    ] {
        let mut cfg = example("Configuration");
        cfg[field] = bad;
        f.run(
            f.apply(&example("ApplyCluster").to_string()),
            vec![("PUT", 201, example("Receipt")), ("GET", 200, cfg)],
            5,
        );
    }
    let mut cfg = example("Configuration");
    cfg["targets"][2]["enabled"] = json!(false);
    f.run(
        f.apply(&example("ApplyCluster").to_string()),
        vec![("PUT", 0, Value::Null), ("GET", 200, cfg)],
        5,
    );
    f.run(
        f.apply(&example("ApplyCluster").to_string()),
        vec![("PUT", 0, Value::Null), ("GET", 403, Value::Null)],
        5,
    );
}

#[test]
fn conflict_denials_and_redirects_do_not_resend_or_expose_details() {
    let f = Fixture::new();
    for (status, exit) in [
        (401, 3),
        (403, 3),
        (404, 3),
        (422, 3),
        (307, 1),
        (409, 4),
        (429, 3),
    ] {
        let mut replies = vec![(
            "PUT",
            status,
            json!({"code":"FORBIDDEN","message":"sentinel-detail","requestId":"example","retryable":false}),
        )];
        if matches!(status, 409 | 429) {
            replies.push(("GET", 200, example("Configuration")));
        }
        let out = f.run(f.apply(&example("ApplyCluster").to_string()), replies, exit);
        if matches!(status, 409 | 429) {
            assert!(String::from_utf8_lossy(&out.stderr).contains("revision=1"));
            assert!(String::from_utf8_lossy(&out.stderr).contains("get-config"));
        }
    }
    f.run(f.command("get-config"), vec![("GET", 0, Value::Null)], 1);
}

#[test]
fn malformed_input_or_untrusted_origin_never_sends() {
    let f = Fixture::new();
    let sample = example("ApplyCluster").to_string();
    for invalid in [
        sample.replace(
            "\"expectedRevision\":0",
            "\"expectedRevision\":0,\"expectedRevision\":1",
        ),
        sample.replace("\"name\":", "\"endpoint\":\"sentinel-detail\",\"name\":"),
        sample.replace("000000000801", "000000000800"),
        sample.replace("000000000701", "000000000700"),
        sample.replace("000000000801", "invalid"),
        sample.replace("订单", "https://sentinel-detail"),
        sample.replace("订单", "\\u202e"),
        sample.replace("订单", "查询"),
        sample.replace("订单", &"x".repeat(65)),
        format!("{sample}{}", " ".repeat(32 * 1024)),
    ] {
        assert_ne!(invalid, sample);
        f.run(f.apply(&invalid), vec![], 2);
    }
    for url in [
        "https://example.invalid",
        "http://example.invalid",
        &format!("{}/path", f.url),
    ] {
        let mut cmd = f.command("get-config");
        cmd.env("OPSWEAVE_URL", url);
        f.run(cmd, vec![], 2);
    }
}
