//! Exercise admission and the Docker CLI boundary without using a daemon.
use super::super::{run_once, supervise, InstanceRuntime, RunOutcome, RuntimeState, Shared};
use super::{test_shared, workload_for};
use crate::config::ImagePolicy;
use crate::docker::{serial_docker_test, DockerAdapter};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::watch;
use uuid::Uuid;

const IMAGE: &str =
    "registry.invalid/demo@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ENGINE: &str = r#"["name=rootless","name=seccomp,profile=builtin"]|2|systemd"#;

mod network;

fn setup(path: &Path) -> Arc<Shared> {
    let file = path.join("fake-cli");
    fs::write(
        &file,
        r#"#!/bin/sh
cd "$(dirname "$0")" || exit 91
echo "$*" >> calls
test "$DOCKER_HOST" = unix:///cache-test.sock || exit 92
test -z "$DOCKER_CONTEXT" || exit 93
case "$1" in
  version) echo "test" ;;
  info) cat engine ;;
  network)
    test "$2" = inspect && test "$3" = "$(cat network-id)" || exit 96
    test ! -f stalled-network || exec sleep 30
    cat bridge ;;
  image) if test -f unresponsive; then exec sleep 30; fi
    test "$2" = inspect && test "$3" = "$(cat expected)" && cat cached ;;
  inspect)
    if test -f removed && ! test -f retained; then echo 'No such object' >&2; exit 1; fi
    id=old-id
    if test -f container-id; then id=$(cat container-id); fi
    case "$4" in
      *Config.Image*cache-generation*)
        test "$2" = "$id" || exit 97
        cat probe-identity
        exit $? ;;
      *HostConfig.NetworkMode*)
        test "$2" = "$id" || exit 97
        if test -f existing || test -f started; then cat running; else cat created; fi
        exit $? ;;
    esac
    if ! test -f existing && ! test -f managed; then echo 'No such object' >&2; exit 1; fi
    case "$4" in
      *Config.Image*)
        if test -f wrong-image; then echo "$id|true|other"; elif test -f stopped; then echo "$id|false|$(cat expected)"; else echo "$id|true|$(cat expected)"; fi ;;
      *NetworkSettings*) echo '{"7000/tcp":[{"HostPort":"32768"}]}' ;;
      *cache-generation*) test "$2" = "$id" && cat generation ;;
      *Config.Labels*)
        case "$4" in
          *'.Id}}|'*) if test -f replacement; then id=$(cat replacement); fi; printf '%s|' "$id" ;;
        esac
        if test -f foreign; then echo other; else echo owner; fi ;;
      *) echo false ;;
    esac ;;
  create)
    case " $* " in *' --pull=never '*) ;; *) exit 94 ;; esac
    if test -f vanished; then echo 'No such image' >&2; exit 125; fi
    if test -f container-id; then touch managed; cat container-id; else echo new-id; fi ;;
  start) test ! -f fail-start && touch started ;;
  stop) test "$4" = "$(cat container-id)" ;;
  rm) test "$3" = "$(cat container-id)" && touch removed ;;
  logs) exit 0 ;;
  *) exit 95 ;;
esac
"#,
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(path.join("expected"), IMAGE).unwrap();
    fs::write(path.join("generation"), "1").unwrap();
    fs::write(path.join("engine"), ENGINE).unwrap();
    fs::write(path.join("cached"), format!(r#"["{IMAGE}"]"#)).unwrap();
    let mut shared = test_shared(file.to_str().unwrap());
    let state = Arc::get_mut(&mut shared).unwrap();
    state.args.kernel_url = "invalid://no-network".into();
    state.args.state_dir = path.to_owned();
    state.docker = DockerAdapter::new(
        file.to_string_lossy().into_owned(),
        "unix:///cache-test.sock".into(),
    )
    .with_installation_id("owner")
    .with_image_policy(ImagePolicy::CacheOnly)
    .unwrap();
    shared
}

#[tokio::test]
async fn cache_only_rejects_non_local_or_unproven_engines() {
    let _lock = serial_docker_test().await;
    for host in ["ssh://other", "tcp://remote:2375", "unix://relative"] {
        assert!(DockerAdapter::new("unused".into(), host.to_string())
            .with_image_policy(ImagePolicy::CacheOnly)
            .is_err());
    }
    let dir = tempfile::tempdir().unwrap();
    let shared = setup(dir.path());
    assert_eq!(shared.docker.version().await.unwrap(), "test");
    for engine in [
        "",
        r#"["name=rootless-similar"]|2|systemd"#,
        r#"["name=rootless"]|1|systemd"#,
        r#"["name=rootless"]|2|none"#,
        r#"[]|2|systemd"#,
    ] {
        fs::write(dir.path().join("engine"), engine).unwrap();
        assert!(shared.docker.version().await.is_err());
        assert!(shared.docker.verify_digest(IMAGE).await.is_err());
    }
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(!calls.contains("image inspect"));
}

#[tokio::test]
async fn cache_only_requires_the_exact_local_reference() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = setup(dir.path());
    let cache = dir.path().join("cached");
    assert!(shared.docker.pull(IMAGE).await.is_err());
    for entry in [
        "null".to_string(),
        "[]".to_string(),
        "bad-json".to_string(),
        format!(
            r#"["{}"]"#,
            IMAGE.replace("registry.invalid", "other.invalid")
        ),
        format!(r#"["{}"]"#, IMAGE.replace("aaa", "bbb")),
    ] {
        fs::write(&cache, entry).unwrap();
        assert!(shared.docker.verify_digest(IMAGE).await.is_err());
    }
    fs::write(&cache, format!(r#"["other","{IMAGE}"]"#)).unwrap();
    shared.docker.verify_digest(IMAGE).await.unwrap();
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(!calls.contains("pull "));
}

#[tokio::test]
async fn cache_only_creates_by_digest_without_implicit_pull_even_if_evicted() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = setup(dir.path());
    let workload = workload_for(IMAGE);
    let node = Uuid::new_v4();
    let env = Default::default();
    let create = |reference| {
        shared
            .docker
            .create_and_start(&workload, reference, 7000, node, &env, None, &[])
    };
    assert!(create("registry.invalid/demo:latest").await.is_err());
    assert_eq!(create(IMAGE).await.unwrap(), "new-id");
    fs::write(dir.path().join("vanished"), []).unwrap();
    assert!(create(IMAGE).await.is_err());
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.starts_with("create "))
            .count(),
        2
    );
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.starts_with("start "))
            .count(),
        1
    );
    assert!(!calls.lines().any(|line| line.starts_with("pull ")));
    assert!(calls
        .lines()
        .filter(|line| line.starts_with("create "))
        .all(|line| line.contains(" --pull=never ")
            && line.contains(" --label opsweave.cache-generation=1 ")
            && line.ends_with(IMAGE)));
}

#[tokio::test]
async fn cache_only_refusal_preserves_existing_instance_then_allows_readmission() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = setup(dir.path());
    let runtime = InstanceRuntime::new(workload_for(IMAGE));
    let (_sender, mut cancel) = watch::channel(false);
    fs::write(dir.path().join("existing"), []).unwrap();
    let cache = dir.path().join("cached");
    fs::rename(&cache, dir.path().join("saved")).unwrap();
    supervise(shared.clone(), runtime.clone(), &mut cancel).await;
    let status = runtime.status_copy();
    assert_eq!(status.state, RuntimeState::Failed);
    assert_eq!(status.restart_count, 4);
    assert_eq!(status.error.as_deref(), Some("CACHE_IMAGE_UNAVAILABLE"));
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(calls
        .lines()
        .all(|s| s.starts_with("info ") || s.starts_with("image inspect ")));
    fs::rename(dir.path().join("saved"), &cache).unwrap();
    // The fake daemon deliberately exits after adoption, before any probe.
    assert!(matches!(
        run_once(&shared, &runtime, &mut cancel, &mut None).await,
        Ok(RunOutcome::Exited(_))
    ));
    assert_eq!(
        runtime.status_copy().container_id.as_deref(),
        Some("old-id")
    );
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(!calls
        .lines()
        .any(|s| s.starts_with("create ") || s.starts_with("pull ")));
}

#[tokio::test]
async fn cache_only_times_out_before_ownership_and_respects_quarantine() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = setup(dir.path());
    let runtime = InstanceRuntime::new(workload_for(IMAGE));
    let (_sender, mut cancel) = watch::channel(false);
    fs::write(dir.path().join("unresponsive"), []).unwrap();
    let refusal = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        run_once(&shared, &runtime, &mut cancel, &mut None),
    )
    .await
    .expect("cache inspection did not time out");
    assert_eq!(
        refusal.err().unwrap().to_string(),
        "CACHE_IMAGE_UNAVAILABLE"
    );
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(calls
        .lines()
        .all(|s| s.starts_with("info ") || s.starts_with("image inspect ")));
    shared
        .quarantined
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let refusal = run_once(&shared, &runtime, &mut cancel, &mut None).await;
    assert!(refusal.err().unwrap().to_string().contains("quarantined"));
    assert_eq!(fs::read_to_string(dir.path().join("calls")).unwrap(), calls);
}

#[test]
fn an_exact_image_reference_does_not_authorize_another_runtime_version() {
    let workload = workload_for(IMAGE);
    let mut info = opsweave_contracts::RuntimeInfo {
        plugin_id: workload.plugin_id.clone(),
        version: workload.version.clone(),
        runtime_protocol: "http-json-v1".into(),
        capability_digest: workload.backend.capability_digest.clone(),
        build_digest: "build".into(),
    };
    super::super::verify_runtime_declaration(&info, &workload).unwrap();
    info.version = "9.9.9".into();
    assert!(super::super::verify_runtime_declaration(&info, &workload).is_err());
    info.version = workload.version.clone();
    info.capability_digest.push('x');
    assert!(super::super::verify_runtime_declaration(&info, &workload).is_err());
}

#[tokio::test]
async fn cache_only_does_not_share_token_mounts_or_adopt_a_different_generation() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = setup(dir.path());
    let mut workload = workload_for(IMAGE);
    let old = super::super::workload_token_file(&shared, &workload);
    workload.generation += 1;
    let new = super::super::workload_token_file(&shared, &workload);
    assert_ne!(new.parent(), old.parent());
    assert_eq!(
        new.parent().unwrap().parent(),
        old.parent().unwrap().parent()
    );
    let runtime = InstanceRuntime::new(workload);
    let (_sender, mut cancel) = watch::channel(false);
    fs::write(dir.path().join("existing"), []).unwrap();
    let result = run_once(&shared, &runtime, &mut cancel, &mut None).await;
    assert_eq!(
        result.err().unwrap().to_string(),
        "CACHE_GENERATION_MISMATCH"
    );
    assert!(!new.exists());
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(!calls
        .lines()
        .any(|s| s.starts_with("create ") || s.starts_with("rm ")));
}

#[tokio::test]
async fn cache_only_second_refusal_does_not_publish_tokens_or_remove_the_old_container() {
    let _lock = serial_docker_test().await;
    let dir = tempfile::tempdir().unwrap();
    let shared = setup(dir.path());
    let workload = workload_for(IMAGE);
    shared.docker.verify_digest(IMAGE).await.unwrap();
    fs::write(dir.path().join("cached"), "[]").unwrap();
    let result = shared
        .docker
        .create_and_start_guarded(
            &workload,
            IMAGE,
            7000,
            Uuid::new_v4(),
            &Default::default(),
            &[],
            || Ok(()),
            || panic!("credentials published for a refused image"),
        )
        .await;
    assert_eq!(result.unwrap_err().to_string(), "CACHE_DIGEST_MISMATCH");
    let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
    assert!(calls
        .lines()
        .all(|s| s.starts_with("info ") || s.starts_with("image inspect ")));
}

#[tokio::test]
async fn cache_only_rechecks_cancellation_after_admission_and_before_start() {
    let _lock = serial_docker_test().await;
    for phase in ["image inspect ", "inspect ", "create "] {
        let dir = tempfile::tempdir().unwrap();
        let shared = setup(dir.path());
        let workload = workload_for(IMAGE);
        let calls = dir.path().join("calls");
        let (sender, cancel) = watch::channel(false);
        let result = shared
            .docker
            .create_and_start_guarded(
                &workload,
                IMAGE,
                7000,
                Uuid::new_v4(),
                &Default::default(),
                &[],
                || {
                    if fs::read_to_string(&calls)
                        .unwrap_or_default()
                        .lines()
                        .any(|s| s.starts_with(phase))
                    {
                        sender.send(true).unwrap();
                    }
                    super::super::ensure_instance_active(&shared, &cancel)
                },
                || {
                    assert_eq!(phase, "create ", "token published after cancellation");
                    Ok(None)
                },
            )
            .await;
        assert_eq!(result.unwrap_err().to_string(), "WORKLOAD_CANCELLED");
        let commands = fs::read_to_string(calls).unwrap();
        assert!(commands.lines().last().unwrap().starts_with(phase));
    }
}
