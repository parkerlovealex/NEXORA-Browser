//! Commit 5.4 evidence tests for the atomic write sequence: success,
//! validation failure, injected replacement failure, injected on-disk
//! corruption with rollback, and temp-file hygiene. These run on every
//! platform; the Windows CI job additionally exercises the real
//! MoveFileExW replacement primitive against an existing destination.

use profile_write::{atomic_write, atomic_write_with, temp_path_for};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "profile-write-test-{}-{}",
        std::process::id(),
        name
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn json_ok(bytes: &[u8]) -> bool {
    bytes.starts_with(b"{") && bytes.ends_with(b"}")
}

#[test]
fn successful_replacement_swaps_contents_and_leaves_no_temp() {
    let dir = scratch("success");
    let file = dir.join("p.json");
    fs::write(&file, br#"{"v":1}"#).unwrap();
    atomic_write(&file, br#"{"v":2}"#, &json_ok).unwrap();
    assert_eq!(fs::read(&file).unwrap(), br#"{"v":2}"#);
    assert!(!temp_path_for(&file).exists(), "temp file must not remain");
}

#[test]
fn validation_failure_preserves_the_original() {
    let dir = scratch("invalid");
    let file = dir.join("p.json");
    fs::write(&file, br#"{"v":1}"#).unwrap();
    let err = atomic_write(&file, br#"{"v":2}"#, &|_| false).unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    assert_eq!(fs::read(&file).unwrap(), br#"{"v":1}"#);
    assert!(!temp_path_for(&file).exists());
}

#[test]
fn injected_replacement_failure_preserves_the_original() {
    let dir = scratch("replace-fails");
    let file = dir.join("p.json");
    fs::write(&file, br#"{"v":1}"#).unwrap();
    let failing = |_: &Path, _: &Path| -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::Other, "injected replacement failure"))
    };
    let err = atomic_write_with(&file, br#"{"v":2}"#, &json_ok, &failing).unwrap_err();
    assert!(err.to_string().contains("injected"));
    assert_eq!(fs::read(&file).unwrap(), br#"{"v":1}"#);
    assert!(!temp_path_for(&file).exists());
}

#[test]
fn injected_corruption_is_detected_and_rolled_back() {
    let dir = scratch("corrupt");
    let file = dir.join("p.json");
    fs::write(&file, br#"{"v":1}"#).unwrap();
    // The first replacement writes garbage but reports success; the
    // rollback replacement (second call) performs the real rename.
    let calls = AtomicUsize::new(0);
    let corrupting = move |tmp: &Path, dest: &Path| -> io::Result<()> {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            fs::write(dest, b"garbage-not-json")?;
            let _ = fs::remove_file(tmp);
            Ok(())
        } else {
            profile_write::platform_replace(tmp, dest)
        }
    };
    let err = atomic_write_with(&file, br#"{"v":2}"#, &json_ok, &corrupting).unwrap_err();
    assert!(
        err.to_string().contains("original was restored"),
        "unexpected error: {err}"
    );
    assert_eq!(
        fs::read(&file).unwrap(),
        br#"{"v":1}"#,
        "rollback must restore the original bytes exactly"
    );
    assert!(!temp_path_for(&file).exists());
}

#[test]
fn missing_original_is_an_error_and_creates_nothing() {
    let dir = scratch("missing");
    let file = dir.join("nope.json");
    assert!(atomic_write(&file, br#"{"v":2}"#, &json_ok).is_err());
    assert!(!file.exists());
    assert!(!temp_path_for(&file).exists());
}

#[test]
fn temporary_write_failure_preserves_the_original() {
    let dir = scratch("tmp-blocked");
    let file = dir.join("p.json");
    fs::write(&file, br#"{"v":1}"#).unwrap();
    // A directory where the temp file must go: creation fails.
    fs::create_dir_all(temp_path_for(&file)).unwrap();
    assert!(atomic_write(&file, br#"{"v":2}"#, &json_ok).is_err());
    assert_eq!(fs::read(&file).unwrap(), br#"{"v":1}"#);
}

#[test]
fn rollback_failure_is_reported_distinctly() {
    let dir = scratch("rollback-fails");
    let file = dir.join("p.json");
    fs::write(&file, br#"{"v":1}"#).unwrap();
    // Every replacement writes garbage but reports success: the first
    // fails verification, and the rollback lands garbage too — which
    // must NOT be reported as a successful restoration.
    let corrupting = |tmp: &Path, dest: &Path| -> io::Result<()> {
        fs::write(dest, b"garbage-not-json")?;
        let _ = fs::remove_file(tmp);
        Ok(())
    };
    let err = atomic_write_with(&file, br#"{"v":2}"#, &json_ok, &corrupting).unwrap_err();
    assert!(
        err.to_string().contains("rollback failed"),
        "rollback failure must be reported distinctly, got: {err}"
    );
    assert!(
        !err.to_string().contains("original was restored"),
        "a failed rollback must not claim restoration, got: {err}"
    );
}
