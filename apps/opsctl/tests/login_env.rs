use std::process::Command;

#[test]
fn login_accepts_environment_without_printing_values() {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_opsctl"));
    cmd.env("OPSWEAVE_LOGIN_EMAIL", "review@example.invalid")
        .env("OPSWEAVE_LOGIN_PASSWORD", "sentinel-for-cli-test")
        .arg("login");

    let help = cmd.arg("--help").output().unwrap();
    assert!(help.status.success());
    let text = String::from_utf8(help.stdout).unwrap();
    assert!(text.contains("OPSWEAVE_LOGIN_PASSWORD"));
    assert!(text.contains("OPSWEAVE_LOGIN_EMAIL"));
    assert!(!text.contains("sentinel-for-cli-test"));
    assert!(!text.contains("review@example.invalid"));
}
