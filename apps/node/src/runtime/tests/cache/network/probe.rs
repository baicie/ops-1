//! The synthetic CLI cannot assert Linux enforcement. Exercise acceptance
//! parsing separately and fail closed here before reading any real process.
use super::*;
use crate::runtime::{
    checked_probe_endpoint, collect_observations, finish_attempt, reconcile, RuntimeState,
    TaskEntry,
};
use opsweave_contracts::DesiredWorkload;
use std::net::Ipv4Addr;

const PROFILE: &str = "opsweave-p3-0123456789abcdef01234567";
const IP: Ipv4Addr = Ipv4Addr::new(172, 28, 0, 3);

fn direct(path: &Path) -> (Arc<Shared>, DesiredWorkload) {
    let mut shared = pinned(path);
    let state = Arc::get_mut(&mut shared).unwrap();
    state.docker = state
        .docker
        .clone()
        .with_private_probe(Some(IP), Some(PROFILE.into()), 1)
        .unwrap();
    let mut workload = workload_for(IMAGE);
    workload.plugin_id = "opsweave.http-probe".into();
    workload.backend.container_port = 8080;
    let node_id = state.identity.get_mut().node_id;
    state.desired.get_mut().desired = vec![workload.clone()];
    let identity = format!(
        "{CONTAINER}|{IMAGE}|owner|true|{node_id}|{}|{}|{}|{}|{}",
        workload.instance_id,
        workload.deployment_id,
        workload.plugin_id,
        workload.version,
        workload.generation
    );
    fs::write(path.join("probe-identity"), identity).unwrap();
    fs::write(path.join("created"),format!(
        r#"{CONTAINER}|{NETWORK}|false|false|false|1|pilot||{IP}|invalid IP|{PROFILE}|["apparmor={PROFILE}","no-new-privileges"]|{{}}|{{}}|0"#
    )).unwrap();
    // Started, but the PID is unavailable. No real /proc read is possible.
    fs::write(path.join("running"),format!(
        r#"{CONTAINER}|{NETWORK}|true|false|false|1|pilot|{NETWORK}|{IP}|{IP}||["apparmor={PROFILE}","no-new-privileges"]|{{}}|{{"8080/tcp":null}}|0"#
    )).unwrap();
    (shared, workload)
}

#[test]
fn private_probe_requires_both_flags_cache_pin_and_one_instance() {
    let args = Args::try_parse_from([
        "node",
        "--image-policy",
        "cache-only",
        "--cache-network-id",
        NETWORK,
        "--max-instances",
        "1",
        "--cache-probe-ip",
        "172.28.0.3",
        "--cache-apparmor-profile",
        PROFILE,
    ])
    .unwrap();
    let cache = DockerAdapter::new("unused".into(), "unix:///test.sock".into())
        .with_image_policy(args.image_policy)
        .unwrap();
    assert!(cache
        .clone()
        .with_private_probe(Some(IP), Some(PROFILE.into()), 1)
        .is_err());
    let pinned = cache.with_cache_network_id(args.cache_network_id).unwrap();
    assert!(pinned.private_probe_ip().is_none());
    for (ip, profile, count) in [
        (Some(IP), None, 1),
        (None, Some(PROFILE), 1),
        (Some(IP), Some(PROFILE), 2),
        (Some(Ipv4Addr::LOCALHOST), Some(PROFILE), 1),
        (Some(Ipv4Addr::new(100, 64, 1, 2)), Some(PROFILE), 1),
        (Some(IP), Some("unconfined"), 1),
        (Some(IP), Some("opsweave-p3-0123456789ABCDEF01234567"), 1),
        (Some(IP), Some("opsweave-p3-abc123"), 1),
    ] {
        assert!(pinned
            .clone()
            .with_private_probe(ip, profile.map(str::to_string), count)
            .is_err());
    }
    let adapter = pinned
        .with_private_probe(
            args.cache_probe_ip,
            args.cache_apparmor_profile,
            args.max_instances,
        )
        .unwrap();
    assert_eq!(adapter.private_probe_ip(), Some(IP));
    assert!(adapter.clone().with_cache_network_id(None).is_err());
    assert!(adapter.with_image_policy(ImagePolicy::Pull).is_err());
}

#[tokio::test]
async fn private_probe_never_publishes_and_removes_only_its_own_unverified_creation() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let (shared, workload) = direct(dir.path());
    let node_id = shared.identity.read().await.node_id;
    let docker = &shared.docker;
    let mut wrong = workload.clone();
    wrong.plugin_id = "other".into();
    assert!(docker.check_probe_workload(&wrong, 8080).is_err());
    assert!(docker.check_probe_workload(&workload, 9090).is_err());
    wrong = workload.clone();
    wrong.backend.container_port = 9090;
    assert!(docker.check_probe_workload(&wrong, 8080).is_err());
    for bad in [
        bridge().replace("172.28.0.0/24", "172.28.1.0/24"),
        bridge().replace("172.28.0.0/24", "172.28.0.0/30"),
        bridge().replace(r#""Subnet":"#, r#""Gateway":"172.28.0.3","Subnet":"#),
    ] {
        fs::write(dir.path().join("bridge"), bad).unwrap();
        assert!(docker.version().await.is_err());
    }
    fs::write(dir.path().join("bridge"), bridge()).unwrap();
    let err = docker
        .create_and_start(
            &workload,
            IMAGE,
            8080,
            node_id,
            &Default::default(),
            None,
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "CACHE_NETWORK_MISMATCH");
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    let create = calls.lines().find(|s| s.starts_with("create ")).unwrap();
    assert!(create.contains(&format!("--network={NETWORK}")));
    assert!(create.contains(&format!("--ip {IP} --security-opt apparmor={PROFILE}")));
    assert!(create.contains("--pull=never"));
    assert!(!create.contains("--publish"));
    assert!(calls.contains(&format!("start {CONTAINER}")));
    assert!(dir.path().join("removed").exists());
}

#[tokio::test]
async fn private_proxy_rejects_prior_generation_unready_and_unverified_runtime() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let (shared, workload) = direct(dir.path());
    let id = workload.instance_id;
    let runtime = InstanceRuntime::new(workload.clone());
    runtime.status.lock().unwrap().container_id = Some(CONTAINER.into());
    shared.runtimes.write().await.insert(id, runtime.clone());
    let verify = || checked_probe_endpoint(&shared, id, &workload.plugin_id, &workload.version);
    assert!(verify().await.is_err());
    runtime.set_state(RuntimeState::Ready, None);
    shared.desired.write().await.desired[0].generation += 1;
    assert!(verify().await.is_err());
    shared.desired.write().await.desired = vec![workload.clone(), workload.clone()];
    assert!(verify().await.is_err());
    shared.desired.write().await.desired = vec![workload.clone()];
    assert!(
        checked_probe_endpoint(&shared, id, &workload.plugin_id, "other")
            .await
            .is_err()
    );
    assert!(!dir.path().join("calls").exists());
    assert_eq!(runtime.status_copy().state, RuntimeState::Ready);
    let mut rejection = runtime.probe_rejected.subscribe();
    let file = dir.path().join("probe-identity");
    let good = fs::read_to_string(&file).unwrap();
    fs::write(dir.path().join("existing"), []).unwrap();
    fs::write(&file, format!("{good}9")).unwrap();
    assert_eq!(
        verify().await.unwrap_err().to_string(),
        "CACHE_PROBE_IDENTITY_MISMATCH"
    );
    assert!(rejection.has_changed().unwrap());
    assert!(*rejection.borrow_and_update());
    runtime.set_state(RuntimeState::Ready, None);
    assert_eq!(runtime.status_copy().state, RuntimeState::Unhealthy);
    assert_eq!(
        runtime.status_copy().error.as_deref(),
        Some("CACHE_PROBE_BINDING_UNAVAILABLE")
    );
    assert_eq!(
        runtime.status_copy().container_id.as_deref(),
        Some(CONTAINER)
    );
    let calls = fs::read(dir.path().join("calls")).unwrap();
    assert_eq!(verify().await.unwrap_err().to_string(), "CACHE_PROBE_STALE");
    assert_eq!(calls, fs::read(dir.path().join("calls")).unwrap());
    fs::write(&file, good).unwrap();
    let replacement = ready(&workload);
    shared
        .runtimes
        .write()
        .await
        .insert(id, replacement.clone());
    assert_eq!(
        verify().await.unwrap_err().to_string(),
        "CACHE_NETWORK_MISMATCH"
    );
    assert_eq!(replacement.status_copy().state, RuntimeState::Unhealthy);
    assert!(!dir.path().join("removed").exists());
    let mut owned = Some(CONTAINER.to_owned());
    assert!(finish_attempt(&shared, &replacement, &mut owned, false).await);
    assert!(owned.is_none());
    assert!(dir.path().join("removed").exists());
    assert_eq!(replacement.status_copy().state, RuntimeState::Unhealthy);
    assert!(replacement.status_copy().container_id.is_none());
}

fn ready(workload: &DesiredWorkload) -> InstanceRuntime {
    let runtime = InstanceRuntime::new(workload.clone());
    runtime.status.lock().unwrap().container_id = Some(CONTAINER.into());
    runtime.set_state(RuntimeState::Ready, None);
    runtime
}

#[tokio::test]
async fn private_proxy_timeout_withdraws_only_the_same_runtime_and_container() {
    let _lock = serial_docker_test().await;
    for change in ["unchanged", "runtime", "container"] {
        let dir = tempfile::tempdir().unwrap();
        let (shared, workload) = direct(dir.path());
        let id = workload.instance_id;
        let runtime = ready(&workload);
        shared.runtimes.write().await.insert(id, runtime.clone());
        fs::write(dir.path().join("stalled-network"), []).unwrap();
        let request = checked_probe_endpoint(&shared, id, &workload.plugin_id, &workload.version);
        let swap = async {
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while !fs::read_to_string(dir.path().join("calls"))
                    .unwrap_or_default()
                    .contains("network inspect")
                {
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            match change {
                "runtime" => {
                    shared.runtimes.write().await.insert(id, ready(&workload));
                }
                "container" => runtime.status.lock().unwrap().container_id = Some(NETWORK.into()),
                _ => {}
            }
        };
        let (result, ()) = tokio::join!(request, swap);
        assert_eq!(
            result.unwrap_err().to_string(),
            "CACHE_PROBE_BINDING_TIMEOUT"
        );
        let current = shared.runtimes.read().await[&id].clone();
        let rejected = change == "unchanged";
        assert_eq!(*current.probe_rejected.borrow(), rejected);
        assert_eq!(
            current.status_copy().state,
            if rejected {
                RuntimeState::Unhealthy
            } else {
                RuntimeState::Ready
            }
        );
        assert!(!dir.path().join("removed").exists());
    }
}

#[tokio::test]
async fn direct_reconcile_keeps_the_id_until_confirmed_removal_and_never_overwrites_failure() {
    let _lock = serial_docker_test().await;
    for reason in ["ambiguous", "revoked", "stop", "new-generation"] {
        let dir = tempfile::tempdir().unwrap();
        let (shared, workload) = direct(dir.path());
        let id = workload.instance_id;
        let runtime = ready(&workload);
        shared.runtimes.write().await.insert(id, runtime.clone());
        let (cancel, rx) = watch::channel(false);
        shared.tasks.lock().await.insert(
            id,
            TaskEntry {
                cancel,
                generation: workload.generation,
            },
        );
        fs::write(dir.path().join("existing"), []).unwrap();
        match reason {
            "ambiguous" => {
                shared.desired.write().await.desired.push(workload.clone());
                fs::write(dir.path().join("retained"), []).unwrap();
            }
            "revoked" => shared.desired.write().await.desired.clear(),
            "stop" => {
                shared.desired.write().await.desired[0].action =
                    opsweave_contracts::DesiredAction::Stop
            }
            _ => {
                shared.desired.write().await.desired[0].generation += 1;
                fs::write(dir.path().join("foreign"), []).unwrap();
            }
        }
        reconcile(shared.clone()).await;
        assert!(*rx.borrow());
        let observed = collect_observations(&shared).await;
        assert_eq!(observed.len(), 1);
        assert_eq!(
            observed[0].state,
            opsweave_contracts::InstanceState::Unhealthy
        );
        assert_eq!(observed[0].container_id.as_deref(), Some(CONTAINER));
        assert!(observed[0].host_port.is_none());
        let mut owned = Some(CONTAINER.to_owned());
        let removed = matches!(reason, "revoked" | "stop");
        assert_eq!(
            finish_attempt(&shared, &runtime, &mut owned, true).await,
            removed
        );
        drop(rx);
        reconcile(shared.clone()).await;
        let observed = collect_observations(&shared).await;
        assert_eq!(observed.len(), 1);
        assert_eq!(observed[0].generation, workload.generation);
        if removed {
            assert_eq!(
                observed[0].state,
                opsweave_contracts::InstanceState::Stopped
            );
            assert!(observed[0].container_id.is_none());
            assert!(owned.is_none());
            assert!(shared.tasks.lock().await.is_empty());
        } else {
            assert_eq!(
                observed[0].state,
                opsweave_contracts::InstanceState::Unhealthy
            );
            assert_eq!(
                observed[0].error.as_deref(),
                Some("CONTAINER_CLEANUP_UNCONFIRMED")
            );
            assert_eq!(observed[0].container_id.as_deref(), Some(CONTAINER));
            assert_eq!(owned.as_deref(), Some(CONTAINER));
            assert_eq!(shared.tasks.lock().await.len(), 1);
        }
        if reason == "new-generation" {
            assert!(!dir.path().join("removed").exists());
        }
    }
}

#[tokio::test]
async fn direct_startup_preserves_the_cleanup_handle_if_the_daemon_retains_the_container() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let (shared, workload) = direct(dir.path());
    fs::write(dir.path().join("retained"), []).unwrap();
    fs::write(dir.path().join("fail-start"), []).unwrap();
    let node_id = shared.identity.read().await.node_id;
    let error = shared
        .docker
        .create_and_start(
            &workload,
            IMAGE,
            8080,
            node_id,
            &Default::default(),
            None,
            &[],
        )
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), "CONTAINER_CLEANUP_UNCONFIRMED");
    let handle = error
        .downcast_ref::<crate::docker::UnconfirmedProbeCleanup>()
        .unwrap();
    assert_eq!(handle.0, CONTAINER);
}

#[test]
fn service_requires_exact_profile_image_route_and_single_instance() {
    let opts = [
        "node",
        "--image-policy",
        "cache-only",
        "--cache-network-id",
        NETWORK,
        "--max-instances",
        "1",
        "--cache-service-id",
        "dev.opsweave.hello",
        "--cache-service-ip",
        "172.28.0.3",
        "--cache-service-image",
        IMAGE,
        "--cache-apparmor-profile",
        "opsweave-p6-0123456789abcdef01234567",
    ];
    let args = Args::try_parse_from(opts).unwrap();
    assert!(Args::try_parse_from(&opts[..13]).is_err());
    assert!(
        Args::try_parse_from(opts.into_iter().chain(["--cache-probe-ip", "172.28.0.3"])).is_err()
    );
    let pinned = DockerAdapter::new("unused".into(), "unix:///test.sock".into())
        .with_image_policy(args.image_policy)
        .unwrap()
        .with_cache_network_id(args.cache_network_id.clone())
        .unwrap();
    for (index, bad) in [
        (6, "2"),
        (8, "other"),
        (10, "127.0.0.1"),
        (12, "localhost/hello:latest"),
        (14, PROFILE),
    ] {
        let mut invalid = opts;
        invalid[index] = bad;
        assert!(pinned
            .clone()
            .with_private_binding(&Args::try_parse_from(invalid).unwrap())
            .is_err());
    }
    let adapter = pinned.with_private_binding(&args).unwrap();
    assert_eq!(
        adapter.private_service(),
        Some(("dev.opsweave.hello", "/api/hello"))
    );
    assert!(adapter.private_probe_ip().is_none());
    let mut item = workload_for(IMAGE);
    item.plugin_id = "dev.opsweave.hello".into();
    item.backend.container_port = 8080;
    item.backend.api_prefix = "/api/hello".into();
    item.backend.startup_path = Some("/_opsweave/health/startup".into());
    item.backend.liveness_path = "/_opsweave/health/live".into();
    item.backend.readiness_path = "/_opsweave/health/ready".into();
    assert!(adapter.check_probe_workload(&item, 8080).is_ok());
    assert!(adapter.check_probe_workload(&item, 8081).is_err());
    for bad in 0..4 {
        let mut wrong = item.clone();
        match bad {
            0 => wrong.plugin_id = "opsweave.http-probe".into(),
            1 => wrong.backend.api_prefix = "/api/hello-admin".into(),
            2 => wrong.backend.image_ref = "localhost/unapproved:latest".into(),
            _ => wrong.backend.startup_path = None,
        }
        assert!(adapter.check_probe_workload(&wrong, 8080).is_err());
    }
}
