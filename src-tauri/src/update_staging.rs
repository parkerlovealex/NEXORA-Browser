//! `update_staging`: durable staging for one pending launcher update
//! (Stage 6B). The Tauri updater plugin downloads and verifies packages
//! in memory only; this module is what lets a verified package survive
//! a restart without ever weakening that verification:
//!
//!   * Callers never supply paths, keys or endpoints. Every path is
//!     built here from the app's config root plus fixed file names, so
//!     traversal is impossible by construction. All operations stay
//!     inside `<config root>/update-staging/` (the confinement pattern
//!     `catalog_store` established).
//!   * Only bytes the plugin has already verified are staged, written
//!     via a `.part` file + sync + atomic rename, so an interrupted
//!     write can never produce a "ready" package. The state file is
//!     written last, by the same discipline: state is the authority —
//!     a package without a matching state record is an orphan and is
//!     swept, never installed.
//!   * The state record carries the package's size and SHA-256 and the
//!     release metadata (`raw_json`) it came from. Before staged bytes
//!     may be installed they are re-checked against the record AND
//!     re-verified through the plugin (`restore_update` + `verify`,
//!     in `launcher_update`); this module owns the record and the
//!     integrity half of that revalidation.
//!   * Exactly one pending package is retained. A newer verified
//!     download replaces the older one only after its own staging
//!     completes, so a failed or interrupted newer download never
//!     destroys the previous verified package.

use std::cmp::Ordering;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The largest package the pipeline will download or stage. Real
/// launcher installers are far below this; the bound exists so a
/// hostile or broken endpoint cannot exhaust memory or disk (the
/// plugin buffers downloads in memory, so the size bound IS the
/// memory bound). Enforced during download in `launcher_update`
/// (content-length pre-check + cumulative chunk counter with the
/// transfer aborted on breach) and again before any staging write.
pub const MAX_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;

/// Free disk space that must remain after a package is staged.
pub const FREE_SPACE_MARGIN: u64 = 64 * 1024 * 1024;

const PACKAGE_FILE: &str = "package.bin";
const PACKAGE_PART: &str = "package.bin.part";
const STATE_FILE: &str = "state.json";
const STATE_PART: &str = "state.json.part";

/// One staged, plugin-verified package and the metadata needed to
/// revalidate it after a restart.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct StagedPackage {
    pub version: String,
    pub size: u64,
    pub sha256: String,
    /// The endpoint response the producing `Update` came from, kept so
    /// a later process can rebuild that update with
    /// `Updater::restore_update` (which re-binds runtime trust config
    /// and forces signed-version authentication).
    pub raw_json: serde_json::Value,
    pub downloaded_at: u64,
}

/// The last classified pipeline failure, for honest reporting. Kinds
/// are the classified vocabulary of `launcher_update` ("network",
/// "signature", "missing-signed-version", "signed-version-mismatch",
/// "integrity", "storage", "too-large", "internal").
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct FailureRecord {
    pub kind: String,
    pub version: Option<String>,
    pub at: u64,
}

/// The staging area's whole durable state. Written atomically; a
/// missing or unreadable file means "nothing staged" (and any package
/// file beside it is an orphan to sweep).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct StagingState {
    pub staged: Option<StagedPackage>,
    /// The version the person pressed Later for. Per-version: it never
    /// defers a different (newer) offer.
    pub deferred_version: Option<String>,
    pub deferred_at: Option<u64>,
    pub last_failure: Option<FailureRecord>,
}

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Compare two release versions (`X.Y.Z`, optional `-prerelease` /
/// `+build`, optional leading `v`). Numeric dotted components decide;
/// a prerelease sorts before its release. Unparseable components fall
/// back to a literal comparison of that component, so the result is
/// always total and deterministic.
pub fn cmp_version(a: &str, b: &str) -> Ordering {
    let (core_a, pre_a) = split_version(a);
    let (core_b, pre_b) = split_version(b);
    let pa: Vec<&str> = core_a.split('.').collect();
    let pb: Vec<&str> = core_b.split('.').collect();
    for i in 0..pa.len().max(pb.len()) {
        let ca = pa.get(i).copied().unwrap_or("0");
        let cb = pb.get(i).copied().unwrap_or("0");
        let ord = match (ca.parse::<u64>(), cb.parse::<u64>()) {
            (Ok(na), Ok(nb)) => na.cmp(&nb),
            _ => ca.cmp(cb),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    match (pre_a, pre_b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(x), Some(y)) => x.cmp(y),
    }
}

fn split_version(v: &str) -> (&str, Option<&str>) {
    let v = v.trim().trim_start_matches('v');
    let core = v.split('+').next().unwrap_or(v);
    match core.split_once('-') {
        Some((c, pre)) => (c, Some(pre)),
        None => (core, None),
    }
}

fn staging_root() -> Result<PathBuf, String> {
    Ok(crate::store::config_root().map_err(|e| e.to_string())?.join("update-staging"))
}

/// Reject when `path` exists as a symbolic link; missing is fine
/// (same discipline as `catalog_store`).
fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(md) if md.file_type().is_symlink() => {
            Err(format!("update staging: {} is a symbolic link", path.display()))
        }
        _ => Ok(()),
    }
}

fn ensure_root(root: &Path) -> Result<(), String> {
    reject_symlink(root)?;
    fs::create_dir_all(root)
        .map_err(|e| format!("update staging: cannot create {}: {e}", root.display()))?;
    reject_symlink(root)?;
    if !root.is_dir() {
        return Err(format!("update staging: {} is not a directory", root.display()));
    }
    Ok(())
}

fn sync_dir(path: &Path) {
    #[cfg(unix)]
    {
        if let Ok(f) = fs::File::open(path) {
            let _ = f.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn write_file_sync(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut f = fs::File::create(path)
        .map_err(|e| format!("update staging: cannot create {}: {e}", path.display()))?;
    f.write_all(bytes)
        .map_err(|e| format!("update staging: cannot write {}: {e}", path.display()))?;
    f.sync_all().map_err(|e| format!("update staging: cannot sync {}: {e}", path.display()))?;
    Ok(())
}

/// Write via temp file + sync + rename, so a crash leaves either the
/// old file or the new one, never a torn one.
fn write_atomic(root: &Path, part: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    let part_path = root.join(part);
    let final_path = root.join(name);
    reject_symlink(&part_path)?;
    reject_symlink(&final_path)?;
    write_file_sync(&part_path, bytes)?;
    fs::rename(&part_path, &final_path)
        .map_err(|e| format!("update staging: cannot promote {}: {e}", final_path.display()))?;
    sync_dir(root);
    Ok(())
}

/// The staging area, opened (and its skeleton created) for one
/// operation. Every public operation goes through here.
pub struct Staging {
    root: PathBuf,
    pub state: StagingState,
}

impl Staging {
    pub fn open() -> Result<Staging, String> {
        let root = staging_root()?;
        Self::open_at(root)
    }

    /// Open the staging area at an explicit root (tests).
    pub fn open_at(root: PathBuf) -> Result<Staging, String> {
        ensure_root(&root)?;
        // An interrupted earlier write can only leave `.part` files;
        // they are never promoted implicitly, so they are swept.
        for part in [PACKAGE_PART, STATE_PART] {
            let p = root.join(part);
            if p.exists() {
                let _ = fs::remove_file(&p);
            }
        }
        let state = match fs::read(root.join(STATE_FILE)) {
            Ok(bytes) => serde_json::from_slice::<StagingState>(&bytes).unwrap_or_default(),
            Err(_) => StagingState::default(),
        };
        let staging = Staging { root, state };
        // A package file with no state record is an orphan (the state
        // write is what makes a package real); remove it.
        if staging.state.staged.is_none() {
            staging.remove_package_file();
        }
        Ok(staging)
    }

    fn package_path(&self) -> PathBuf {
        self.root.join(PACKAGE_FILE)
    }

    fn remove_package_file(&self) {
        let p = self.package_path();
        if p.exists() {
            let _ = fs::remove_file(&p);
        }
    }

    /// Persist the current state atomically.
    pub fn save(&self) -> Result<(), String> {
        let bytes = serde_json::to_vec(&self.state)
            .map_err(|e| format!("update staging: cannot encode state: {e}"))?;
        write_atomic(&self.root, STATE_PART, STATE_FILE, &bytes)
    }

    /// Stage a plugin-verified package. The previous staged package is
    /// replaced only after the new bytes are fully written and
    /// promoted, and the state record is written last — so a failure
    /// anywhere here leaves the previous verified package (or nothing)
    /// intact, never a partial new one claiming to be ready.
    pub fn stage(&mut self, version: &str, raw_json: serde_json::Value, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() || bytes.len() as u64 > MAX_PACKAGE_BYTES {
            return Err("update staging: package size outside the accepted bound".into());
        }
        let free = fs2::free_space(&self.root)
            .map_err(|e| format!("update staging: cannot read free disk space: {e}"))?;
        if free < bytes.len() as u64 + FREE_SPACE_MARGIN {
            return Err("update staging: not enough free disk space for the update".into());
        }
        write_atomic(&self.root, PACKAGE_PART, PACKAGE_FILE, bytes)?;
        self.state.staged = Some(StagedPackage {
            version: version.to_string(),
            size: bytes.len() as u64,
            sha256: sha256_hex(bytes),
            raw_json,
            downloaded_at: now_secs(),
        });
        // A successfully staged package supersedes the last failure.
        self.state.last_failure = None;
        self.save()
    }

    /// Read the staged package and check it against its record
    /// (integrity half of revalidation). `Ok(bytes)` only when the
    /// file exists, has exactly the recorded size, and hashes to the
    /// recorded SHA-256.
    pub fn read_verified(&self) -> Result<Vec<u8>, String> {
        let staged = self.state.staged.as_ref().ok_or("update staging: nothing is staged")?;
        let path = self.package_path();
        reject_symlink(&path)?;
        let bytes = fs::read(&path)
            .map_err(|e| format!("update staging: cannot read the staged package: {e}"))?;
        if bytes.len() as u64 != staged.size {
            return Err("update staging: the staged package has the wrong size".into());
        }
        if sha256_hex(&bytes) != staged.sha256 {
            return Err("update staging: the staged package fails its integrity check".into());
        }
        Ok(bytes)
    }

    /// Drop the staged package and its record (superseded, withdrawn,
    /// installed, or failed revalidation). Deferral and failure
    /// records are the caller's to manage; the state is saved.
    pub fn discard(&mut self) -> Result<(), String> {
        self.state.staged = None;
        self.remove_package_file();
        self.save()
    }

    /// Record a classified failure (saved immediately, so it survives
    /// the process).
    pub fn record_failure(&mut self, kind: &str, version: Option<&str>) -> Result<(), String> {
        self.state.last_failure = Some(FailureRecord {
            kind: kind.to_string(),
            version: version.map(str::to_string),
            at: now_secs(),
        });
        self.save()
    }

    /// Record Later for a version. Per-version by construction.
    pub fn defer(&mut self, version: &str) -> Result<(), String> {
        self.state.deferred_version = Some(version.to_string());
        self.state.deferred_at = Some(now_secs());
        self.save()
    }

    pub fn is_deferred(&self, version: &str) -> bool {
        self.state.deferred_version.as_deref() == Some(version)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering as AtomicOrdering};

    static NEXT: AtomicU32 = AtomicU32::new(0);

    fn temp_root(tag: &str) -> PathBuf {
        let n = NEXT.fetch_add(1, AtomicOrdering::SeqCst);
        std::env::temp_dir().join(format!("nexora-update-staging-{tag}-{}-{n}", std::process::id()))
    }

    fn raw_json(version: &str) -> serde_json::Value {
        serde_json::json!({ "version": version, "platforms": {} })
    }

    #[test]
    fn version_ordering_is_semver_shaped() {
        assert_eq!(cmp_version("2.2.0", "2.3.0"), Ordering::Less);
        assert_eq!(cmp_version("2.3.0", "2.3.0"), Ordering::Equal);
        assert_eq!(cmp_version("2.10.0", "2.9.9"), Ordering::Greater);
        assert_eq!(cmp_version("v2.3.0", "2.3.0"), Ordering::Equal);
        assert_eq!(cmp_version("2.3.0-rc.1", "2.3.0"), Ordering::Less);
        assert_eq!(cmp_version("2.3", "2.3.0"), Ordering::Equal);
        assert_eq!(cmp_version("2.3.1", "2.3.0"), Ordering::Greater);
    }

    #[test]
    fn staged_package_survives_reopen_and_verifies() {
        let root = temp_root("roundtrip");
        let bytes = b"a verified package".to_vec();
        {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.0", raw_json("2.3.0"), &bytes).unwrap();
        }
        let st = Staging::open_at(root.clone()).unwrap();
        let staged = st.state.staged.as_ref().unwrap();
        assert_eq!(staged.version, "2.3.0");
        assert_eq!(staged.size, bytes.len() as u64);
        assert_eq!(st.read_verified().unwrap(), bytes);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tampered_package_fails_integrity() {
        let root = temp_root("tamper");
        {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.0", raw_json("2.3.0"), b"original bytes").unwrap();
        }
        // Same length, different bytes: the hash must catch it.
        fs::write(root.join(PACKAGE_FILE), b"0riginal bytes").unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.read_verified().is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wrong_size_fails_integrity() {
        let root = temp_root("size");
        {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.0", raw_json("2.3.0"), b"original bytes").unwrap();
        }
        fs::write(root.join(PACKAGE_FILE), b"short").unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.read_verified().is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn orphan_package_without_state_is_swept() {
        let root = temp_root("orphan");
        ensure_root(&root).unwrap();
        fs::write(root.join(PACKAGE_FILE), b"unrecorded").unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.state.staged.is_none());
        assert!(!root.join(PACKAGE_FILE).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn part_files_are_swept_and_never_promoted() {
        let root = temp_root("part");
        ensure_root(&root).unwrap();
        fs::write(root.join(PACKAGE_PART), b"interrupted").unwrap();
        fs::write(root.join(STATE_PART), b"interrupted").unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.state.staged.is_none());
        assert!(!root.join(PACKAGE_PART).exists());
        assert!(!root.join(STATE_PART).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_state_means_nothing_staged() {
        let root = temp_root("corrupt");
        ensure_root(&root).unwrap();
        fs::write(root.join(STATE_FILE), b"{ not json").unwrap();
        fs::write(root.join(PACKAGE_FILE), b"bytes").unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.state.staged.is_none());
        assert!(!root.join(PACKAGE_FILE).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discard_removes_package_and_record_but_keeps_deferral() {
        let root = temp_root("discard");
        let mut st = Staging::open_at(root.clone()).unwrap();
        st.stage("2.3.0", raw_json("2.3.0"), b"bytes").unwrap();
        st.defer("2.3.0").unwrap();
        st.discard().unwrap();
        assert!(st.state.staged.is_none());
        assert!(!root.join(PACKAGE_FILE).exists());
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.state.staged.is_none());
        assert!(st.is_deferred("2.3.0"));
        assert!(!st.is_deferred("2.4.0"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn newer_stage_replaces_older_only_when_complete() {
        let root = temp_root("replace");
        let mut st = Staging::open_at(root.clone()).unwrap();
        st.stage("2.3.0", raw_json("2.3.0"), b"old package").unwrap();
        // An oversized (refused) newer stage leaves the old one intact.
        let big = vec![0u8; (MAX_PACKAGE_BYTES as usize) + 1];
        assert!(st.stage("2.4.0", raw_json("2.4.0"), &big).is_err());
        assert_eq!(st.read_verified().unwrap(), b"old package");
        st.stage("2.4.0", raw_json("2.4.0"), b"new package").unwrap();
        assert_eq!(st.read_verified().unwrap(), b"new package");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn failure_record_persists() {
        let root = temp_root("failure");
        {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.record_failure("signature", Some("2.3.0")).unwrap();
        }
        let st = Staging::open_at(root.clone()).unwrap();
        let f = st.state.last_failure.as_ref().unwrap();
        assert_eq!(f.kind, "signature");
        assert_eq!(f.version.as_deref(), Some("2.3.0"));
        let _ = fs::remove_dir_all(&root);
    }
}
