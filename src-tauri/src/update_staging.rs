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
//!     write can never produce a "ready" package. The package file is
//!     named for its content (`package-<sha256>.bin`) and the state
//!     file — written last, by the same discipline — is the authority
//!     that points at it: a crash after the new package lands but
//!     before its state commits leaves the previous verified package
//!     still pointed at and intact, and the unreferenced new file is
//!     swept, never installed. A package without a matching state
//!     record is an orphan and is swept, never installed.
//!   * The state record carries the package's size and SHA-256 and the
//!     release metadata (`raw_json`) it came from. Before staged bytes
//!     may be installed they are re-checked against the record AND
//!     re-verified through the plugin (`restore_update` + `verify`,
//!     in `launcher_update`); this module owns the record and the
//!     integrity half of that revalidation.
//!   * Exactly one pending package is retained. A newer verified
//!     download replaces the older one only after its own staging
//!     completes, so a failed or interrupted newer download never
//!     destroys the previous verified package. A newer *offer* alone
//!     does not destroy it either (6F D3): the offer is recorded
//!     (`superseded_by`) and the package is preserved — but not
//!     presented as the current ready update and not installable —
//!     until the replacement is downloaded and verified, the offer
//!     returns to the staged version, or the staged version is
//!     withdrawn. Preserving is never authorizing.
//!   * An install that has been initiated is recorded durably before
//!     the native installer runs (`install_attempt`), so the next
//!     start can tell a confirmed install (the new version is the
//!     running one) from an unconfirmed one (the old version started
//!     again) instead of reporting success on the installer's say-so
//!     (Stage 6B.1, C6).

use std::cmp::Ordering;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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

/// The pre-6B.1 fixed package name. State records written before
/// generation-named files carry no `file` field and mean this name;
/// new stagings never write it.
const PACKAGE_FILE: &str = "package.bin";
const PACKAGE_PART: &str = "package.bin.part";
const STATE_FILE: &str = "state.json";
const STATE_PART: &str = "state.json.part";

fn default_package_file() -> String {
    PACKAGE_FILE.to_string()
}

/// The generation file name for a package with this SHA-256. Naming
/// the file for its content is what makes replacement crash-safe:
/// the new package lands beside the old one, and only the state
/// commit switches which of them is the pending package.
fn generation_file(sha256: &str) -> String {
    format!("package-{sha256}.bin")
}

/// A package file name this module may read: the legacy fixed name
/// or a generation name. Anything else in a (possibly tampered)
/// state record is refused, so the record can never point outside
/// the staging area.
fn valid_package_file(name: &str) -> bool {
    if name == PACKAGE_FILE {
        return true;
    }
    match name.strip_prefix("package-").and_then(|s| s.strip_suffix(".bin")) {
        Some(hash) => hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        None => false,
    }
}

/// One staged, plugin-verified package and the metadata needed to
/// revalidate it after a restart.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct StagedPackage {
    pub version: String,
    pub size: u64,
    pub sha256: String,
    /// The generation file holding the bytes (`package-<sha256>.bin`;
    /// absent in pre-6B.1 records, meaning the legacy `package.bin`).
    #[serde(default = "default_package_file")]
    pub file: String,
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
/// "integrity", "storage", "too-large", "metadata", "install",
/// "internal").
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct FailureRecord {
    pub kind: String,
    pub version: Option<String>,
    pub at: u64,
}

/// An installation that was initiated: recorded durably BEFORE the
/// native installer runs, and cleared only when a later start proves
/// the outcome. Installer initiation is not installation: if the new
/// version is the running one at the next start, the install is
/// confirmed; if the old version starts again, it is not confirmed
/// and the staged package stays available for a retry (C6).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct InstallAttempt {
    /// The version whose installation was initiated.
    pub version: String,
    /// The version that was running when it was initiated.
    pub from_version: String,
    pub initiated_at: u64,
}

/// What a recorded install attempt means for the version now running.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallOutcome {
    /// No attempt is recorded.
    None,
    /// The attempted version (or a newer one) is running: the
    /// installation is confirmed by the new version starting.
    Confirmed,
    /// An older version started again: the installation did not
    /// complete, whatever the installer reported.
    NotConfirmed,
}

/// Judge a recorded attempt against the running version. Pure, so
/// the semantics are pinned by tests rather than by installer claims.
pub fn install_outcome(attempt: Option<&InstallAttempt>, running: &str) -> InstallOutcome {
    match attempt {
        None => InstallOutcome::None,
        Some(a) if cmp_version(running, &a.version) != Ordering::Less => InstallOutcome::Confirmed,
        Some(_) => InstallOutcome::NotConfirmed,
    }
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
    /// An initiated-but-unconfirmed installation (C6). Absent in
    /// pre-6B.1 records.
    #[serde(default)]
    pub install_attempt: Option<InstallAttempt>,
    /// A fresh check offered this newer version while an older
    /// verified package is staged (6F D3). The staged package is
    /// preserved until the replacement is downloaded and verified,
    /// but while this is set it is not the current offer: it must
    /// not be presented as ready and must not install. Cleared when
    /// a package stages, when the staged package is discarded, or
    /// when a fresh offer returns to the staged version. Absent in
    /// pre-6F records.
    #[serde(default)]
    pub superseded_by: Option<String>,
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
        // write is what makes a package real); remove it. Generation
        // files the state does not point at are crash leftovers from
        // an interrupted replacement: swept once they are old enough
        // that no concurrent staging can still be committing them
        // (the committing paths sweep immediately, under the update
        // operation lock).
        if staging.state.staged.is_none() {
            staging.remove_package_file();
        }
        staging.sweep_unreferenced(Duration::from_secs(3600));
        Ok(staging)
    }

    fn package_path(&self) -> PathBuf {
        match self.state.staged.as_ref() {
            Some(staged) if valid_package_file(&staged.file) => self.root.join(&staged.file),
            _ => self.root.join(PACKAGE_FILE),
        }
    }

    fn remove_package_file(&self) {
        let p = self.package_path();
        if p.exists() {
            let _ = fs::remove_file(&p);
        }
    }

    /// Remove package files the state record does not point at (the
    /// previous generation after a replacement commits, or a new
    /// generation whose state commit never happened). Only files at
    /// least `max_age` old are touched, so a sweep from a read path
    /// can never delete a package a concurrent staging is about to
    /// commit; the committing paths pass zero.
    fn sweep_unreferenced(&self, max_age: Duration) {
        let keep = self.state.staged.as_ref().map(|s| s.file.clone());
        let Ok(entries) = fs::read_dir(&self.root) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !valid_package_file(&name) || keep.as_deref() == Some(name.as_str()) {
                continue;
            }
            let old_enough = entry
                .metadata()
                .and_then(|m| m.modified())
                .map(|t| t.elapsed().map(|age| age >= max_age).unwrap_or(false))
                .unwrap_or(false);
            if old_enough {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    /// Persist the current state atomically.
    pub fn save(&self) -> Result<(), String> {
        let bytes = serde_json::to_vec(&self.state)
            .map_err(|e| format!("update staging: cannot encode state: {e}"))?;
        write_atomic(&self.root, STATE_PART, STATE_FILE, &bytes)
    }

    /// Stage a plugin-verified package. The bytes land in their
    /// generation file (`package-<sha256>.bin`) beside any previous
    /// package, and only the state commit — written last — switches
    /// the pending package to them. A failure or crash anywhere here
    /// therefore leaves the previous verified package still pointed
    /// at and intact (C4); the unreferenced new file is swept. The
    /// previous generation is removed only after the commit.
    pub fn stage(&mut self, version: &str, raw_json: serde_json::Value, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() || bytes.len() as u64 > MAX_PACKAGE_BYTES {
            return Err("update staging: package size outside the accepted bound".into());
        }
        let free = fs2::free_space(&self.root)
            .map_err(|e| format!("update staging: cannot read free disk space: {e}"))?;
        if free < bytes.len() as u64 + FREE_SPACE_MARGIN {
            return Err("update staging: not enough free disk space for the update".into());
        }
        let sha256 = sha256_hex(bytes);
        let file = generation_file(&sha256);
        write_atomic(&self.root, PACKAGE_PART, &file, bytes)?;
        self.state.staged = Some(StagedPackage {
            version: version.to_string(),
            size: bytes.len() as u64,
            sha256,
            file,
            raw_json,
            downloaded_at: now_secs(),
        });
        // A successfully staged package supersedes the last failure,
        // and any install attempt for a different version is moot.
        // It is also, by construction, the current offer again: the
        // superseded marker belonged to the package it replaced.
        self.state.last_failure = None;
        self.state.superseded_by = None;
        if self.state.install_attempt.as_ref().map(|a| a.version.as_str()) != Some(version) {
            self.state.install_attempt = None;
        }
        self.save()?;
        self.sweep_unreferenced(Duration::ZERO);
        Ok(())
    }

    /// Read the staged package and check it against its record
    /// (integrity half of revalidation). `Ok(bytes)` only when the
    /// file exists, has exactly the recorded size, and hashes to the
    /// recorded SHA-256.
    pub fn read_verified(&self) -> Result<Vec<u8>, String> {
        let staged = self.state.staged.as_ref().ok_or("update staging: nothing is staged")?;
        if !valid_package_file(&staged.file) {
            return Err("update staging: the staged package record names an invalid file".into());
        }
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

    /// Drop the staged package and its record (withdrawn, confirmed
    /// installed, or failed revalidation — never merely superseded
    /// by a newer offer, 6F D3), together with
    /// any install attempt for it. Deferral and failure records are
    /// the caller's to manage; the state is saved.
    pub fn discard(&mut self) -> Result<(), String> {
        let path = self.package_path();
        self.state.staged = None;
        self.state.install_attempt = None;
        self.state.superseded_by = None;
        if path.exists() {
            let _ = fs::remove_file(&path);
        }
        self.save()?;
        self.sweep_unreferenced(Duration::ZERO);
        Ok(())
    }

    /// Record that installation of `version` is being initiated from
    /// `from_version`, durably, BEFORE the native installer runs
    /// (C6). The staged package is deliberately kept: it is the
    /// retry if the old version starts again.
    pub fn record_install_attempt(&mut self, version: &str, from_version: &str) -> Result<(), String> {
        self.state.install_attempt = Some(InstallAttempt {
            version: version.to_string(),
            from_version: from_version.to_string(),
            initiated_at: now_secs(),
        });
        self.save()
    }

    /// Clear a recorded install attempt without touching the staged
    /// package (the installer refused to start; a retry re-records).
    pub fn clear_install_attempt(&mut self) -> Result<(), String> {
        self.state.install_attempt = None;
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

    /// Record that a fresh check offered `version`, newer than the
    /// staged package (6F D3). The package itself is untouched: it
    /// stays preserved until the replacement stages, but it stops
    /// being the current offer. Saved immediately, so the knowledge
    /// survives a restart — a preserved package must not reappear
    /// as the ready update just because the process restarted.
    pub fn mark_superseded(&mut self, version: &str) -> Result<(), String> {
        if self.state.superseded_by.as_deref() == Some(version) {
            return Ok(());
        }
        self.state.superseded_by = Some(version.to_string());
        self.save()
    }

    /// The fresh offer is the staged version again: the preserved
    /// package is the current offer once more (still subject to
    /// revalidation and a fresh approval before it installs).
    pub fn clear_superseded(&mut self) -> Result<(), String> {
        if self.state.superseded_by.is_none() {
            return Ok(());
        }
        self.state.superseded_by = None;
        self.save()
    }

    /// The newer offered version, when the staged package is
    /// preserved-but-superseded. `None` when nothing is staged or
    /// the marker does not actually name a newer version than the
    /// staged one (a stale or tampered marker never hides a
    /// package that is still the current offer).
    pub fn superseded_version(&self) -> Option<&str> {
        let staged = self.state.staged.as_ref()?;
        let newer = self.state.superseded_by.as_deref()?;
        (cmp_version(&staged.version, newer) == Ordering::Less).then_some(newer)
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
        let file = {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.0", raw_json("2.3.0"), b"original bytes").unwrap();
            st.state.staged.as_ref().unwrap().file.clone()
        };
        // Same length, different bytes: the hash must catch it.
        fs::write(root.join(&file), b"0riginal bytes").unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.read_verified().is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wrong_size_fails_integrity() {
        let root = temp_root("size");
        let file = {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.0", raw_json("2.3.0"), b"original bytes").unwrap();
            st.state.staged.as_ref().unwrap().file.clone()
        };
        fs::write(root.join(&file), b"short").unwrap();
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
        let file = st.state.staged.as_ref().unwrap().file.clone();
        st.defer("2.3.0").unwrap();
        st.discard().unwrap();
        assert!(st.state.staged.is_none());
        assert!(!root.join(&file).exists());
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

    /// C4: the exact interruption window — the new generation file
    /// has landed but its state commit never happened. The previous
    /// verified package must still be the pending one, intact.
    #[test]
    fn crash_before_state_commit_preserves_previous_package() {
        let root = temp_root("crash-window");
        let old_file = {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.0", raw_json("2.3.0"), b"old package").unwrap();
            st.state.staged.as_ref().unwrap().file.clone()
        };
        // Simulate stage() up to the package promotion, then a crash
        // before save(): the new generation file exists, the state
        // still points at the old package.
        let new_bytes = b"new package";
        let new_file = generation_file(&sha256_hex(new_bytes));
        write_atomic(&root, PACKAGE_PART, &new_file, new_bytes).unwrap();
        assert_ne!(old_file, new_file);
        let st = Staging::open_at(root.clone()).unwrap();
        assert_eq!(st.state.staged.as_ref().unwrap().version, "2.3.0");
        assert_eq!(st.read_verified().unwrap(), b"old package");
        // The unreferenced generation is swept by the committing
        // paths (zero max-age), never adopted.
        st.sweep_unreferenced(Duration::ZERO);
        assert!(!root.join(&new_file).exists());
        assert!(root.join(&old_file).exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn completed_replacement_removes_previous_generation() {
        let root = temp_root("replace-files");
        let mut st = Staging::open_at(root.clone()).unwrap();
        st.stage("2.3.0", raw_json("2.3.0"), b"old package").unwrap();
        let old_file = st.state.staged.as_ref().unwrap().file.clone();
        st.stage("2.4.0", raw_json("2.4.0"), b"new package").unwrap();
        let new_file = st.state.staged.as_ref().unwrap().file.clone();
        assert_ne!(old_file, new_file);
        assert!(!root.join(&old_file).exists(), "previous generation removed after commit");
        assert_eq!(st.read_verified().unwrap(), b"new package");
        let _ = fs::remove_dir_all(&root);
    }

    /// Pre-6B.1 state records have no `file` or `install_attempt`
    /// fields and mean the legacy `package.bin`.
    #[test]
    fn legacy_state_record_still_reads() {
        let root = temp_root("legacy");
        ensure_root(&root).unwrap();
        let bytes = b"legacy package";
        fs::write(root.join(PACKAGE_FILE), bytes).unwrap();
        let state = serde_json::json!({
            "staged": {
                "version": "2.3.0",
                "size": bytes.len(),
                "sha256": sha256_hex(bytes),
                "raw_json": raw_json("2.3.0"),
                "downloaded_at": 1
            },
            "deferred_version": null,
            "deferred_at": null,
            "last_failure": null
        });
        fs::write(root.join(STATE_FILE), serde_json::to_vec(&state).unwrap()).unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert_eq!(st.read_verified().unwrap(), bytes);
        assert!(st.state.install_attempt.is_none());
        assert!(st.state.superseded_by.is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tampered_state_cannot_point_outside_staging() {
        assert!(valid_package_file("package.bin"));
        assert!(valid_package_file(&generation_file(&sha256_hex(b"x"))));
        for bad in ["../package.bin", "package-../x.bin", "state.json", "package-XYZ.bin", "/etc/passwd"] {
            assert!(!valid_package_file(bad), "{bad} must be refused");
        }
    }

    /// C6: initiation is recorded durably and judged against the
    /// version that actually starts next.
    #[test]
    fn install_attempt_persists_and_judges_by_running_version() {
        let root = temp_root("attempt");
        {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.0", raw_json("2.3.0"), b"bytes").unwrap();
            st.record_install_attempt("2.3.0", "2.2.0").unwrap();
        }
        let st = Staging::open_at(root.clone()).unwrap();
        let attempt = st.state.install_attempt.as_ref().unwrap();
        assert_eq!(attempt.version, "2.3.0");
        assert_eq!(attempt.from_version, "2.2.0");
        // The staged package survives initiation: it is the retry.
        assert_eq!(st.read_verified().unwrap(), b"bytes");
        assert_eq!(install_outcome(Some(attempt), "2.3.0"), InstallOutcome::Confirmed);
        assert_eq!(install_outcome(Some(attempt), "2.4.0"), InstallOutcome::Confirmed);
        assert_eq!(install_outcome(Some(attempt), "2.2.0"), InstallOutcome::NotConfirmed);
        assert_eq!(install_outcome(None, "2.2.0"), InstallOutcome::None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn discard_clears_install_attempt() {
        let root = temp_root("attempt-discard");
        let mut st = Staging::open_at(root.clone()).unwrap();
        st.stage("2.3.0", raw_json("2.3.0"), b"bytes").unwrap();
        st.record_install_attempt("2.3.0", "2.2.0").unwrap();
        st.discard().unwrap();
        let st = Staging::open_at(root.clone()).unwrap();
        assert!(st.state.install_attempt.is_none());
        let _ = fs::remove_dir_all(&root);
    }

    /// 6F D3: a newer offer marks the staged package superseded
    /// without touching its bytes, and the marker survives a
    /// restart — the preserved package must not reappear as the
    /// ready update. Deferral of the staged version is untouched:
    /// it is per-version and simply stops being the presentation
    /// while a newer offer stands.
    #[test]
    fn superseded_marker_preserves_package_and_persists() {
        let root = temp_root("superseded");
        {
            let mut st = Staging::open_at(root.clone()).unwrap();
            st.stage("2.3.1", raw_json("2.3.1"), b"verified old package").unwrap();
            st.defer("2.3.1").unwrap();
            st.mark_superseded("2.3.2").unwrap();
            assert_eq!(st.superseded_version(), Some("2.3.2"));
            assert_eq!(st.read_verified().unwrap(), b"verified old package");
        }
        let st = Staging::open_at(root.clone()).unwrap();
        assert_eq!(st.superseded_version(), Some("2.3.2"));
        assert_eq!(st.state.staged.as_ref().unwrap().version, "2.3.1");
        assert_eq!(st.read_verified().unwrap(), b"verified old package");
        assert!(st.is_deferred("2.3.1"));
        assert!(!st.is_deferred("2.3.2"), "deferral never carries to the newer offer");
        let _ = fs::remove_dir_all(&root);
    }

    /// 6F D3: only a completed replacement staging (or a discard,
    /// or the offer returning to the staged version) clears the
    /// marker. A failed replacement — here a refused oversized
    /// stage, the download-failure shape — leaves both the package
    /// and the marker exactly as they were.
    #[test]
    fn superseded_marker_clears_only_on_stage_discard_or_offer_return() {
        let root = temp_root("superseded-clear");
        let mut st = Staging::open_at(root.clone()).unwrap();
        st.stage("2.3.1", raw_json("2.3.1"), b"old package").unwrap();
        st.mark_superseded("2.3.2").unwrap();
        let big = vec![0u8; (MAX_PACKAGE_BYTES as usize) + 1];
        assert!(st.stage("2.3.2", raw_json("2.3.2"), &big).is_err());
        assert_eq!(st.superseded_version(), Some("2.3.2"));
        assert_eq!(st.read_verified().unwrap(), b"old package");
        // The offer returns to the staged version.
        st.clear_superseded().unwrap();
        assert_eq!(st.superseded_version(), None);
        assert_eq!(st.read_verified().unwrap(), b"old package");
        // A completed replacement staging clears it too.
        st.mark_superseded("2.3.2").unwrap();
        st.stage("2.3.2", raw_json("2.3.2"), b"new package").unwrap();
        assert_eq!(st.superseded_version(), None);
        assert_eq!(st.state.staged.as_ref().unwrap().version, "2.3.2");
        assert_eq!(st.read_verified().unwrap(), b"new package");
        // And a discard (withdrawn) clears it with the package.
        st.mark_superseded("2.3.3").unwrap();
        st.discard().unwrap();
        assert_eq!(st.superseded_version(), None);
        assert!(st.state.superseded_by.is_none());
        let _ = fs::remove_dir_all(&root);
    }

    /// A marker that does not name a version newer than the staged
    /// one (stale, or tampered into the state record) never hides
    /// the staged package, and a marker with nothing staged means
    /// nothing.
    #[test]
    fn stale_superseded_marker_never_hides_staged_package() {
        let root = temp_root("superseded-stale");
        let mut st = Staging::open_at(root.clone()).unwrap();
        st.mark_superseded("2.3.2").unwrap();
        assert_eq!(st.superseded_version(), None, "nothing staged");
        st.stage("2.3.2", raw_json("2.3.2"), b"bytes").unwrap();
        st.state.superseded_by = Some("2.3.1".to_string());
        assert_eq!(st.superseded_version(), None, "marker older than staged");
        st.state.superseded_by = Some("2.3.2".to_string());
        assert_eq!(st.superseded_version(), None, "marker equal to staged");
        let _ = fs::remove_dir_all(&root);
    }
}
