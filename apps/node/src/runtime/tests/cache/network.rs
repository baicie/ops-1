//! The daemon is a local command fixture. No networks or containers are created.
use super::{run_once, setup, workload_for, InstanceRuntime, RunOutcome, Shared, IMAGE};
use crate::config::{Args, ImagePolicy};
use crate::docker::{serial_docker_test, CacheRejection, DockerAdapter};
use clap::Parser;
use std::{fs, path::Path, sync::Arc};
use tokio::sync::watch;
use uuid::Uuid;

mod probe;

const NETWORK: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CONTAINER: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

fn bridge() -> String {
    format!(
        r#"{NETWORK}|pilot|local|bridge|true|false|false|false|false|true|[{{"Subnet":"172.28.0.0/24"}}]"#
    )
}

fn running() -> String {
    format!(
        r#"{CONTAINER}|{NETWORK}|true|false|false|1|pilot|{NETWORK}|{{"7000/tcp":[{{"HostIp":"127.0.0.1","HostPort":"32768"}}]}}"#
    )
}

fn pinned(path: &Path) -> Arc<Shared> {
    let mut shared = setup(path);
    let adapter = &mut Arc::get_mut(&mut shared).unwrap().docker;
    *adapter = adapter
        .clone()
        .with_cache_network_id(Some(NETWORK.into()))
        .unwrap();
    fs::write(path.join("network-id"), NETWORK).unwrap();
    fs::write(path.join("container-id"), CONTAINER).unwrap();
    fs::write(path.join("bridge"), bridge()).unwrap();
    fs::write(
        path.join("created"),
        format!("{CONTAINER}|{NETWORK}|false|false|false|1|pilot||null"),
    )
    .unwrap();
    fs::write(path.join("running"), running()).unwrap();
    shared
}

async fn create(shared: &Shared) -> anyhow::Result<String> {
    shared
        .docker
        .create_and_start(
            &workload_for(IMAGE),
            IMAGE,
            7000,
            Uuid::new_v4(),
            &Default::default(),
            None,
            &[],
        )
        .await
}

#[test]
fn pin_requires_cache_only_and_one_full_network_id() {
    let bare = DockerAdapter::new("unused".into(), "unix:///test.sock".into());
    let args = Args::try_parse_from(["node", "--image-policy", "cache-only"]).unwrap();
    assert!(args.cache_network_id.is_none());
    assert!(Args::try_parse_from(["node", "--cache-network-id"]).is_err());
    assert!(Args::try_parse_from([
        "node",
        "--cache-network-id",
        NETWORK,
        "--cache-network-id",
        CONTAINER
    ])
    .is_err());
    assert!(bare
        .clone()
        .with_cache_network_id(Some(NETWORK.into()))
        .is_err());
    let cache = bare.with_image_policy(ImagePolicy::CacheOnly).unwrap();
    for invalid in [
        "",
        "pilot",
        "bridge",
        "host",
        "none",
        "container:other",
        &NETWORK[..12],
        &NETWORK.to_uppercase(),
        &format!("{NETWORK} "),
        &format!("{NETWORK},{CONTAINER}"),
    ] {
        let err = cache
            .clone()
            .with_cache_network_id(Some(invalid.into()))
            .unwrap_err();
        assert_eq!(err.to_string(), "CACHE_NETWORK_ID_INVALID");
    }
    let args = Args::try_parse_from([
        "node",
        "--image-policy",
        "cache-only",
        "--cache-network-id",
        NETWORK,
    ])
    .unwrap();
    let bound = cache.with_cache_network_id(args.cache_network_id).unwrap();
    assert!(bound.network_pinned());
    assert!(bound.with_image_policy(ImagePolicy::Pull).is_err());
}

#[tokio::test]
async fn network_admission_rejects_missing_ambiguous_and_unsafe_bridges_before_registration() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = pinned(dir.path());
    let file = dir.path().join("bridge");
    let valid = bridge();
    fs::rename(&file, dir.path().join("hidden")).unwrap();
    assert_eq!(
        shared.docker.version().await.unwrap_err().to_string(),
        "CACHE_NETWORK_UNAVAILABLE"
    );
    for bad in [
        String::new(),
        format!("{valid}\n{valid}"),
        valid.replace(NETWORK, CONTAINER),
        valid.replace("pilot", "bridge"),
        valid.replace("local", "swarm"),
        valid.replace("bridge", "overlay"),
        valid.replace("bridge|true", "bridge|false"),
        valid.replace("false|false|false|false", "true|false|false|false"),
        valid.replace("false|false|false|false", "false|true|false|false"),
        valid.replace("false|false|false|false", "false|false|true|false"),
        valid.replace("false|false|false|false", "false|false|false|true"),
        valid.replace("true|[", "false|["),
        valid.replace("172.28.0.0", "172.32.0.0"),
        valid.replace("/24", "/8"),
        valid.replace("172.28.0.0", "172.28.0.1"),
        valid.replace("}]", r#"},{"Subnet":"10.0.0.0/24"}]"#),
    ] {
        fs::write(&file, bad).unwrap();
        assert_eq!(
            shared.docker.version().await.unwrap_err().to_string(),
            "CACHE_NETWORK_REJECTED"
        );
    }
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(calls
        .lines()
        .all(|s| s.starts_with("info ") || s.starts_with("network inspect ")));
    fs::write(file, valid).unwrap();
    assert_eq!(shared.docker.version().await.unwrap(), "test");
}

#[tokio::test]
async fn pinned_create_only_starts_the_checked_container_on_its_exact_network() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = pinned(dir.path());
    assert_eq!(create(&shared).await.unwrap(), CONTAINER);
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    let command = calls.lines().find(|s| s.starts_with("create ")).unwrap();
    assert_eq!(command.matches("--network").count(), 1);
    assert!(command.contains(&format!(" --network={NETWORK} ")));
    assert!(command.contains(" --publish 127.0.0.1::7000 "));
    assert!(command.ends_with(&format!("--pull=never {IMAGE}")));
    let (before, after) = calls.split_once(&format!("start {CONTAINER}\n")).unwrap();
    for part in [before, after] {
        assert!(part.contains(&format!(
            "inspect {CONTAINER} --format {{{{.Id}}}}|{{{{.HostConfig.NetworkMode}}}}"
        )));
    }
    assert!(calls.lines().all(|s| !s.starts_with("pull ")
        && (!s.starts_with("network ") || s.starts_with("network inspect "))));
}

#[tokio::test]
async fn pinned_network_timeout_and_label_override_refuse_before_any_replacement() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = pinned(dir.path());
    fs::write(dir.path().join("existing"), []).unwrap();
    fs::write(dir.path().join("stalled-network"), []).unwrap();
    for label in [
        "opsweave.node-id=other",
        "opsweave.installation-id=other",
        "opsweave.cache-generation=3",
    ] {
        let err = shared
            .docker
            .create_and_start_guarded(
                &workload_for(IMAGE),
                IMAGE,
                7000,
                Uuid::new_v4(),
                &Default::default(),
                &[label.into()],
                || Ok(()),
                || panic!("unexpected token write"),
            )
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "CACHE_NETWORK_LABEL_CONFLICT");
        assert!(err.is::<CacheRejection>());
    }
    let err = tokio::time::timeout(std::time::Duration::from_secs(15), create(&shared))
        .await
        .expect("network admission hung")
        .unwrap_err();
    assert_eq!(err.to_string(), "CACHE_NETWORK_UNAVAILABLE");
    assert!(err.is::<CacheRejection>());
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(calls
        .lines()
        .all(|s| s.starts_with("info ") || s.starts_with("network inspect ")));
}

#[tokio::test]
async fn pinned_admission_rechecks_cancellation_before_token_publication_and_start() {
    let _lock = serial_docker_test().await;
    for after_create in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let shared = pinned(dir.path());
        let calls = dir.path().join("calls");
        let err = shared
            .docker
            .create_and_start_guarded(
                &workload_for(IMAGE),
                IMAGE,
                7000,
                Uuid::new_v4(),
                &Default::default(),
                &[],
                || {
                    let log = fs::read_to_string(&calls).unwrap_or_default();
                    let cancelled = if after_create {
                        log.contains("HostConfig.NetworkMode")
                    } else {
                        log.lines()
                            .filter(|s| s.starts_with("network inspect "))
                            .count()
                            == 2
                    };
                    anyhow::ensure!(!cancelled, "WORKLOAD_CANCELLED");
                    Ok(())
                },
                || {
                    assert!(after_create, "token published after cancellation");
                    Ok(None)
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "WORKLOAD_CANCELLED");
        assert_eq!(dir.path().join("removed").is_file(), after_create);
        let log = fs::read_to_string(calls).unwrap();
        assert_eq!(log.lines().any(|s| s.starts_with("create ")), after_create);
        assert!(!log.lines().any(|s| s.starts_with("start ")));
    }
}

#[tokio::test]
async fn mismatches_after_creation_use_the_ownership_cleanup_path() {
    let _lock = serial_docker_test().await;
    for phase in ["created", "running"] {
        let dir = tempfile::tempdir().unwrap();
        let shared = pinned(dir.path());
        let state = dir.path().join(phase);
        let raw = fs::read_to_string(&state).unwrap();
        fs::write(state, raw.replace("|1|pilot|", "|2|pilot|")).unwrap();
        let err = create(&shared).await.unwrap_err();
        assert_eq!(err.to_string(), "CACHE_NETWORK_MISMATCH");
        assert!(!err.is::<CacheRejection>());
        assert!(dir.path().join("removed").is_file());
        let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
        assert_eq!(
            calls.lines().any(|s| s.starts_with("start ")),
            phase == "running"
        );
    }
}

#[tokio::test]
async fn adoption_requires_the_sole_live_binding_by_container_id_and_preserves_rejected_instances()
{
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = pinned(dir.path());
    let runtime = InstanceRuntime::new(workload_for(IMAGE));
    let (_sender, mut cancel) = watch::channel(false);
    let file = dir.path().join("running");
    let wire = running();
    fs::write(dir.path().join("existing"), []).unwrap();
    for bad in [
        String::new(),
        wire.replace(CONTAINER, NETWORK),
        wire.replace(&format!("pilot|{NETWORK}"), "pilot|"),
        wire.replace("pilot", "extra"),
        wire.replace(&format!("pilot|{NETWORK}"), &format!("pilot|{CONTAINER}")),
        wire.replacen(NETWORK, "host", 1),
        wire.replacen(NETWORK, "container:other", 1),
        wire.replace("|1|", "|2|"),
        wire.replace("|true|false|false|", "|true|true|false|"),
        wire.replace("|true|false|false|", "|true|false|true|"),
        wire.replace("127.0.0.1", "0.0.0.0"),
        wire.replace("7000/tcp", "7001/tcp"),
    ] {
        fs::write(&file, bad).unwrap();
        let err = run_once(&shared, &runtime, &mut cancel, &mut None)
            .await
            .err()
            .unwrap();
        assert!(err.is::<CacheRejection>());
        assert_eq!(err.to_string(), "CACHE_NETWORK_MISMATCH");
    }
    fs::write(&file, wire).unwrap();
    fs::write(dir.path().join("foreign"), []).unwrap();
    let err = run_once(&shared, &runtime, &mut cancel, &mut None)
        .await
        .err()
        .unwrap();
    assert!(err.is::<CacheRejection>());
    fs::rename(dir.path().join("foreign"), dir.path().join("recovered")).unwrap();
    assert!(matches!(
        run_once(&shared, &runtime, &mut cancel, &mut None).await,
        Ok(RunOutcome::Exited(_))
    ));
    assert_eq!(
        runtime.status_copy().container_id.as_deref(),
        Some(CONTAINER)
    );
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(!calls
        .lines()
        .any(|s| ["start ", "create ", "rm ", "stop ", "pull "]
            .iter()
            .any(|p| s.starts_with(*p))));
}

#[tokio::test]
async fn pinned_creation_never_replaces_an_existing_container_or_claims_it_on_refusal() {
    let _lock = serial_docker_test().await;
    for marker in ["wrong-image", "stopped", "foreign"] {
        let dir = tempfile::tempdir().unwrap();
        let shared = pinned(dir.path());
        fs::write(dir.path().join("existing"), []).unwrap();
        fs::write(dir.path().join(marker), []).unwrap();
        let runtime = InstanceRuntime::new(workload_for(IMAGE));
        let (_sender, mut cancel) = watch::channel(false);
        let mut owned = None;
        let err = run_once(&shared, &runtime, &mut cancel, &mut owned)
            .await
            .err()
            .unwrap();
        assert!(err.is::<CacheRejection>());
        assert!(owned.is_none());
        assert!(create(&shared).await.unwrap_err().is::<CacheRejection>());
        crate::runtime::cleanup(&shared, &runtime.workload, &mut owned).await;
        let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
        assert!(calls.lines().all(|s| !["create ", "start ", "stop ", "rm "]
            .iter()
            .any(|p| s.starts_with(*p))));
    }
}

#[tokio::test]
async fn pinned_cleanup_is_scoped_to_the_adopted_id_even_after_status_is_cleared() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = pinned(dir.path());
    let runtime = InstanceRuntime::new(workload_for(IMAGE));
    let (_sender, mut cancel) = watch::channel(false);
    fs::write(dir.path().join("existing"), []).unwrap();
    // The fallback CLI answer deliberately differs from this binding.
    fs::write(
        dir.path().join("running"),
        running().replace("32768", "31827"),
    )
    .unwrap();
    let mut owned = None;
    assert!(matches!(
        run_once(&shared, &runtime, &mut cancel, &mut owned).await,
        Ok(RunOutcome::Exited(_))
    ));
    assert_eq!(owned.as_deref(), Some(CONTAINER));
    assert_eq!(runtime.status_copy().host_port, Some(31827));
    runtime.set_state(super::RuntimeState::Stopped, None);
    crate::runtime::cleanup(&shared, &runtime.workload, &mut owned).await;
    assert!(owned.is_none());
    assert!(dir.path().join("removed").is_file());
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert_eq!(
        calls
            .lines()
            .filter(|s| s.starts_with("rm "))
            .collect::<Vec<_>>(),
        vec![format!("rm -f {CONTAINER}")]
    );
}

#[tokio::test]
async fn pinned_port_change_rejects_refresh_and_start_failure_cannot_remove_a_replacement() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = pinned(dir.path());
    fs::write(dir.path().join("existing"), []).unwrap();
    shared
        .docker
        .verify_owned_binding(CONTAINER, 7000, 32768)
        .await
        .unwrap();
    let err = shared
        .docker
        .verify_owned_binding(CONTAINER, 7000, 32767)
        .await
        .unwrap_err();
    assert!(!err.is::<CacheRejection>());
    assert_eq!(err.to_string(), "CACHE_NETWORK_MISMATCH");
    fs::rename(dir.path().join("existing"), dir.path().join("drained")).unwrap();
    fs::write(dir.path().join("replacement"), NETWORK).unwrap();
    fs::write(dir.path().join("fail-start"), []).unwrap();
    let err = create(&shared).await.unwrap_err();
    assert_eq!(err.to_string(), "CONTAINER_CLEANUP_UNCONFIRMED");
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(!calls
        .lines()
        .any(|s| s.starts_with("stop ") || s.starts_with("rm ")));
}

#[tokio::test]
async fn remove_acknowledgement_without_verified_absence_is_not_cleanup() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = pinned(dir.path());
    fs::write(dir.path().join("retained"), []).unwrap();
    fs::write(dir.path().join("fail-start"), []).unwrap();
    let err = create(&shared).await.unwrap_err();
    assert!(dir.path().join("removed").is_file());
    assert_eq!(err.to_string(), "CONTAINER_CLEANUP_UNCONFIRMED");
}
