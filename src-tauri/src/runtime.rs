//! Self-bootstrapping runtime: download the ShardBrowser engine + Widevine from R2.
//! Emits `runtime:progress` and `runtime:done` events to the Tauri frontend.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::{Emitter, Window};
use tokio::io::AsyncWriteExt;

mod caps;
mod os;
mod swap;

// A launch asks the engine binary whether it still needs --disable-extensions-except.
pub(crate) use caps::loads_extensions_alone as engine_loads_extensions_alone;
// Extension updates measure the same disk before unpacking.
pub(crate) use os::free_bytes;

const PUB_BASE: &str = "https://pub-e57a7c60f6934eb09a6600bf2fc59cdc.r2.dev";
/// Version manifest (GitHub raw) — one tiny GET yields every archive's current
/// etag, so install/status checks never poll R2/S3 per-archive.
const MANIFEST_URL: &str =
    "https://raw.githubusercontent.com/ProxyShard/ShardBrowser/main/runtime.json";
/// Whole-request budget for that GET. The window's first paint waits on
/// `runtime_status`, so being offline has to mean a quick "no manifest" instead
/// of a request the OS lets hang — a network that accepts the connection and
/// never answers, a captive portal, or dead DNS left the window empty (#114).
/// Kept short on purpose: giving up early only costs this launch its update
/// check, while waiting costs the operator a launcher that looks stuck.
const MANIFEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(4);
const LAUNCHER_RELEASE_REPO: &str = "parkerlovealex/NEXORA-Browser";
/// Chromium version baked into the current bundle (used for Mac Framework path).
pub const CHROMIUM_VERSION: &str = "158.0.8127.36";

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ArchiveSpec {
    pub key: String,
    pub label: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PlatformSpec {
    pub browser: ArchiveSpec,
}

/// Archives required for this host; None on unsupported platforms.
pub fn host_spec() -> Option<PlatformSpec> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Some(PlatformSpec {
        browser: ArchiveSpec {
            key: "ShardX-Mac-arm64.zip".into(),
            label: "ShardBrowser engine (macOS arm64)".into(),
        },
    });
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Some(PlatformSpec {
        browser: ArchiveSpec {
            key: "ShardX-Windows.zip".into(),
            label: "ShardBrowser engine (Windows x64)".into(),
        },
    });
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return Some(PlatformSpec {
        browser: ArchiveSpec {
            key: "ShardX-Linux.zip".into(),
            label: "ShardBrowser engine (Linux x64)".into(),
        },
    });
    #[allow(unreachable_code)]
    None
}

/// Runtime dir under the platform data dir; kept outside the launcher bundle.
pub fn runtime_dir() -> Result<PathBuf> {
    // A test gets an empty one under its own root, never the installed engine.
    #[cfg(test)]
    return Ok(crate::store::test_config_or_panic("runtime dir").join("runtime"));
    #[allow(unreachable_code)]
    Ok(dirs::data_dir()
        .context("platform data dir not available")?
        .join("nexora-browser")
        .join("runtime"))
}

/// Path to the chrome binary inside the extracted runtime.
pub fn binary_path() -> Result<PathBuf> {
    let base = runtime_dir()?;
    #[cfg(target_os = "macos")]
    return Ok(base
        .join("ShardX-Mac-arm64")
        .join("ShardX.app")
        .join("Contents")
        .join("MacOS")
        .join("ShardX"));
    #[cfg(target_os = "windows")]
    return Ok(base.join("ShardX-Windows").join("chrome.exe"));
    #[cfg(target_os = "linux")]
    return Ok(base.join("ShardX-Linux").join("chrome"));
}

fn manifest_path() -> Result<PathBuf> {
    Ok(runtime_dir()?.join("manifest.json"))
}

/// Top-level dir (under runtime_dir) the engine archive extracts into. Replaced
/// whole on an update (swap.rs), so no file of the previous version lingers.
fn engine_root_dir() -> &'static str {
    #[cfg(target_os = "macos")]
    return "ShardX-Mac-arm64";
    #[cfg(target_os = "windows")]
    return "ShardX-Windows";
    #[cfg(target_os = "linux")]
    return "ShardX-Linux";
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    return "ShardX-Engine";
}

// Bundled fingerprint library (cross-platform); seeds fingerprints dir on first run.
const FINGERPRINTS_ARCHIVE_KEY: &str = "ShardX-Fingerprints.zip";
const FINGERPRINTS_TOP_DIR: &str = "shardx-fingerprints";

/// An engine descriptor profiles are migrated to.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct EngineTarget {
    chromium_version: String,
    grease_brand: Option<String>,
    grease_version: Option<String>,
    tls: Option<serde_json::Value>,
    /// What a phone profile reports instead (see `RemoteManifest`).
    #[serde(default)]
    android_chromium_version: Option<String>,
    /// What a desktop profile reports, by the OS it claims (see `RemoteManifest`).
    #[serde(default)]
    desktop_chromium_versions: Option<DesktopVersions>,
}

/// The Chrome build each desktop OS is being shipped, keyed as `navigator.platform` names it
/// ("macOS", "Windows", "Linux"). Google can ship one major under several builds: 158 went
/// out as 158.0.8127.37 for macOS and Windows and 158.0.8127.36 for Linux.
type DesktopVersions = std::collections::BTreeMap<String, String>;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct Manifest {
    browser_etag: Option<String>,
    widevine_etag: Option<String>,
    fingerprints_etag: Option<String>,
    /// Chromium version the *already-created* profiles were last migrated to.
    /// Lets us bump saved profiles' UA + client_hints when the engine updates,
    /// independent of the fingerprint-library seed.
    #[serde(default)]
    applied_chromium_version: Option<String>,
    /// Signature (`<version>|<grease_brand>|<grease_version>`) of the engine
    /// descriptor the profiles/fingerprints were last migrated against. Migration
    /// re-runs whenever this changes — so adding grease (or any future field) to
    /// the manifest auto-triggers a re-migration even for users already on the
    /// current `applied_chromium_version`. No bump-the-constant ceremony.
    #[serde(default)]
    applied_signature: Option<String>,
    /// What the profiles were last migrated to, kept for protected ones: migrated when unlocked (#127).
    #[serde(default)]
    applied_target: Option<EngineTarget>,
    /// Build stamp of the archive currently extracted; the fallback for
    /// archives that carry no `shardx-build` file.
    #[serde(default)]
    installed_engine_build: Option<String>,
    /// Chromium version of the engine binary currently extracted on disk.
    /// The engine update is detected by comparing THIS to the manifest's
    /// `chromium_version` — robust where the etag check failed (e.g. a user who
    /// updated the app but whose stored etag already matched).
    #[serde(default)]
    installed_chromium_version: Option<String>,
}

/// Chromium version of the engine actually on disk (ground truth), read from
/// the bundle layout: the macOS Framework `Versions/<ver>/` dir, the Windows
/// `<ver>.manifest` file. Returns `None` on Linux (no on-disk marker) — callers
/// fall back to the stored `installed_chromium_version`.
fn installed_engine_version() -> Option<String> {
    let layout = swap::Layout::host(runtime_dir().ok()?, "");
    swap::version_in(&layout.live(), layout.marker)
}

/// The engine folder beside its staging folder and backup (swap.rs).
fn host_layout() -> Option<swap::Layout> {
    Some(swap::Layout::host(runtime_dir().ok()?, &host_spec()?.browser.key))
}

/// Read-held while the GPU probe runs the engine, write-held while an install
/// replaces it: neither starts while the other is under way.
fn engine_gate() -> &'static tokio::sync::RwLock<()> {
    static G: OnceLock<tokio::sync::RwLock<()>> = OnceLock::new();
    G.get_or_init(|| tokio::sync::RwLock::new(()))
}

/// One install (or start-up sweep) at a time over the staging and backup folders.
fn install_lock() -> &'static tokio::sync::Mutex<()> {
    static L: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// The engine may be run now; `None` while an install has it.
pub fn engine_use() -> Option<tokio::sync::RwLockReadGuard<'static, ()>> {
    engine_gate().try_read().ok()
}

/// Set for the moment the engine folder is renamed; launches are refused then.
static SWAPPING: AtomicBool = AtomicBool::new(false);

pub fn swapping() -> bool {
    SWAPPING.load(Ordering::SeqCst)
}

pub const UPDATING: &str = "The ShardBrowser engine is being updated. Try again in a moment.";

/// Profiles started by this launcher run the bundled engine (no Browser path set).
fn bundled_engine_in_use() -> bool {
    crate::settings::load()
        .ok()
        .and_then(|s| s.browser_path)
        .is_none_or(|p| !Path::new(&p).exists())
}

/// Before the window asks anything: the engine put back if the launcher died
/// between the two renames of an update, or its record saved if it died just
/// after; leftovers removed in the background.
pub fn recover_at_start() {
    let Some(layout) = host_layout() else { return };
    // A status call that got the lock first does the same.
    if let Ok(_one) = install_lock().try_lock() {
        recover_swap(&layout);
    }
    tauri::async_runtime::spawn(async move {
        let _one = install_lock().lock().await;
        let _ = tokio::task::spawn_blocking(move || swap::sweep(&layout, &swap::Ops::real(&layout))).await;
    });
}

/// What a swap cut short left, settled; held under `install_lock`.
fn recover_swap(layout: &swap::Layout) {
    if swap::restore(layout, &swap::Ops::real(layout)) {
        eprintln!("[runtime] an interrupted engine update was undone; the previous engine is back");
    }
    // Stopped between the swap and its record: the record the journal carries
    // is saved now, or the engine on disk would be downloaded again.
    let Some(record) = swap::finished(layout) else { return };
    let mut m = load_manifest();
    apply_record(&mut m, &record);
    if save_manifest(&m).is_ok() {
        swap::settle(layout);
        eprintln!("[runtime] the record of an engine update that was cut short is saved");
    }
}

/// The engine a swap put in, as the manifest keeps it.
fn apply_record(m: &mut Manifest, r: &swap::Record) {
    m.browser_etag = Some(r.etag.clone());
    // Unconditional, including None: a record whose version is unknown
    // clears the previous engine's version — that version described the
    // old engine, not the one just installed.
    m.installed_chromium_version = r.version.clone();
    m.installed_engine_build = r.build.clone();
}

/// The manifest as ensure() persists it at the end of a run. The
/// installed version is exactly what the install recorded — never an
/// assumed, adopted, or compiled-in value.
fn final_manifest(
    local: &Manifest,
    widevine_etag: Option<String>,
    fingerprints_etag: Option<String>,
    applied_chromium_version: Option<String>,
    applied_signature: Option<String>,
    applied_target: Option<EngineTarget>,
) -> Manifest {
    Manifest {
        browser_etag: local.browser_etag.clone(),
        widevine_etag,
        fingerprints_etag,
        applied_chromium_version,
        applied_signature,
        applied_target,
        installed_chromium_version: local.installed_chromium_version.clone(),
        installed_engine_build: local.installed_engine_build.clone(),
    }
}

/// Why the last engine install did not finish, for the window to show.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct InstallError {
    /// download | space | extract | verify | busy | swap
    pub stage: String,
    pub message: String,
    /// Profiles running on the engine (stage `busy`), else 0.
    pub running_browsers: u32,
    /// Profile starts under way here (stage `busy`), else 0.
    #[serde(default)]
    pub starting: u32,
    /// The previous engine is installed and works.
    pub engine_kept: bool,
    /// Archive etag (else the version) the attempt was for.
    pub target: Option<String>,
    pub at_ms: u64,
}

fn install_error_path() -> Result<PathBuf> {
    Ok(runtime_dir()?.join("install-error.json"))
}

fn load_install_error() -> Option<InstallError> {
    serde_json::from_str(&fs::read_to_string(install_error_path().ok()?).ok()?).ok()
}

fn save_install_error(e: &InstallError) {
    if let Ok(p) = install_error_path() {
        let _ = fs::write(p, serde_json::to_string_pretty(e).unwrap_or_default());
    }
}

fn clear_install_error() {
    if let Ok(p) = install_error_path() {
        let _ = fs::remove_file(p);
    }
}

/// The `runtime:failed` payload: the stop, and whether its update is unpacked here already.
#[derive(Serialize, Clone)]
struct Failed<'a> {
    #[serde(flatten)]
    err: &'a InstallError,
    update_staged: bool,
}

#[cfg(test)]
mod install_error_tests {
    use super::*;

    #[test]
    fn a_record_from_before_reads_no_start_and_the_event_says_what_is_staged() {
        let old = r#"{"stage":"busy","message":"m","running_browsers":2,"engine_kept":true,"target":"e1","at_ms":1}"#;
        let err: InstallError = serde_json::from_str(old).unwrap();
        assert_eq!((err.running_browsers, err.starting), (2, 0));
        let starting = InstallError { starting: 1, running_browsers: 0, ..err };
        let told = serde_json::to_value(Failed { err: &starting, update_staged: true }).unwrap();
        assert_eq!(told["stage"], "busy");
        assert_eq!((told["starting"].as_u64(), told["running_browsers"].as_u64()), (Some(1), Some(0)));
        assert_eq!(told["update_staged"], true);
    }
}

#[cfg(test)]
mod gate_tests {
    use std::time::Duration;

    /// No GPU probe starts while an install holds the engine, and an install
    /// waits for a probe already running.
    #[tokio::test]
    async fn a_probe_and_an_install_never_overlap() {
        let install = super::engine_gate().write().await;
        assert!(super::engine_use().is_none(), "a probe started during an install");
        drop(install);

        let probe = super::engine_use().expect("no install under way");
        let waited = tokio::time::timeout(Duration::from_millis(200), super::engine_gate().write()).await;
        assert!(waited.is_err(), "the install did not wait for the probe");
        drop(probe);
        let install = tokio::time::timeout(Duration::from_secs(5), super::engine_gate().write()).await;
        assert!(install.is_ok(), "the install did not get the engine once the probe ended");
    }
}

#[cfg(test)]
mod engine_version_tests {
    #[test]
    fn engine_version_record_comes_from_the_manifest_or_the_tree_marker() {
        let v = super::installed_record_version;
        assert_eq!(v(Some("159.0.0.0".to_string()), None), Some("159.0.0.0".to_string()));
        assert_eq!(v(None, Some("158.0.0.0".to_string())), Some("158.0.0.0".to_string()));
        assert_eq!(
            v(Some("159.0.0.0".to_string()), Some("158.0.0.0".to_string())),
            Some("159.0.0.0".to_string())
        );
    }

    #[test]
    fn engine_version_record_is_none_when_no_source_establishes_one() {
        // Linux: no on-disk version marker, and a manifest that declares
        // no chromium_version. The install must record an unknown version
        // — never the compiled-in CHROMIUM_VERSION.
        assert_eq!(super::installed_record_version(None, None), None);
    }

    #[test]
    fn engine_version_apply_record_clears_a_stale_version() {
        // The persisted state itself: applying a record whose version is
        // unknown clears the previous engine's version (it described the
        // old engine); a known version replaces it.
        let mut m = super::Manifest {
            installed_chromium_version: Some("157.0.0.0".to_string()),
            ..Default::default()
        };
        let unknown = super::swap::Record { etag: "e2".to_string(), version: None, build: None };
        super::apply_record(&mut m, &unknown);
        assert_eq!(m.installed_chromium_version, None);
        let known = super::swap::Record {
            etag: "e3".to_string(),
            version: Some("159.0.0.0".to_string()),
            build: None,
        };
        super::apply_record(&mut m, &known);
        assert_eq!(m.installed_chromium_version.as_deref(), Some("159.0.0.0"));
    }

    #[test]
    fn engine_version_final_manifest_persists_no_assumed_version() {
        // Both version sources unavailable: the manifest ensure() saves
        // carries None — the compiled-in version is never persisted as
        // the installed version. A genuinely recorded version persists
        // verbatim.
        let saved = super::final_manifest(&super::Manifest::default(), None, None, None, None, None);
        assert_eq!(saved.installed_chromium_version, None);
        let local = super::Manifest {
            installed_chromium_version: Some("158.0.8127.36".to_string()),
            ..Default::default()
        };
        let saved = super::final_manifest(&local, None, None, None, None, None);
        assert_eq!(saved.installed_chromium_version.as_deref(), Some("158.0.8127.36"));
    }

    #[test]
    fn engine_version_unknown_version_authorizes_no_migration() {
        // The marker lookup resolves the runtime dir: take a test root
        // first, per the store's rule for tests.
        let _root = crate::store::test_root("engine-version-migration");
        // No recorded version (and no on-disk marker in this
        // environment): there is no migration target, so no
        // version-dependent migration can run. A recorded version is
        // the target.
        assert_eq!(super::migration_target(&super::Manifest::default()), None);
        let local = super::Manifest {
            installed_chromium_version: Some("159.0.0.0".to_string()),
            ..Default::default()
        };
        assert_eq!(super::migration_target(&local).as_deref(), Some("159.0.0.0"));
    }
}

/// Effective installed engine version. Trusts the version recorded at install
/// time (authoritative — written only after a successful download+extract) over
/// re-reading it off disk, whose layout varies per-OS and can carry stale files
/// from a previous version (a leftover `<old>.manifest` made Windows re-download
/// forever). On-disk detection is the fallback for legacy installs that predate
/// `installed_chromium_version`.
/// Build stamp on disk: `<engine>/shardx-build` when the archive ships one,
/// else what was recorded at install time.
fn installed_engine_build(local: &Manifest) -> Option<String> {
    let from_disk = runtime_dir()
        .ok()
        .map(|base| base.join(engine_root_dir()).join("shardx-build"))
        .and_then(|p| fs::read_to_string(p).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    from_disk.or_else(|| local.installed_engine_build.clone())
}

/// The engine build on disk. The GPU-caps probe keys its cache on it: a
/// Chromium bump can move ANGLE, and a stale extension list misjudges profiles.
pub fn engine_version() -> Option<String> {
    effective_installed_version(&load_manifest())
}

fn effective_installed_version(local: &Manifest) -> Option<String> {
    local
        .installed_chromium_version
        .clone()
        .or_else(installed_engine_version)
}

/// The only authority for version-dependent profile migration: the
/// installed engine's established descriptor — the version recorded at
/// install time, else the live tree's own marker (Windows/macOS). When
/// no descriptor exists, migration must not assume one: it does not run.
fn migration_target(local: &Manifest) -> Option<String> {
    effective_installed_version(local)
}

fn load_manifest() -> Manifest {
    let Ok(p) = manifest_path() else { return Manifest::default() };
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_manifest(m: &Manifest) -> Result<()> {
    use std::io::Write;
    let p = manifest_path()?;
    fs::create_dir_all(p.parent().unwrap())?;
    // Whole or not at all: a record cut short reads as no engine version.
    let tmp = p.with_extension("json.tmp");
    let mut f = fs::File::create(&tmp)?;
    f.write_all(serde_json::to_string_pretty(m)?.as_bytes())?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, &p)?;
    Ok(())
}

#[derive(Serialize, Clone, Debug)]
pub struct RuntimeStatus {
    pub installed: bool,
    pub binary_path: Option<PathBuf>,
    pub installed_browser_etag: Option<String>,
    pub remote_browser_etag: Option<String>,
    pub update_available: bool,
    pub spec: Option<PlatformSpec>,
    /// True once the fingerprint library bundle has been extracted.
    pub fingerprints_installed: bool,
    /// The published engine wants a newer launcher than this one. No engine
    /// update is offered while this is true — update the app first.
    pub needs_newer_launcher: bool,
    /// What the manifest asks for, when it asks for anything.
    pub min_launcher_version: Option<String>,
    pub launcher_version: String,
    /// Why the last install did not finish, while it still matters: an update
    /// is still due, or nothing is installed. `None` otherwise.
    pub install_error: Option<InstallError>,
    /// The update is downloaded, unpacked and checked; only the swap is left.
    pub update_staged: bool,
}

#[derive(Default)]
struct RemoteManifest {
    archives: std::collections::HashMap<String, String>,
    chromium_version: Option<String>,
    /// GREASE brand/version the engine emits in `sec-ch-ua`. Not derivable from
    /// the version number (it rotates per major release), so it travels in the
    /// manifest as data — migration writes it into every profile/fingerprint.
    grease_brand: Option<String>,
    grease_version: Option<String>,
    /// TLS ClientHello shape for this engine build — currently
    /// `signature_algorithms` / `cipher_suites`.  Travels as data for the same
    /// reason GREASE does: it changes with the Chromium major (152 added the
    /// ML-DSA post-quantum signature schemes 0x0904-0x0906) and cannot be
    /// derived from the version number.  A profile still advertising the
    /// previous release's list under the new user agent is a JA4 mismatch a
    /// detector reads straight out of `ja4_r`.
    tls: Option<serde_json::Value>,
    /// Which build of the engine archive this is, apart from its Chromium
    /// version. Not the manifest-wide `revision`, which also moves for a TLS
    /// or GREASE edit — those want a migration, not a fresh download.
    engine_build: Option<String>,
    /// Lowest launcher version this engine build can be driven by; absent means
    /// any. An older launcher gets a browser it cannot configure.
    min_launcher_version: Option<String>,
    /// The Chrome for Android build of the same major, which phone profiles
    /// report: Android ships its own build numbers, and a phone with a desktop one is a build no phone has.
    android_chromium_version: Option<String>,
    /// The build each desktop OS reports, when it is not `chromium_version`, which stays the
    /// engine's own version: it is what an installed engine is compared to.
    desktop_chromium_versions: Option<DesktopVersions>,
}

/// Fetch the version manifest (GitHub raw) — one request yielding every
/// archive's current etag + the chromium version, so install/status never poll
/// R2/S3 per-archive. Empty when unreachable, refusing, or out of budget — all
/// three answer "no manifest", never an error, because `runtime_status` renders
/// the interface behind this call.
async fn fetch_manifest() -> RemoteManifest {
    fetch_manifest_at(MANIFEST_URL, MANIFEST_TIMEOUT).await
}

/// The fetch itself, address and budget passed in so a test can aim it at a
/// server that never answers.
async fn fetch_manifest_at(url: &str, budget: std::time::Duration) -> RemoteManifest {
    async fn inner(url: &str, budget: std::time::Duration) -> Option<RemoteManifest> {
        // One budget for connect + headers + body: reqwest hands the deadline on
        // to the response, so a server that stalls mid-answer is bounded too.
        let resp = reqwest::Client::new().get(url).timeout(budget).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let v: serde_json::Value = resp.json().await.ok()?;
        let archives = v
            .get("archives")
            .and_then(|a| a.as_object())
            .map(|o| {
                o.iter()
                    .filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();
        let str_field = |k: &str| v.get(k).and_then(|s| s.as_str()).map(String::from);
        Some(RemoteManifest {
            archives,
            chromium_version: str_field("chromium_version"),
            grease_brand: str_field("grease_brand"),
            grease_version: str_field("grease_version"),
            android_chromium_version: str_field("android_chromium_version"),
            desktop_chromium_versions: v
                .get("desktop_chromium_versions")
                .and_then(|m| m.as_object())
                .map(|o| {
                    o.iter()
                        .filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect::<DesktopVersions>()
                })
                .filter(|m| !m.is_empty()),
            tls: v.get("tls").filter(|t| t.is_object()).cloned(),
            // Written as a number or a string; both mean the same thing.
            engine_build: v.get("engine_build").and_then(|b| match b {
                serde_json::Value::String(s) => Some(s.clone()),
                serde_json::Value::Number(n) => Some(n.to_string()),
                _ => None,
            }),
            min_launcher_version: str_field("min_launcher_version"),
        })
    }
    inner(url, budget).await.unwrap_or_default()
}

#[cfg(test)]
mod manifest_fetch_tests {
    /// #114: the first paint waits on this GET, so a server that accepts the
    /// connection and then says nothing has to end as "no manifest" within the
    /// budget — that silence, not a refused connection, is what hung the window.
    #[tokio::test]
    async fn a_server_that_never_answers_ends_as_no_manifest() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let held = tokio::spawn(async move {
            let _conn = listener.accept().await;
            std::future::pending::<()>().await;
        });

        let budget = std::time::Duration::from_millis(300);
        let started = std::time::Instant::now();
        let m = super::fetch_manifest_at(&format!("http://{addr}/runtime.json"), budget).await;
        let waited = started.elapsed();
        held.abort();

        assert!(m.archives.is_empty(), "a silent server must not yield archives");
        assert!(m.chromium_version.is_none());
        assert!(waited < budget * 10, "the fetch waited {waited:?} on a silent server");
    }
}

/// Migrate every `*.json` profile in `dir` to the installed engine
/// version, per profile class (Phase 4.3c.6, Commit 5.3 — the shared
/// classifier decides, exactly as at the write boundary):
/// - Normal: `migrate_value` — UA token and engine-derived hints follow
///   the installed engine.
/// - ManualOverride: the UA is preserved byte-for-byte; only the approved
///   engine-derived hint fields realign (`migrate_override_hints`).
/// - Legacy and Invalid: skipped entirely — original bytes preserved,
///   malformed data never "repaired", no exemptions inferred.
/// - Locked profiles: skipped here; migrated at unlock against the
///   then-current installed descriptor.
/// The fingerprint library is NOT migrated (donor payloads are never
/// normalized). Changed files are written atomically (Commit 5.4):
/// a failed write preserves the original bytes and counts as a
/// failure, never as a migration. Returns (files changed, failures).
fn migrate_dir_to(dir: &Path, chromium_version: &str) -> (usize, usize) {
    let mut n = 0usize;
    let mut failures = 0usize;
    let Ok(entries) = fs::read_dir(dir) else { return (0, 0) };
    for ent in entries.flatten() {
        let p = ent.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&p) else { continue };
        let Ok(mut cfg) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        // A protected profile's fingerprint is sealed: it is migrated when it is unlocked.
        if cfg.pointer("/_meta/lock").is_some() {
            continue;
        }
        let changed = match ua_validation::classifier::classify(cfg.get("ua_config")) {
            ua_validation::classifier::UaClass::Normal => {
                migrate_value(&mut cfg, chromium_version, None, None, None, None, None)
            }
            ua_validation::classifier::UaClass::ManualOverride => {
                migrate_override_hints(&mut cfg, chromium_version)
            }
            ua_validation::classifier::UaClass::Legacy
            | ua_validation::classifier::UaClass::Invalid => false,
        };
        if changed {
            match serde_json::to_string_pretty(&cfg)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))
                .and_then(|new_text| {
                    profile_write::atomic_write(&p, new_text.as_bytes(), &|b| {
                        serde_json::from_slice::<serde_json::Value>(b).is_ok()
                    })
                }) {
                Ok(()) => n += 1,
                Err(e) => {
                    eprintln!("[runtime] migration write failed for {}: {e}", p.display());
                    failures += 1;
                }
            }
        }
    }
    (n, failures)
}

/// A manual override's migration: `navigator.user_agent` is preserved
/// byte-for-byte (it is the user's explicit choice, exempt from engine
/// normalization), and only the approved engine-derived `client_hints`
/// fields realign to the installed engine — `brand_version`,
/// `brand_full_version`, `chrome_build`, `chrome_patch`, all taken from
/// the installed version itself, never manufactured from the major alone.
/// `platform_version`, GREASE, TLS, the override state itself and every
/// other field are preserved. Whether anything changed.
fn migrate_override_hints(cfg: &mut serde_json::Value, chromium_version: &str) -> bool {
    let parts: Vec<&str> = chromium_version.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let major = parts[0];
    let build: i64 = parts[2].parse().unwrap_or(0);
    let patch: i64 = parts[3].parse().unwrap_or(0);
    let Some(ch) = cfg.get_mut("client_hints").and_then(|v| v.as_object_mut()) else {
        return false;
    };
    let wants: Vec<(&str, serde_json::Value)> = vec![
        ("brand_version", serde_json::json!(major)),
        ("brand_full_version", serde_json::json!(chromium_version)),
        ("chrome_build", serde_json::json!(build)),
        ("chrome_patch", serde_json::json!(patch)),
    ];
    let mut changed = false;
    for (k, want) in wants {
        if ch.get(k) != Some(&want) {
            ch.insert(k.to_string(), want);
            changed = true;
        }
    }
    changed
}

#[cfg(test)]
mod migration_atomic_tests {
    use super::migrate_dir_to;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    const TARGET: &str = "159.0.8154.33";

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nexora-migration-test-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn normal_profile() -> serde_json::Value {
        json!({
            "navigator": {
                "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
                "platform": "Windows"
            },
            "client_hints": { "brand_version": "158", "brand_full_version": "158.0.8127.36" },
            "ua_config": {
                "schema_version": 1, "mode": "browser",
                "selected": { "catalog_release_id": "2026.11.28.3", "platform": "windows",
                              "device_id": null, "browser_id": "chrome",
                              "browser_version": "158.0.8127.36", "template_id": null },
                "custom_override": false
            }
        })
    }

    fn override_profile() -> serde_json::Value {
        json!({
            "navigator": {
                "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
                "platform": "Windows"
            },
            "client_hints": { "brand_version": "158", "brand_full_version": "158.0.8127.36",
                              "chrome_build": 8127, "chrome_patch": 36,
                              "platform_version": "19.0.0", "grease_brand": "KeepMe" },
            "ua_config": {
                "schema_version": 1, "mode": "browser", "selected": null,
                "custom_override": true,
                "override_base": { "user_agent": "Mozilla/5.0 Chrome/157.0.0.0", "source": "stored" }
            }
        })
    }

    #[test]
    fn per_class_outcomes_and_skips_are_not_failures() {
        let dir = scratch("classes");
        let normal = dir.join("normal.json");
        let over = dir.join("override.json");
        let legacy = dir.join("legacy.json");
        let invalid = dir.join("invalid.json");
        let locked = dir.join("locked.json");
        fs::write(&normal, serde_json::to_string(&normal_profile()).unwrap()).unwrap();
        fs::write(&over, serde_json::to_string(&override_profile()).unwrap()).unwrap();
        let legacy_text = r#"{"navigator":{"user_agent":"Mozilla/5.0 Chrome/158.0.0.0"}}"#;
        fs::write(&legacy, legacy_text).unwrap();
        let invalid_text = r#"{"navigator":{"user_agent":"Mozilla/5.0 Chrome/158.0.0.0"},"ua_config":{"schema_version":99}}"#;
        fs::write(&invalid, invalid_text).unwrap();
        let mut locked_cfg = normal_profile();
        locked_cfg["_meta"] = json!({ "lock": { "sealed": true } });
        let locked_text = serde_json::to_string(&locked_cfg).unwrap();
        fs::write(&locked, &locked_text).unwrap();

        let (changed, failures) = migrate_dir_to(&dir, TARGET);
        assert_eq!(failures, 0, "skips must not count as failures");
        assert_eq!(changed, 2, "only the normal and override profiles change");

        let n: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&normal).unwrap()).unwrap();
        assert!(n["navigator"]["user_agent"].as_str().unwrap().contains("Chrome/159.0.0.0"));
        assert_eq!(n["client_hints"]["brand_version"], "159");

        let o: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&over).unwrap()).unwrap();
        assert!(
            o["navigator"]["user_agent"].as_str().unwrap().contains("Chrome/158.0.0.0"),
            "override UA preserved byte-for-byte"
        );
        assert_eq!(o["client_hints"]["brand_version"], "159");
        assert_eq!(o["client_hints"]["brand_full_version"], TARGET);
        assert_eq!(o["client_hints"]["platform_version"], "19.0.0");
        assert_eq!(o["client_hints"]["grease_brand"], "KeepMe");
        assert_eq!(o["ua_config"]["custom_override"], true);

        assert_eq!(fs::read_to_string(&legacy).unwrap(), legacy_text, "legacy untouched");
        assert_eq!(fs::read_to_string(&invalid).unwrap(), invalid_text, "invalid untouched");
        assert_eq!(fs::read_to_string(&locked).unwrap(), locked_text, "locked untouched");

        // Idempotent: a second pass changes nothing.
        let (changed2, failures2) = migrate_dir_to(&dir, TARGET);
        assert_eq!((changed2, failures2), (0, 0));
    }

    #[test]
    fn a_blocked_write_fails_only_that_profile_and_a_retry_succeeds() {
        let dir = scratch("failure");
        let good = dir.join("good.json");
        let bad = dir.join("bad.json");
        let good_text = serde_json::to_string(&normal_profile()).unwrap();
        let bad_text = good_text.clone();
        fs::write(&good, &good_text).unwrap();
        fs::write(&bad, &bad_text).unwrap();
        // Block the bad profile's temp path with a directory: the atomic
        // write cannot even create its temporary file.
        let blocker = profile_write::temp_path_for(&bad);
        fs::create_dir_all(&blocker).unwrap();

        let (changed, failures) = migrate_dir_to(&dir, TARGET);
        assert_eq!(changed, 1, "the good profile still migrates");
        assert_eq!(failures, 1, "the blocked profile counts as a failure");
        assert_eq!(
            fs::read_to_string(&bad).unwrap(),
            bad_text,
            "the failed profile keeps its original bytes"
        );

        fs::remove_dir_all(&blocker).unwrap();
        let (changed2, failures2) = migrate_dir_to(&dir, TARGET);
        assert_eq!((changed2, failures2), (1, 0), "the retry migrates the remaining profile");
    }
}

/// One profile's config brought to the engine descriptor; whether it changed.
fn migrate_value(
    cfg: &mut serde_json::Value,
    chromium_version: &str,
    grease_brand: Option<&str>,
    grease_version: Option<&str>,
    tls: Option<&serde_json::Value>,
    android_version: Option<&str>,
    desktop_versions: Option<&DesktopVersions>,
) -> bool {
    let parts: Vec<&str> = chromium_version.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let major = parts[0];
    let same_major = |v: &&str| v.split('.').count() == 4 && v.split('.').next() == Some(major);
    // A phone reports the Android build of this major, and a desktop profile the build its OS
    // is shipped, when the manifest names one.
    let chromium_version = if cfg.as_object().is_some_and(crate::space::profile::claims_mobile) {
        android_version.filter(same_major).unwrap_or(chromium_version)
    } else {
        let platform = cfg.pointer("/navigator/platform").and_then(|v| v.as_str()).unwrap_or("").to_string();
        desktop_versions
            .and_then(|m| m.get(&platform))
            .map(String::as_str)
            .filter(same_major)
            .unwrap_or(chromium_version)
    };
    let parts: Vec<&str> = chromium_version.split('.').collect();
    let build: i64 = parts[2].parse().unwrap_or(0);
    let patch: i64 = parts[3].parse().unwrap_or(0);
    {
        let mut changed = false;

        // navigator.user_agent: replace the Chrome/<ver> token with major.0.0.0.
        if let Some(ua) = cfg
            .pointer("/navigator/user_agent")
            .and_then(|v| v.as_str())
            .map(String::from)
        {
            if let Some(idx) = ua.find("Chrome/") {
                let rest = &ua[idx + 7..];
                let end = rest.find(' ').unwrap_or(rest.len());
                let new_ua = format!("{}Chrome/{}.0.0.0{}", &ua[..idx], major, &rest[end..]);
                if new_ua != ua {
                    if let Some(slot) = cfg.pointer_mut("/navigator/user_agent") {
                        *slot = serde_json::Value::String(new_ua);
                        changed = true;
                    }
                }
            }
        }

        if let Some(ch) = cfg.get_mut("client_hints").and_then(|v| v.as_object_mut()) {
            let mut wants: Vec<(&str, serde_json::Value)> = vec![
                ("brand_version", serde_json::json!(major)),
                ("brand_full_version", serde_json::json!(chromium_version)),
                ("chrome_build", serde_json::json!(build)),
                ("chrome_patch", serde_json::json!(patch)),
            ];
            // GREASE — only when the manifest carries it (rotates per release).
            if let Some(gb) = grease_brand {
                wants.push(("grease_brand", serde_json::json!(gb)));
            }
            if let Some(gv) = grease_version {
                wants.push(("grease_version", serde_json::json!(gv)));
                wants.push(("grease_full_version", serde_json::json!(format!("{gv}.0.0.0"))));
            }
            for (k, want) in wants {
                if ch.get(k) != Some(&want) {
                    ch.insert(k.to_string(), want);
                    changed = true;
                }
            }
        }

        // TLS: overwrite only the keys the manifest actually carries, so a
        // profile's own `shuffle_extensions` (or any field we don't ship) is
        // preserved.  A profile with no `tls` block at all is left alone —
        // absent means "use the engine default", not "stale".
        if let (Some(want_tls), Some(cfg_tls)) = (
            tls.and_then(|t| t.as_object()),
            cfg.get_mut("tls").and_then(|v| v.as_object_mut()),
        ) {
            for (k, want) in want_tls {
                if cfg_tls.get(k) != Some(want) {
                    cfg_tls.insert(k.clone(), want.clone());
                    changed = true;
                }
            }
        }

        if add_apple_webgpu_features(cfg) {
            changed = true;
        }
        if add_chrome_brand(cfg) {
            changed = true;
        }
        if cfg.as_object_mut().is_some_and(crate::settle_platform_version) {
            changed = true;
        }
        changed
    }
}

/// The brand Chrome lists in `userAgentData.brands` and `Sec-CH-UA`, Android included.
const CHROME_BRAND: &str = "Google Chrome";

/// Names the brand on a phone profile that names none: Android templates lacked it, and the
/// brand list then held only "Chromium" and GREASE. A brand the profile names stays.
fn add_chrome_brand(cfg: &mut serde_json::Value) -> bool {
    if !cfg.as_object().is_some_and(crate::space::profile::claims_mobile) {
        return false;
    }
    let Some(ch) = cfg.get_mut("client_hints").and_then(|v| v.as_object_mut()) else {
        return false;
    };
    if ch.get("brand").and_then(|v| v.as_str()).is_some_and(|b| !b.is_empty()) {
        return false;
    }
    ch.insert("brand".into(), CHROME_BRAND.into());
    true
}

/// WebGPU features Chrome 156 reports on Apple M-series that older templates lack.
const APPLE_WEBGPU_ADDED: &[&str] = &["texture-compression-unaligned"];
/// Chrome 157 adds these from M2 on (Dawn: Apple8 with Mac2, or Apple9); M1 has none.
const APPLE_M2_WEBGPU_ADDED: &[&str] = &["atomic-vec2u-min-max"];

/// Adds `APPLE_WEBGPU_ADDED` (and from M2 on `APPLE_M2_WEBGPU_ADDED`) to an Apple M-series
/// `webgpu.features`; touches nothing else. An absent or empty list means "the host's own".
fn add_apple_webgpu_features(cfg: &mut serde_json::Value) -> bool {
    let generation: Option<u32> = cfg
        .pointer("/webgl/renderer")
        .and_then(|v| v.as_str())
        .and_then(|r| r.find("Apple M").map(|i| &r[i + 7..]))
        .and_then(|rest| rest.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok());
    let apple_adapter = cfg.pointer("/webgpu/vendor").and_then(|v| v.as_str()) == Some("apple");
    let Some(generation) = generation.filter(|_| apple_adapter) else {
        return false;
    };
    let Some(list) = cfg.pointer_mut("/webgpu/features").and_then(|v| v.as_array_mut()) else {
        return false;
    };
    if list.is_empty() {
        return false;
    }
    let m2: &[&str] = if generation >= 2 { APPLE_M2_WEBGPU_ADDED } else { &[] };
    let mut changed = false;
    for &feat in APPLE_WEBGPU_ADDED.iter().chain(m2) {
        if list.iter().any(|v| v.as_str() == Some(feat)) {
            continue;
        }
        let at = list
            .iter()
            .position(|v| v.as_str().is_some_and(|s| s > feat))
            .unwrap_or(list.len());
        list.insert(at, serde_json::Value::String(feat.to_string()));
        changed = true;
    }
    changed
}

#[cfg(test)]
mod migration_regression_tests {
    use super::{
        effective_installed_version, migrate_dir_to, migrate_unlocked, migration_record_advances,
        migration_signature, Manifest, MIGRATION_REV,
    };
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    const TARGET: &str = "159.0.8154.33";

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nexora-migration-regression-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn normal_profile() -> serde_json::Value {
        json!({
            "navigator": {
                "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
                "platform": "Windows"
            },
            "client_hints": { "brand_version": "158", "brand_full_version": "158.0.8127.36" },
            "tls": { "curves": [29, 23] },
            "ua_config": {
                "schema_version": 1, "mode": "browser",
                "selected": { "catalog_release_id": "2026.11.28.3", "platform": "windows",
                              "device_id": null, "browser_id": "chrome",
                              "browser_version": "158.0.8127.36", "template_id": null },
                "custom_override": false
            }
        })
    }

    #[test]
    fn explicit_null_config_is_legacy_and_malformed_json_is_skipped() {
        let dir = scratch("null-and-malformed");
        let null_file = dir.join("null.json");
        let null_text =
            r#"{"navigator":{"user_agent":"Mozilla/5.0 Chrome/158.0.0.0"},"ua_config":null}"#;
        fs::write(&null_file, null_text).unwrap();
        let bad_file = dir.join("bad.json");
        fs::write(&bad_file, "{not json").unwrap();

        let (changed, failures) = migrate_dir_to(&dir, TARGET);
        assert_eq!((changed, failures), (0, 0), "both are skips, not failures");
        assert_eq!(fs::read_to_string(&null_file).unwrap(), null_text);
        assert_eq!(fs::read_to_string(&bad_file).unwrap(), "{not json");
    }

    #[test]
    fn normal_migration_preserves_tls_and_selection_and_writes_no_grease() {
        let dir = scratch("preservation");
        let file = dir.join("p.json");
        let original = normal_profile();
        fs::write(&file, serde_json::to_string(&original).unwrap()).unwrap();

        let (changed, failures) = migrate_dir_to(&dir, TARGET);
        assert_eq!((changed, failures), (1, 0));
        let got: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(got["tls"], original["tls"], "stored TLS fields survive");
        assert_eq!(
            got["ua_config"]["selected"], original["ua_config"]["selected"],
            "the catalog selection survives normal migration"
        );
        let hints = got["client_hints"].as_object().unwrap();
        for key in ["grease_brand", "grease_version", "grease_full_version"] {
            assert!(!hints.contains_key(key), "GREASE is never newly written ({key})");
        }
        assert_eq!(got["client_hints"]["brand_version"], "159");
    }

    #[test]
    fn signature_and_installed_engine_eligibility() {
        // The engine lookup resolves the runtime dir: take a test root
        // first (the store's rule for every test).
        let _root = crate::store::test_root("migration-eligibility");
        // The signature is a pure function of the installed version and
        // MIGRATION_REV: an upstream manifest change cannot alter it,
        // and a revision bump changes every signature (re-eligibility).
        assert_eq!(
            migration_signature(TARGET),
            format!("{TARGET}|m{MIGRATION_REV}")
        );
        assert_eq!(migration_signature(TARGET), migration_signature(TARGET));
        assert_ne!(migration_signature(TARGET), migration_signature("158.0.8127.36"));

        // An installed engine recorded in the local manifest is the
        // migration authority.
        let installed = Manifest {
            installed_chromium_version: Some(TARGET.to_string()),
            ..Default::default()
        };
        assert_eq!(effective_installed_version(&installed).as_deref(), Some(TARGET));
        // Nothing installed: no migration. The compiled-in fallback is
        // never consulted on this path (on the test machine no engine
        // bundle marker exists).
        assert_eq!(effective_installed_version(&Manifest::default()), None);
    }

    #[test]
    fn applied_record_decision_table() {
        assert!(migration_record_advances(0));
        assert!(!migration_record_advances(1));
        assert!(!migration_record_advances(7));

        // Skips only (legacy + locked): zero failures, record may advance.
        let dir = scratch("record-skips");
        let legacy = dir.join("legacy.json");
        fs::write(&legacy, r#"{"navigator":{"user_agent":"Mozilla/5.0 Chrome/158.0.0.0"}}"#)
            .unwrap();
        let mut locked_cfg = normal_profile();
        locked_cfg["_meta"] = json!({ "lock": { "sealed": true } });
        fs::write(dir.join("locked.json"), serde_json::to_string(&locked_cfg).unwrap()).unwrap();
        let (_, failures) = migrate_dir_to(&dir, TARGET);
        assert!(migration_record_advances(failures), "skips never block the record");

        // One blocked eligible profile: the record must hold.
        let dir = scratch("record-blocked");
        let bad = dir.join("bad.json");
        fs::write(&bad, serde_json::to_string(&normal_profile()).unwrap()).unwrap();
        fs::create_dir_all(profile_write::temp_path_for(&bad)).unwrap();
        let (_, failures) = migrate_dir_to(&dir, TARGET);
        assert!(!migration_record_advances(failures), "a failed eligible profile blocks the record");
    }

    #[test]
    fn unlock_without_an_installed_engine_changes_nothing() {
        let _root = crate::store::test_root("migration-unlock-no-engine");
        // On the test machine no engine is installed, so the unlock
        // path has no migration authority — for any class.
        let mut normal = normal_profile();
        let before = normal.clone();
        assert!(!migrate_unlocked(&mut normal));
        assert_eq!(normal, before);
        let mut legacy = json!({ "navigator": { "user_agent": "Mozilla/5.0 Chrome/158.0.0.0" } });
        let before = legacy.clone();
        assert!(!migrate_unlocked(&mut legacy));
        assert_eq!(legacy, before);
    }
}

#[cfg(test)]
mod migration_final_verification_tests {
    //! Commit 5.6: the two behavioral qualifications left open by 5.5 —
    //! the applied migration record as actually persisted, and
    //! locked-profile migration against the current installed engine.
    use super::{
        ensure_profiles_migrated, load_manifest, migrate_unlocked, migration_signature,
        save_manifest, EngineTarget, Manifest,
    };
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    const TARGET: &str = "159.0.8154.33";

    fn normal_profile() -> serde_json::Value {
        json!({
            "navigator": {
                "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
                "platform": "Windows"
            },
            "client_hints": { "brand_version": "158", "brand_full_version": "158.0.8127.36" },
            "ua_config": {
                "schema_version": 1, "mode": "browser",
                "selected": { "catalog_release_id": "2026.11.28.3", "platform": "windows",
                              "device_id": null, "browser_id": "chrome",
                              "browser_version": "158.0.8127.36", "template_id": null },
                "custom_override": false
            }
        })
    }

    fn seed(tag: &str, applied_signature: Option<&str>) -> (crate::store::TestRoot, PathBuf) {
        let root = crate::store::test_root(tag);
        let manifest = Manifest {
            installed_chromium_version: Some(TARGET.to_string()),
            applied_signature: applied_signature.map(str::to_string),
            ..Default::default()
        };
        save_manifest(&manifest).unwrap();
        let profiles = crate::store::profiles_dir().unwrap();
        (root, profiles)
    }

    #[tokio::test]
    async fn applied_record_advances_after_a_clean_pass() {
        let (_root, profiles) = seed("final-record-clean", None);
        let file = profiles.join("p.json");
        fs::write(&file, serde_json::to_string(&normal_profile()).unwrap()).unwrap();

        ensure_profiles_migrated().await;

        let got: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        assert!(got["navigator"]["user_agent"].as_str().unwrap().contains("Chrome/159.0.0.0"));
        let saved = load_manifest();
        assert_eq!(saved.applied_signature.as_deref(), Some(migration_signature(TARGET).as_str()));
        assert_eq!(saved.applied_chromium_version.as_deref(), Some(TARGET));
    }

    #[tokio::test]
    async fn applied_record_holds_on_failure_and_advances_on_retry() {
        let (_root, profiles) = seed("final-record-retry", Some("previous|m0"));
        let good = profiles.join("good.json");
        let bad = profiles.join("bad.json");
        let text = serde_json::to_string(&normal_profile()).unwrap();
        fs::write(&good, &text).unwrap();
        fs::write(&bad, &text).unwrap();
        let blocker = profile_write::temp_path_for(&bad);
        fs::create_dir_all(&blocker).unwrap();

        ensure_profiles_migrated().await;
        assert_eq!(
            load_manifest().applied_signature.as_deref(),
            Some("previous|m0"),
            "one eligible failure leaves the persisted record unchanged"
        );
        let good_got: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&good).unwrap()).unwrap();
        assert!(good_got["navigator"]["user_agent"].as_str().unwrap().contains("Chrome/159.0.0.0"));
        assert_eq!(fs::read_to_string(&bad).unwrap(), text, "the failed profile is preserved");

        fs::remove_dir_all(&blocker).unwrap();
        ensure_profiles_migrated().await;
        assert_eq!(
            load_manifest().applied_signature.as_deref(),
            Some(migration_signature(TARGET).as_str()),
            "a clean retry advances the persisted record"
        );
        let bad_got: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&bad).unwrap()).unwrap();
        assert!(bad_got["navigator"]["user_agent"].as_str().unwrap().contains("Chrome/159.0.0.0"));
    }

    #[test]
    fn unlock_uses_the_current_installed_engine_not_the_saved_target() {
        let root = crate::store::test_root("final-unlock-current");
        let _ = &root;
        // The saved migration target is stale (156); the installed
        // engine is 159. Unlocking must follow the installed engine.
        let manifest = Manifest {
            installed_chromium_version: Some(TARGET.to_string()),
            applied_target: Some(EngineTarget {
                chromium_version: "156.0.8078.48".to_string(),
                grease_brand: None,
                grease_version: None,
                tls: None,
                android_chromium_version: None,
                desktop_chromium_versions: None,
            }),
            ..Default::default()
        };
        save_manifest(&manifest).unwrap();

        let mut cfg = normal_profile();
        assert!(migrate_unlocked(&mut cfg), "the profile migrates at unlock");
        let ua = cfg["navigator"]["user_agent"].as_str().unwrap();
        assert!(ua.contains("Chrome/159.0.0.0"), "current installed engine wins, got: {ua}");
        assert!(!ua.contains("156"), "the saved target is never used, got: {ua}");
    }
}

#[cfg(test)]
mod platform_version_migration_tests {
    use super::migrate_value;
    use serde_json::json;

    #[test]
    fn a_saved_profile_loses_a_windows_version_chrome_never_reports() {
        let mut p = json!({ "navigator": { "platform": "Windows", "platform_version": "17.0.0" },
            "client_hints": { "brand_full_version": "156.0.8078.48", "platform_version": "17.0.0" } });
        assert!(migrate_value(&mut p, "157.0.8103.39", None, None, None, None, None));
        assert_eq!((p["navigator"]["platform_version"].as_str(), p["client_hints"]["platform_version"].as_str()),
            (Some("19.0.0"), Some("19.0.0")));
        assert!(!migrate_value(&mut p, "157.0.8103.39", None, None, None, None, None), "once");
    }
}

#[cfg(test)]
mod android_version_tests {
    use super::migrate_value;
    use serde_json::json;

    fn phone() -> serde_json::Value {
        json!({ "navigator": { "platform": "Android",
                "user_agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36" },
            "client_hints": { "mobile": true, "brand": "Google Chrome", "brand_version": "156", "brand_full_version": "156.0.8078.48" } })
    }

    #[test]
    fn a_phone_reports_the_android_build_and_a_desktop_the_engine_one() {
        let mut p = phone();
        assert!(migrate_value(&mut p, "157.0.8103.39", None, None, None, Some("157.0.8103.38"), None));
        let ch = &p["client_hints"];
        assert_eq!((ch["brand_version"].as_str(), ch["brand_full_version"].as_str()), (Some("157"), Some("157.0.8103.38")));
        assert_eq!((ch["chrome_build"].as_i64(), ch["chrome_patch"].as_i64()), (Some(8103), Some(38)));
        assert!(p["navigator"]["user_agent"].as_str().unwrap().contains("Chrome/157.0.0.0 Mobile"));
        assert!(!migrate_value(&mut p, "157.0.8103.39", None, None, None, Some("157.0.8103.38"), None), "once");

        let mut desk = json!({ "navigator": { "platform": "Win32", "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/156.0.0.0 Safari/537.36" },
            "client_hints": { "mobile": false, "brand_full_version": "156.0.8078.48" } });
        migrate_value(&mut desk, "157.0.8103.39", None, None, None, Some("157.0.8103.38"), None);
        assert_eq!(desk["client_hints"]["brand_full_version"], "157.0.8103.39");
    }

    #[test]
    fn each_desktop_os_reports_the_build_it_is_shipped() {
        let versions: super::DesktopVersions = [("macOS", "158.0.8127.37"), ("Windows", "158.0.8127.37"), ("Linux", "158.0.8127.36")]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        for (platform, want) in [("macOS", "158.0.8127.37"), ("Windows", "158.0.8127.37"), ("Linux", "158.0.8127.36")] {
            let mut p = json!({ "navigator": { "platform": platform, "user_agent": "Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36" },
                "client_hints": { "mobile": false, "brand_full_version": "157.0.8103.39" } });
            assert!(migrate_value(&mut p, "158.0.8127.36", None, None, None, None, Some(&versions)));
            assert_eq!(p["client_hints"]["brand_full_version"], want, "{platform}");
            assert_eq!(p["client_hints"]["chrome_patch"].as_i64(), want.rsplit('.').next().unwrap().parse().ok(), "{platform}");
            assert!(!migrate_value(&mut p, "158.0.8127.36", None, None, None, None, Some(&versions)), "once: {platform}");
        }
        // A phone keeps the Android build; another major and an unnamed OS take the engine's.
        let mut p = phone();
        migrate_value(&mut p, "158.0.8127.36", None, None, None, Some("158.0.8127.42"), Some(&versions));
        assert_eq!(p["client_hints"]["brand_full_version"], "158.0.8127.42");
        let other: super::DesktopVersions = [("Windows".to_string(), "157.0.8103.50".to_string())].into_iter().collect();
        let mut w = json!({ "navigator": { "platform": "Windows" }, "client_hints": { "mobile": false } });
        migrate_value(&mut w, "158.0.8127.36", None, None, None, None, Some(&other));
        assert_eq!(w["client_hints"]["brand_full_version"], "158.0.8127.36");
    }

    #[test]
    fn an_android_build_of_another_major_or_none_falls_back_to_the_engine() {
        for android in [None, Some("156.0.8078.81"), Some("157.0.8103"), Some("")] {
            let mut p = phone();
            migrate_value(&mut p, "157.0.8103.39", None, None, None, android, None);
            assert_eq!(p["client_hints"]["brand_full_version"], "157.0.8103.39", "{android:?}");
        }
    }
}

#[cfg(test)]
mod chrome_brand_tests {
    use super::add_chrome_brand;
    use serde_json::json;

    #[test]
    fn a_phone_profile_without_a_brand_gets_chromes() {
        let mut cfg = json!({ "navigator": { "platform": "Android" },
            "client_hints": { "mobile": true, "brand_version": "156" } });
        assert!(add_chrome_brand(&mut cfg));
        assert_eq!(cfg["client_hints"]["brand"], "Google Chrome");
        assert!(!add_chrome_brand(&mut cfg), "once");
    }

    #[test]
    fn a_named_brand_and_a_desktop_profile_are_left_alone() {
        let mut named = json!({ "client_hints": { "mobile": true, "brand": "Microsoft Edge" } });
        let mut desktop = json!({ "navigator": { "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
            "client_hints": { "mobile": false } });
        let (a, b) = (named.clone(), desktop.clone());
        assert!(!add_chrome_brand(&mut named));
        assert!(!add_chrome_brand(&mut desktop));
        assert_eq!((named, desktop), (a, b));
    }
}

#[cfg(test)]
mod apple_webgpu_tests {
    use super::{add_apple_webgpu_features, migrate_dir_to};
    use serde_json::json;

    const M1: &str = "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)";

    fn mac(renderer: &str, vendor: &str, features: serde_json::Value) -> serde_json::Value {
        json!({
            "name": "mac-m1-air13",
            "navigator": { "platform": "macOS" },
            "webgl": { "renderer": renderer, "extensions": ["ANGLE_instanced_arrays"] },
            "webgpu": { "vendor": vendor, "architecture": "metal-3", "limits": { "maxBindGroups": 4 }, "features": features },
        })
    }

    #[test]
    fn an_apple_m_list_gains_the_feature_in_place_and_only_once() {
        let mut cfg = mac(M1, "apple", json!(["shader-f16", "texture-compression-etc2", "texture-formats-tier1", "timestamp-query"]));
        let before = cfg.clone();
        assert!(add_apple_webgpu_features(&mut cfg));
        assert_eq!(
            cfg["webgpu"]["features"],
            json!(["shader-f16", "texture-compression-etc2", "texture-compression-unaligned", "texture-formats-tier1", "timestamp-query"])
        );
        let mut rest = cfg.clone();
        rest["webgpu"]["features"] = before["webgpu"]["features"].clone();
        assert_eq!(rest, before, "only webgpu.features may change");

        let once = cfg.clone();
        assert!(!add_apple_webgpu_features(&mut cfg), "a second pass must change nothing");
        assert_eq!(cfg, once);
    }

    #[test]
    fn m2_and_later_also_gain_the_157_feature_and_m1_does_not() {
        let m3 = "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)";
        let mut cfg = mac(m3, "apple", json!(["shader-f16", "texture-compression-unaligned"]));
        assert!(add_apple_webgpu_features(&mut cfg));
        assert_eq!(cfg["webgpu"]["features"], json!(["atomic-vec2u-min-max", "shader-f16", "texture-compression-unaligned"]));
        let mut m1 = mac(M1, "apple", json!(["shader-f16", "texture-compression-unaligned"]));
        assert!(!add_apple_webgpu_features(&mut m1), "M1 has no atomic-vec2u-min-max");
    }

    #[test]
    fn other_gpus_and_host_lists_are_left_alone() {
        let feats = json!(["shader-f16", "texture-compression-bc"]);
        let intel_mac = mac("ANGLE (Intel, ANGLE Metal Renderer: Intel(R) UHD Graphics 630, Unspecified Version)", "intel", feats.clone());
        let windows = json!({ "webgl": { "renderer": "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)" }, "webgpu": { "vendor": "nvidia", "features": feats.clone() } });
        let mismatched = mac(M1, "intel", feats.clone());
        let apple_gpu_not_m = mac("ANGLE (Apple, ANGLE Metal Renderer: Apple GPU, Unspecified Version)", "apple", feats.clone());
        let no_list = json!({ "webgl": { "renderer": M1 }, "webgpu": { "vendor": "apple" } });
        let empty_list = mac(M1, "apple", json!([]));
        for mut cfg in [intel_mac, windows, mismatched, apple_gpu_not_m, no_list, empty_list] {
            let before = cfg.clone();
            assert!(!add_apple_webgpu_features(&mut cfg));
            assert_eq!(cfg, before);
        }
    }

    #[test]
    fn the_migration_writes_it_once() {
        let dir = std::env::temp_dir().join(format!("shardx-apple-webgpu-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("p.json");
        // Commit 5.3: only Normal-classified profiles migrate. The
        // fixture carries an explicit (empty) catalog selection so it
        // classifies Normal; an unclassified profile is Legacy and
        // would be preserved untouched.
        let mut fixture = mac(M1, "apple", json!(["texture-compression-etc2", "timestamp-query"]));
        fixture["ua_config"] = json!({
            "schema_version": 1, "mode": "browser",
            "selected": {}, "custom_override": false
        });
        std::fs::write(&file, fixture.to_string()).unwrap();

        assert_eq!(migrate_dir_to(&dir, "156.0.8078.48"), (1, 0));
        let got: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(got["webgpu"]["features"], json!(["texture-compression-etc2", "texture-compression-unaligned", "timestamp-query"]));
        assert_eq!(migrate_dir_to(&dir, "156.0.8078.48"), (0, 0), "a second run must write nothing");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Fields a profile was created before the library had. A profile keeps its own
/// copy of the fingerprint, so updating the library never reaches it; these are
/// copied across by name, and only where the profile carries none of its own. A
/// fingerprint the operator brought in themselves has no library entry under
/// that name and is left exactly as it is, save a phone's fixes (#131), which need no template.
/// Adopt library fields into the profiles in `dir` (Normal profiles
/// only — see the class gate below). Writes are atomic (Commit 5.4);
/// returns (files changed, failures).
fn adopt_library_fields(dir: &Path) -> (usize, usize) {
    // No early out on an empty library: a phone's fixes need none.
    let lib = library_by_key();
    let mut n = 0usize;
    let mut failures = 0usize;
    let Ok(entries) = fs::read_dir(dir) else { return (0, 0) };
    for ent in entries.flatten() {
        let p = ent.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&p) else { continue };
        let Ok(mut cfg) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        // Sealed: matched by its name alone it would gain readable keys; done when it is unlocked.
        if cfg.pointer("/_meta/lock").is_some() {
            continue;
        }
        // Preservation classes and manual overrides are not adopted into:
        // adoption rewrites profile fields (a phone's platform_version
        // among them), which those classes' migration policy forbids.
        // Only Normal profiles adopt library fields (Commit 5.3).
        if ua_validation::classifier::classify(cfg.get("ua_config"))
            != ua_validation::classifier::UaClass::Normal
        {
            continue;
        }
        if adopt_value(&mut cfg, &lib) {
            match serde_json::to_string_pretty(&cfg)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))
                .and_then(|new_text| {
                    profile_write::atomic_write(&p, new_text.as_bytes(), &|b| {
                        serde_json::from_slice::<serde_json::Value>(b).is_ok()
                    })
                }) {
                Ok(()) => n += 1,
                Err(e) => {
                    eprintln!("[runtime] adoption write failed for {}: {e}", p.display());
                    failures += 1;
                }
            }
        }
    }
    (n, failures)
}

fn library_by_key() -> std::collections::HashMap<String, serde_json::Value> {
    let mut lib = std::collections::HashMap::new();
    for e in crate::fingerprints::list_all().unwrap_or_default() {
        // By library id first: it survives the operator renaming the profile,
        // which the name does not.
        lib.insert(e.id, e.payload.clone());
        lib.entry(e.label).or_insert(e.payload);
    }
    lib
}

/// The library's newer keys put into one profile's config; whether it changed.
fn adopt_value(cfg: &mut serde_json::Value, lib: &std::collections::HashMap<String, serde_json::Value>) -> bool {
    {
        let key = cfg
            .pointer("/_meta/gpu_preset_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.get("name").and_then(|v| v.as_str()))
            .map(String::from);
        let successor = key.as_deref().and_then(retired_successor);
        let src = successor.or(key.as_deref()).and_then(|k| lib.get(k));
        // A phone's fixes need no template; the version takes the template's when there is one.
        let mut changed = adopt_phone_angle_webgl(cfg);
        changed |= adopt_phone_platform_version(cfg, src, lib);
        changed |= adopt_desktop_min_cores(cfg);
        let Some(src) = src else { return changed };
        for key in ["fonts", "fonts_local"] {
            if cfg.get(key).is_none() {
                if let Some(v) = src.get(key) {
                    cfg[key] = v.clone();
                    changed = true;
                }
            }
        }
        // features live inside the webgpu block the profile already has; a
        // profile without that block claims a machine with no adapter.
        if cfg.pointer("/webgpu/features").is_none() {
            if let Some(f) = src.pointer("/webgpu/features") {
                if let Some(w) = cfg.get_mut("webgpu").and_then(|v| v.as_object_mut()) {
                    w.insert("features".into(), f.clone());
                    changed = true;
                }
            }
        }
        changed |= adopt_laptop_battery(cfg, src);
        changed |= adopt_air15_screen(cfg, src);
        changed |= adopt_linux_gl_webgl(cfg, src, successor);
        changed |= adopt_webgl_extensions(cfg, src);
        // Subgroup sizes the adapter reports: the template's win for the same claimed GPU,
        // over a stored null or a pre-157 capture (D3D12 max was 128 then); never a null.
        let same_gpu = ["/webgpu/vendor", "/webgpu/architecture"]
            .iter()
            .all(|k| cfg.pointer(k).is_some() && cfg.pointer(k) == src.pointer(k));
        for key in ["subgroupMinSize", "subgroupMaxSize"] {
            let path = format!("/webgpu/{key}");
            let take = src.pointer(&path).filter(|v| v.is_u64()).cloned();
            if let (true, Some(v)) = (same_gpu, take) {
                if cfg.pointer(&path) == Some(&v) {
                    continue;
                }
                if let Some(w) = cfg.get_mut("webgpu").and_then(|v| v.as_object_mut()) {
                    w.insert(key.into(), v);
                    changed = true;
                }
            }
        }
        changed
    }
}

/// The battery the library pinned on every desktop template until 18.11: plugged in and full,
/// the one state a machine without a battery reports.
fn is_desktop_battery(b: Option<&serde_json::Value>) -> bool {
    let Some(b) = b.and_then(|v| v.as_object()) else { return false };
    let num = |k: &str| b.get(k).and_then(|v| v.as_f64());
    b.get("charging").and_then(|v| v.as_bool()) == Some(true)
        && num("level") == Some(1.0)
        && num("charging_time") == Some(0.0)
}

/// A laptop profile still carrying that battery takes the template's `{"laptop": true}`; the
/// engine then picks its own state from the profile's seed.
fn adopt_laptop_battery(cfg: &mut serde_json::Value, src: &serde_json::Value) -> bool {
    let laptop = src.pointer("/battery/laptop").and_then(|v| v.as_bool()) == Some(true);
    if !laptop || !is_desktop_battery(cfg.get("battery")) {
        return false;
    }
    cfg["battery"] = serde_json::json!({ "laptop": true });
    true
}

/// MacBook Air 15" templates claimed 1680x1050, which that panel does not offer by default;
/// they now claim 1710x1112. A profile with the old size moves, its window with it.
fn adopt_air15_screen(cfg: &mut serde_json::Value, src: &serde_json::Value) -> bool {
    let size = |v: &serde_json::Value| {
        (v.pointer("/screen/width").and_then(|x| x.as_i64()), v.pointer("/screen/height").and_then(|x| x.as_i64()))
    };
    if size(cfg) != (Some(1680), Some(1050)) || size(src) != (Some(1710), Some(1112)) {
        return false;
    }
    let get = |path: &str| cfg.pointer(path).and_then(|x| x.as_i64());
    let (Some(avail_h), Some(outer_h), Some(inner_h)) =
        (get("/screen/avail_height"), get("/window/outer_height"), get("/window/inner_height"))
    else {
        return false;
    };
    let new_avail = 1112 - (1050 - avail_h);
    let new_outer = new_avail - (avail_h - outer_h);
    let new_inner = new_outer - (outer_h - inner_h);
    for (path, v) in [
        ("/screen/width", 1710),
        ("/screen/height", 1112),
        ("/screen/avail_width", 1710),
        ("/screen/avail_height", new_avail),
        ("/window/outer_width", 1710),
        ("/window/inner_width", 1710),
        ("/window/outer_height", new_outer),
        ("/window/inner_height", new_inner),
    ] {
        if let Some(slot) = cfg.pointer_mut(path) {
            *slot = v.into();
        }
    }
    true
}

/// Library ids dropped for another GPU: the Cedar capture (a PrimeOS tablet's bare driver string) became an RX 6800.
const RETIRED_TEMPLATES: &[(&str, &str)] = &[("linux-unknown-amdcedardr", "linux-navi21")];

/// The library id that took over a retired one.
pub(crate) fn retired_successor(id: &str) -> Option<&'static str> {
    RETIRED_TEMPLATES.iter().find(|(old, _)| *old == id).map(|(_, new)| *new)
}

/// Linux templates claimed Vulkan until 20.11, which Chrome on Linux never reports (it draws through GLX):
/// such a profile, or one from a retired template, takes the template's whole WebGL block.
fn adopt_linux_gl_webgl(cfg: &mut serde_json::Value, src: &serde_json::Value, successor: Option<&str>) -> bool {
    let renderer = |v: &serde_json::Value| v.pointer("/webgl/renderer").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let (have, want) = (renderer(cfg), renderer(src));
    let desktop_linux = cfg.pointer("/navigator/user_agent").and_then(|v| v.as_str()).is_some_and(|ua| ua.contains("X11; Linux"));
    let glx = want.starts_with("ANGLE (") && want.contains(", OpenGL ") && !want.contains("OpenGL ES");
    if !desktop_linux || !glx || have == want || !(successor.is_some() || have.contains(", Vulkan ")) {
        return false;
    }
    let Some(from) = src.get("webgl").and_then(|v| v.as_object()).cloned() else { return false };
    let Some(to) = cfg.get_mut("webgl").and_then(|v| v.as_object_mut()) else { return false };
    for (k, v) in from {
        // An empty list or table means "the host's own"; it stays.
        let host_own = to.get(&k).is_some_and(|x| {
            x.as_array().is_some_and(|a| a.is_empty()) || x.as_object().is_some_and(|o| o.is_empty())
        });
        if !host_own {
            to.insert(k, v);
        }
    }
    // Notes still holding the old renderer were the template's; the operator's own stay.
    if cfg.get("notes").and_then(|v| v.as_str()) == Some(have.as_str()) {
        if let Some(n) = src.get("notes") {
            cfg["notes"] = n.clone();
        }
    }
    if let Some(new) = successor {
        // The tablet's "Linux armv81" and touch screen do not belong to a desktop with that card.
        for key in ["platform_value", "max_touch_points"] {
            if let (Some(v), Some(nav)) = (src.pointer(&format!("/navigator/{key}")).cloned(), cfg.get_mut("navigator").and_then(|v| v.as_object_mut())) {
                nav.insert(key.into(), v);
            }
        }
        if let Some(m) = cfg.get_mut("_meta").and_then(|v| v.as_object_mut()) {
            if m.contains_key("gpu_preset_id") {
                m.insert("gpu_preset_id".into(), new.into());
            }
        }
    }
    true
}

/// WebGL extensions and getParameter answers the template gained for the same GPU (Chrome 158
/// added WEBGL_shader_pixel_local_storage and its two limits): added, never removed or changed.
fn adopt_webgl_extensions(cfg: &mut serde_json::Value, src: &serde_json::Value) -> bool {
    if cfg.pointer("/webgl/renderer").is_none() || cfg.pointer("/webgl/renderer") != src.pointer("/webgl/renderer") {
        return false;
    }
    let mut changed = false;
    for key in ["extensions", "extensions_v2"] {
        let path = format!("/webgl/{key}");
        let Some(want) = src.pointer(&path).and_then(|v| v.as_array()).cloned() else { continue };
        let Some(have) = cfg.pointer_mut(&path).and_then(|v| v.as_array_mut()) else { continue };
        // An empty list means "the host's own"; leave it.
        if have.is_empty() {
            continue;
        }
        for ext in want {
            if ext.is_string() && !have.contains(&ext) {
                have.push(ext);
                changed = true;
            }
        }
    }
    // An empty or missing table answers with the host's values; leave it.
    let want = src.pointer("/webgl/parameters").and_then(|v| v.as_object()).cloned();
    if let (Some(want), Some(have)) = (want, cfg.pointer_mut("/webgl/parameters").and_then(|v| v.as_object_mut())) {
        if !have.is_empty() {
            for (k, v) in want {
                if !have.contains_key(&k) {
                    have.insert(k, v);
                    changed = true;
                }
            }
        }
    }
    changed
}

/// GPU makers whose bare driver strings the Android templates carried before 19.11.
const PHONE_GL_MAKERS: &[&str] = &["Qualcomm", "ARM"];

/// A desktop profile claiming 1-3 logical cores claims 4. A page can time 1, 2,
/// 4 and 8 workers on the real machine: anti.bot flags a claim under 8 whose
/// workers scale past twice it, which a 2-core claim on any modern computer
/// does. The library's 2-core Windows templates were raised to 4 (the low-end
/// Pentium, Celeron and APU machines they describe run 4 threads).
fn adopt_desktop_min_cores(cfg: &mut serde_json::Value) -> bool {
    if cfg.as_object().is_some_and(crate::space::profile::claims_mobile) {
        return false;
    }
    match cfg.pointer("/navigator/hardware_concurrency").and_then(|v| v.as_u64()) {
        Some(1..=3) => {
            cfg["navigator"]["hardware_concurrency"] = 4.into();
            true
        }
        _ => false,
    }
}

/// A phone's bare WebGL vendor/renderer in the ANGLE form Chrome on Android reports (#131):
/// "Qualcomm" / "Adreno (TM) 619" become "Google Inc. (Qualcomm)" / "ANGLE (Qualcomm, Adreno (TM) 619, OpenGL ES 3.2)".
fn adopt_phone_angle_webgl(cfg: &mut serde_json::Value) -> bool {
    if !cfg.as_object().is_some_and(crate::space::profile::claims_mobile) {
        return false;
    }
    let Some(gl) = cfg.get_mut("webgl").and_then(|v| v.as_object_mut()) else { return false };
    let vendor = gl.get("vendor").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let Some(maker) = PHONE_GL_MAKERS
        .iter()
        .find(|m| vendor == **m || vendor == format!("Google Inc. ({m})"))
    else {
        return false;
    };
    let mut changed = false;
    if vendor == *maker {
        gl.insert("vendor".into(), format!("Google Inc. ({maker})").into());
        changed = true;
    }
    let renderer = gl.get("renderer").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if !renderer.is_empty() && !renderer.starts_with("ANGLE (") {
        gl.insert("renderer".into(), format!("ANGLE ({maker}, {renderer}, OpenGL ES 3.2)").into());
        changed = true;
    }
    changed
}

/// A phone's platform_version that is no Android release (a desktop's, carried over by a template
/// pick before #131) becomes its template's, else that of a template of the same model; else it
/// stays. Never the user agent's: Chrome 158 on Android always says "Android 10" there.
fn adopt_phone_platform_version(
    cfg: &mut serde_json::Value,
    src: Option<&serde_json::Value>,
    lib: &std::collections::HashMap<String, serde_json::Value>,
) -> bool {
    use crate::platform_version::is_android_release;
    if !cfg.as_object().is_some_and(crate::space::profile::claims_mobile) {
        return false;
    }
    let read = |v: &serde_json::Value, block: &str| {
        v.get(block)?.get("platform_version")?.as_str().filter(|s| !s.is_empty()).map(String::from)
    };
    // The engine reads client_hints over navigator.
    let current = read(cfg, "client_hints").or_else(|| read(cfg, "navigator"));
    if current.as_deref().is_none_or(is_android_release) {
        return false;
    }
    let release = |t: &serde_json::Value| read(t, "client_hints").filter(|v| is_android_release(v));
    let model = cfg.pointer("/client_hints/model").and_then(|v| v.as_str()).filter(|m| !m.is_empty());
    // Two templates of one model can differ: the newest release, so the pick does not hang on order.
    let by_model = || {
        lib.values()
            .filter(|t| model.is_some() && t.pointer("/client_hints/model").and_then(|v| v.as_str()) == model)
            .filter_map(release)
            .max_by_key(|v| v.split('.').next().and_then(|m| m.parse::<u32>().ok()))
    };
    let Some(want) = src.and_then(release).or_else(by_model) else { return false };
    for block in ["client_hints", "navigator"] {
        if read(cfg, block).is_some_and(|v| !is_android_release(&v)) {
            cfg[block]["platform_version"] = want.clone().into();
        }
    }
    true
}

#[cfg(test)]
mod adopt_tests {
    use serde_json::json;

    /// The rule the copy must keep: a profile answers to a library entry by id,
    /// and a fingerprint the operator brought in themselves answers to nothing.
    fn pick<'a>(
        cfg: &serde_json::Value,
        lib: &'a std::collections::HashMap<String, serde_json::Value>,
    ) -> Option<&'a serde_json::Value> {
        cfg.pointer("/_meta/gpu_preset_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.get("name").and_then(|v| v.as_str()))
            .and_then(|k| lib.get(k))
    }

    #[test]
    fn adopt_raises_a_desktop_claim_under_four_cores_and_leaves_phones() {
        let lib = std::collections::HashMap::new();
        let mut desk = json!({ "navigator": { "platform": "Windows", "hardware_concurrency": 2 } });
        assert!(super::adopt_value(&mut desk, &lib));
        assert_eq!(desk["navigator"]["hardware_concurrency"], 4);
        assert!(!super::adopt_value(&mut desk, &lib));
        let mut phone = json!({ "navigator": { "platform": "Android", "hardware_concurrency": 2, "user_agent": "Mozilla/5.0 (Linux; Android 10; K)" }, "client_hints": { "mobile": true } });
        super::adopt_value(&mut phone, &lib);
        assert_eq!(phone["navigator"]["hardware_concurrency"], 2);
    }

    #[test]
    fn adopt_moves_an_air15_laptop_to_its_battery_screen_and_extensions() {
        let mut lib = std::collections::HashMap::new();
        let r = "ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)";
        lib.insert("mac-m3-air15".to_string(), json!({
            "screen": {"width": 1710, "height": 1112, "avail_width": 1710, "avail_height": 1075},
            "battery": {"laptop": true},
            "webgl": {"renderer": r, "extensions_v2": ["EXT_a", "WEBGL_shader_pixel_local_storage"],
                      "parameters": {"0x0D33": 16384, "0x96E0": 8, "0x96E1": 8}}}));
        let mut p = json!({"name": "Profile 3", "_meta": {"gpu_preset_id": "mac-m3-air15"},
            "screen": {"width": 1680, "height": 1050, "avail_width": 1680, "avail_height": 1013},
            "window": {"outer_width": 1680, "outer_height": 1012, "inner_width": 1680, "inner_height": 925},
            "battery": {"charging": true, "level": 1, "charging_time": 0, "discharging_time": "Infinity"},
            "webgl": {"renderer": r, "extensions_v2": ["EXT_a"], "parameters": {"0x0D33": 8192}}});
        assert!(super::adopt_value(&mut p, &lib));
        assert_eq!(p["battery"], json!({"laptop": true}));
        assert_eq!((p["screen"]["width"].clone(), p["screen"]["avail_height"].clone()), (json!(1710), json!(1075)));
        assert_eq!((p["window"]["outer_height"].clone(), p["window"]["inner_height"].clone()), (json!(1074), json!(987)));
        assert_eq!(p["webgl"]["extensions_v2"], json!(["EXT_a", "WEBGL_shader_pixel_local_storage"]));
        // New limits come in; a value the profile already has stays.
        assert_eq!(p["webgl"]["parameters"], json!({"0x0D33": 8192, "0x96E0": 8, "0x96E1": 8}));
        assert!(!super::adopt_value(&mut p, &lib), "once");
        let mut host = json!({"_meta": {"gpu_preset_id": "mac-m3-air15"}, "webgl": {"renderer": r, "parameters": {}}});
        super::adopt_value(&mut host, &lib);
        assert_eq!(host["webgl"]["parameters"], json!({}), "an empty table means the host's values");
        // A battery the operator set, a desktop template, and another GPU stay as they are.
        let mut own = json!({"_meta": {"gpu_preset_id": "mac-m3-air15"}, "battery": {"charging": false, "level": 0.4},
            "webgl": {"renderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)", "extensions_v2": ["EXT_a"]}});
        assert!(!super::adopt_value(&mut own, &lib));
        lib.insert("mac-m3-imac24".to_string(), json!({"battery": {"charging": true, "level": 1, "charging_time": 0}}));
        let mut desk = json!({"_meta": {"gpu_preset_id": "mac-m3-imac24"},
            "battery": {"charging": true, "level": 1, "charging_time": 0, "discharging_time": "Infinity"}});
        assert!(!super::adopt_value(&mut desk, &lib));
    }

    #[test]
    fn adopt_matches_by_preset_id_then_name() {
        let mut lib = std::collections::HashMap::new();
        lib.insert("android-oppo-a6-5g".to_string(), json!({"fonts": [["sans-serif"]]}));
        let renamed = json!({"name": "shop 4", "_meta": {"gpu_preset_id": "android-oppo-a6-5g"}});
        assert!(pick(&renamed, &lib).is_some(), "a renamed profile still matches by id");
        let by_name = json!({"name": "android-oppo-a6-5g"});
        assert!(pick(&by_name, &lib).is_some(), "an older profile matches by name");
    }

    #[test]
    fn adopt_takes_subgroup_sizes_only_for_the_same_gpu() {
        let mut lib = std::collections::HashMap::new();
        lib.insert("win-rtx3060".to_string(), json!({"webgpu": {"vendor": "nvidia", "architecture": "ampere",
            "features": ["shader-f16"], "subgroupMinSize": 32, "subgroupMaxSize": 32}}));
        lib.insert("android-x".to_string(), json!({"webgpu": {"vendor": "arm", "architecture": "valhall",
            "features": ["shader-f16"], "subgroupMinSize": null, "subgroupMaxSize": null}}));
        let mut same = json!({"name": "win-rtx3060", "webgpu": {"vendor": "nvidia", "architecture": "ampere", "features": ["shader-f16"]}});
        assert!(super::adopt_value(&mut same, &lib));
        assert_eq!((same["webgpu"]["subgroupMinSize"].clone(), same["webgpu"]["subgroupMaxSize"].clone()), (json!(32), json!(32)));
        assert!(!super::adopt_value(&mut same, &lib), "once");
        // A pre-157 capture (D3D12 max 128) and a stored null both give way to the template.
        let mut stale = json!({"name": "win-rtx3060", "webgpu": {"vendor": "nvidia", "architecture": "ampere",
            "features": ["shader-f16"], "subgroupMinSize": 32, "subgroupMaxSize": 128}});
        assert!(super::adopt_value(&mut stale, &lib));
        assert_eq!(stale["webgpu"]["subgroupMaxSize"], json!(32));
        let mut stored_null = json!({"name": "win-rtx3060", "webgpu": {"vendor": "nvidia", "architecture": "ampere",
            "features": ["shader-f16"], "subgroupMinSize": null, "subgroupMaxSize": null}});
        assert!(super::adopt_value(&mut stored_null, &lib));
        assert_eq!(stored_null["webgpu"]["subgroupMinSize"], json!(32));
        let mut changed_gpu = json!({"name": "win-rtx3060", "webgpu": {"vendor": "amd", "architecture": "rdna-2", "features": ["shader-f16"]}});
        assert!(!super::adopt_value(&mut changed_gpu, &lib));
        let mut null_src = json!({"name": "android-x", "webgpu": {"vendor": "arm", "architecture": "valhall", "features": ["shader-f16"]}});
        assert!(!super::adopt_value(&mut null_src, &lib));
    }

    #[test]
    fn adopt_leaves_a_profile_with_no_library_entry_alone() {
        let lib = std::collections::HashMap::new();
        let own = json!({"name": "my own capture", "_meta": {"gpu_preset_id": ""}});
        assert!(pick(&own, &lib).is_none());
    }

    const LINUX_UA: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

    #[test]
    fn adopt_moves_a_linux_profile_from_vulkan_to_glx() {
        let glx = "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)";
        let vk = "ANGLE (Intel, Vulkan 1.3.246 (Intel(R) UHD Graphics 620 (KBL GT2) (0x00005917)), Intel open-source Mesa driver)";
        let navi = "ANGLE (AMD, AMD Radeon RX 6800 (radeonsi navi21 LLVM 20.1.2), OpenGL 4.6)";
        let mut lib = std::collections::HashMap::new();
        lib.insert("linux-uhd620".to_string(), json!({"notes": glx, "navigator": {"platform_value": "Linux x86_64", "max_touch_points": 0},
            "webgl": {"vendor": "Google Inc. (Intel)", "renderer": glx, "extensions": ["EXT_new"], "extensions_v2": ["EXT_new2"], "parameters": {"0x0D33": 16384}}}));
        lib.insert("linux-navi21".to_string(), json!({"notes": navi, "navigator": {"platform_value": "Linux x86_64", "max_touch_points": 0},
            "webgl": {"vendor": "Google Inc. (AMD)", "renderer": navi, "extensions": ["EXT_amd"], "parameters": {"0x0D33": 16384}}}));
        let old = |id: &str, r: &str, notes: &str| json!({"name": "Profile 7", "notes": notes, "_meta": {"gpu_preset_id": id},
            "navigator": {"user_agent": LINUX_UA, "platform_value": "Linux armv81", "max_touch_points": 5},
            "webgl": {"vendor": "Google Inc. (Intel)", "renderer": r, "extensions": ["EXT_old"], "extensions_v2": ["EXT_old2"], "parameters": {"0x0D33": 8192}, "own_key": 1}});

        let mut p = old("linux-uhd620", vk, vk);
        assert!(super::adopt_value(&mut p, &lib));
        assert_eq!(p["webgl"], json!({"vendor": "Google Inc. (Intel)", "renderer": glx, "extensions": ["EXT_new"], "extensions_v2": ["EXT_new2"], "parameters": {"0x0D33": 16384}, "own_key": 1}));
        assert_eq!(p["notes"], glx);
        assert_eq!(p["navigator"]["platform_value"], "Linux armv81", "only a retired template moves the machine");
        assert!(!super::adopt_value(&mut p, &lib), "once");

        let mut kept_notes = old("linux-uhd620", vk, "work account");
        super::adopt_value(&mut kept_notes, &lib);
        assert_eq!(kept_notes["notes"], "work account");

        let mut cedar = old("linux-unknown-amdcedardr", "AMD CEDAR (DRM 2.49.0 / 4.9.194-primeos+, LLVM 7.0.0)", "x");
        assert!(super::adopt_value(&mut cedar, &lib));
        assert_eq!(cedar["webgl"]["renderer"], navi);
        assert_eq!(cedar["_meta"]["gpu_preset_id"], "linux-navi21");
        assert_eq!((cedar["navigator"]["platform_value"].clone(), cedar["navigator"]["max_touch_points"].clone()), (json!("Linux x86_64"), json!(0)));
        assert!(!super::adopt_value(&mut cedar, &lib), "once");

        // An operator's own GLX capture, a host-own list, and a non-Linux profile stay as they are.
        let mut own = old("linux-uhd620", "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL ES 3.2)", "x");
        assert!(!super::adopt_value(&mut own, &lib));
        let mut host = old("linux-uhd620", vk, "x");
        host["webgl"]["extensions"] = json!([]);
        super::adopt_value(&mut host, &lib);
        assert_eq!((host["webgl"]["extensions"].clone(), host["webgl"]["renderer"].clone()), (json!([]), json!(glx)));
        let mut win = old("linux-uhd620", vk, "x");
        win["navigator"]["user_agent"] = json!("Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
        assert!(!super::adopt_value(&mut win, &lib));
    }

    const PHONE_UA: &str = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";

    /// #131: Chrome on Android has no WebGL backend but ANGLE, so bare driver strings move to its form.
    #[test]
    fn adopt_puts_a_phones_bare_webgl_into_the_angle_form() {
        let lib = std::collections::HashMap::new();
        let phone = |vendor: &str, renderer: &str| json!({"navigator": {"user_agent": PHONE_UA},
            "webgl": {"vendor_masked": "WebKit", "renderer_masked": "WebKit WebGL", "vendor": vendor, "renderer": renderer}});
        let mut q = phone("Qualcomm", "Adreno (TM) 619");
        assert!(super::adopt_value(&mut q, &lib));
        assert_eq!(q["webgl"]["vendor"], "Google Inc. (Qualcomm)");
        assert_eq!(q["webgl"]["renderer"], "ANGLE (Qualcomm, Adreno (TM) 619, OpenGL ES 3.2)");
        assert_eq!((q["webgl"]["vendor_masked"].clone(), q["webgl"]["renderer_masked"].clone()), (json!("WebKit"), json!("WebKit WebGL")));
        assert!(!super::adopt_value(&mut q, &lib), "once");
        let mut m = phone("ARM", "Mali-G57 MC2");
        assert!(super::adopt_value(&mut m, &lib));
        assert_eq!(m["webgl"]["vendor"], "Google Inc. (ARM)");
        assert_eq!(m["webgl"]["renderer"], "ANGLE (ARM, Mali-G57 MC2, OpenGL ES 3.2)");
        // Half done: only the renderer moves.
        let mut half = phone("Google Inc. (ARM)", "Mali-G68");
        assert!(super::adopt_value(&mut half, &lib));
        assert_eq!(half["webgl"]["renderer"], "ANGLE (ARM, Mali-G68, OpenGL ES 3.2)");
        // A maker the library has no ANGLE sample of, and a desktop, stay as they are.
        for mut other in [phone("Imagination Technologies", "PowerVR Rogue GE8320"),
                          json!({"navigator": {"user_agent": "Mozilla/5.0 (X11; Linux x86_64)"}, "webgl": {"vendor": "ARM", "renderer": "Mali-G57"}})] {
            let before = other.clone();
            assert!(!super::adopt_value(&mut other, &lib));
            assert_eq!(other, before);
        }
    }

    /// #131: a template pick carried the previous OS's version onto a phone.
    #[test]
    fn adopt_gives_a_phone_its_templates_platform_version() {
        let mut lib = std::collections::HashMap::new();
        lib.insert("android-s24".to_string(), json!({"client_hints": {"model": "SM-S928B", "platform_version": "16.0.0"}}));
        lib.insert("android-a35".to_string(), json!({"client_hints": {"model": "SM-A356E", "platform_version": "16.0.0"}}));
        lib.insert("android-a35-2".to_string(), json!({"client_hints": {"model": "SM-A356E", "platform_version": "15.0.0"}}));
        let phone = |key: &str, model: &str, ch: &str, nav: Option<&str>| {
            let mut p = json!({"_meta": {"gpu_preset_id": key}, "navigator": {"user_agent": PHONE_UA},
                "client_hints": {"mobile": true, "model": model, "platform_version": ch}});
            if let Some(n) = nav {
                p["navigator"]["platform_version"] = json!(n);
            }
            p
        };
        // The template the profile was made from.
        let mut mac = phone("android-s24", "SM-S928B", "15.7.1", Some("15.7.1"));
        assert!(super::adopt_value(&mut mac, &lib));
        assert_eq!((mac["client_hints"]["platform_version"].clone(), mac["navigator"]["platform_version"].clone()), (json!("16.0.0"), json!("16.0.0")));
        assert!(!super::adopt_value(&mut mac, &lib), "once");
        // Its template is gone: one of the same model, the newest when two differ.
        let mut by_model = phone("android-gone", "SM-A356E", "26.1.0", None);
        assert!(super::adopt_value(&mut by_model, &lib));
        assert_eq!(by_model["client_hints"]["platform_version"], "16.0.0");
        assert!(by_model["navigator"].get("platform_version").is_none(), "no key appears where there was none");
        // Neither: left alone. The user agent says "Android 10" on every Chrome 158 phone.
        // So do an Android release, an empty one (the engine's to fill) and a desktop.
        for mut keep in [phone("android-gone", "SM-X000", "26.1.0", None), phone("android-s24", "SM-S928B", "13.0.0", Some("6.8.0")),
                         phone("android-s24", "SM-S928B", "", None),
                         json!({"_meta": {"gpu_preset_id": "android-s24"}, "navigator": {"platform": "macOS", "user_agent": "Mozilla/5.0 (Macintosh)"},
                                "client_hints": {"platform_version": "15.7.1"}})] {
            let before = keep.clone();
            assert!(!super::adopt_value(&mut keep, &lib));
            assert_eq!(keep, before);
        }
    }

    /// The migration's phone fixes reach a profile whose name matches no template.
    #[test]
    fn the_phone_fixes_reach_a_profile_with_no_template() {
        let mut lib = std::collections::HashMap::new();
        lib.insert("android-a13".to_string(), json!({"client_hints": {"model": "SM-A135F", "platform_version": "14.0.0"}}));
        let mut p = json!({"name": "imported", "navigator": {"user_agent": PHONE_UA, "platform_version": "26.1.0"},
            "client_hints": {"model": "SM-A135F"}, "webgl": {"vendor": "ARM", "renderer": "Mali-G52"}});
        assert!(super::adopt_value(&mut p, &lib));
        assert_eq!(p["navigator"]["platform_version"], "14.0.0");
        assert_eq!(p["webgl"]["renderer"], "ANGLE (ARM, Mali-G52, OpenGL ES 3.2)");
        assert!(!super::adopt_value(&mut p, &lib));
    }
}

/// Migrate both the saved profiles AND the fingerprint library (bundled +
/// user-added) to `chromium_version`. Bundled templates are already at the new
/// version after the seed; user-added fingerprints get their UA + client_hints
/// bumped here (their custom fields are preserved).
/// Commit 5.4's applied-record rule, as one decision both migration
/// callers share: the applied migration record advances only when no
/// eligible profile failed. Skips (locked, legacy, invalid) never
/// reach the failure count, so they never block the record.
fn migration_record_advances(failures: usize) -> bool {
    failures == 0
}

/// One full migration pass over the profiles directory. Returns
/// (files changed, failures). The applied migration record may only
/// advance when failures is zero (Commit 5.4).
fn migrate_all_to(chromium_version: &str) -> (usize, usize) {
    let mut n = 0;
    let mut failures = 0;
    if let Ok(d) = crate::store::profiles_dir() {
        let (c, f) = migrate_dir_to(&d, chromium_version);
        n += c;
        failures += f;
        let (c, f) = adopt_library_fields(&d);
        n += c;
        failures += f;
    }
    // The fingerprint library is deliberately absent: donor payloads are
    // never migrated or normalized (Commit 5.3).
    (n, failures)
}

/// A protected profile's config, unlocked for a start, brought to the
/// CURRENT installed engine descriptor — never a stale saved migration
/// target (Commit 5.3). Per class: Normal profiles migrate and adopt;
/// manual overrides realign only the approved hint fields (UA preserved
/// byte-for-byte); legacy and invalid profiles are left exactly as they
/// are. Whether it changed; the caller seals it again.
pub fn migrate_unlocked(cfg: &mut serde_json::Value) -> bool {
    let Some(installed) = engine_version() else { return false };
    match ua_validation::classifier::classify(cfg.get("ua_config")) {
        ua_validation::classifier::UaClass::Normal => {
            let moved = migrate_value(cfg, &installed, None, None, None, None, None);
            let adopted = adopt_value(cfg, &library_by_key());
            moved || adopted
        }
        ua_validation::classifier::UaClass::ManualOverride => {
            migrate_override_hints(cfg, &installed)
        }
        ua_validation::classifier::UaClass::Legacy
        | ua_validation::classifier::UaClass::Invalid => false,
    }
}

/// Raised when `migrate_dir_to` or `adopt_value` learns a new fix, so a launcher update reruns
/// it once even on a manifest it has already applied. 6: laptop battery, Air 15" screen, WebGL
/// extensions the template gained. 7: a phone's WebGL in the ANGLE form, its platform_version an
/// Android release (#131). 9: Linux WebGL in the GLX form Chrome 158 reports, Cedar retired.
const MIGRATION_REV: u32 = 9;

/// What a migration was applied for. Phase 4.3c.6 (Commit 5.2 — migration
/// trust reset): the signature is built ONLY from the installed engine
/// version and `MIGRATION_REV` — the two legitimate migration triggers.
/// Upstream manifest fields (grease, TLS, engine build, per-platform
/// builds) no longer participate: a release announcement upstream must
/// never, by itself, make this launcher rewrite a single profile.
fn migration_signature(target: &str) -> String {
    format!("{target}|m{MIGRATION_REV}")
}

/// Startup hook: migrate saved profiles + the fingerprint library to the
/// INSTALLED engine's version when not already done. Phase 4.3c.6
/// (Commit 5.2 — migration trust reset): the upstream manifest is never
/// consulted here. The only authority is the installed-engine descriptor
/// (the local manifest's installed record, or the on-disk bundle marker);
/// with no installed engine there is no migration and the applied record
/// is left exactly as it was. The compiled-in CHROMIUM_VERSION is a
/// creation-default fallback, never migration authority.
pub async fn ensure_profiles_migrated() {
    let mut local = load_manifest();
    let Some(target) = effective_installed_version(&local) else { return };
    let sig = migration_signature(&target);
    if local.applied_signature.as_deref() == Some(sig.as_str()) {
        return;
    }
    // No upstream extras: grease/TLS/per-platform build values are no
    // longer migration inputs (existing stored fields are preserved by
    // migrate_value, never overwritten from a manifest).
    let (n, failures) = migrate_all_to(&target);
    if n > 0 {
        eprintln!("[runtime] migrated {n} profile file(s) to {sig}");
    }
    if !migration_record_advances(failures) {
        // The applied record must not advance: a later run retries the
        // failed profiles (migration is idempotent for those already
        // done). Locked, legacy and invalid skips are not failures.
        eprintln!(
            "[runtime] migration incomplete: {failures} eligible profile write(s) failed; applied record unchanged"
        );
        return;
    }
    local.applied_target = Some(EngineTarget {
        chromium_version: target.clone(),
        grease_brand: None,
        grease_version: None,
        tls: None,
        android_chromium_version: None,
        desktop_chromium_versions: None,
    });
    local.applied_chromium_version = Some(target);
    local.applied_signature = Some(sig);
    let _ = save_manifest(&local);
}

/// Dotted-numeric comparison. Non-numeric parts compare as 0, which is what
/// makes "2.0.2-rc1" sort with "2.0.2" rather than below every release.
fn version_lt(a: &str, b: &str) -> bool {
    let part = |s: &str| -> Vec<u32> {
        s.split(['.', '-', '+'])
            .map(|p| p.parse::<u32>().unwrap_or(0))
            .collect()
    };
    let (va, vb) = (part(a), part(b));
    for i in 0..va.len().max(vb.len()) {
        let (x, y) = (va.get(i).copied().unwrap_or(0), vb.get(i).copied().unwrap_or(0));
        if x != y {
            return x < y;
        }
    }
    false
}

/// This launcher's own version, as published.
fn launcher_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Whether this launcher is new enough for the engine build the manifest
/// describes.
fn engine_needs_newer_launcher(m: &RemoteManifest) -> bool {
    m.min_launcher_version
        .as_deref()
        .is_some_and(|min| version_lt(launcher_version(), min))
}

/// Whether the published engine differs from the one on disk: Chromium version,
/// `engine_build`, or the archive hash. Any one of them is enough, and an
/// unknown local value is not a mismatch.
fn engine_outdated(local: &Manifest, remote: &RemoteManifest, browser_key: &str) -> bool {
    let version_moved = remote
        .chromium_version
        .as_deref()
        .is_some_and(|rv| effective_installed_version(local).as_deref() != Some(rv));
    let differs = |have: Option<String>, want: Option<&str>| match (have, want) {
        (Some(h), Some(w)) => !h.is_empty() && h != w,
        _ => false,
    };
    let build_moved = differs(installed_engine_build(local), remote.engine_build.as_deref());
    let hash_moved = differs(
        local.browser_etag.clone(),
        remote.archives.get(browser_key).map(|s| s.as_str()),
    );
    version_moved || build_moved || hash_moved
}

#[tauri::command]
pub async fn runtime_status() -> Result<RuntimeStatus, String> {
    let spec = host_spec();
    let layout = host_layout();
    // An update that could not put the previous engine back: tried again here,
    // off the async threads, unless an install (or the start's own try) has it.
    if let (Some(l), Ok(one)) = (layout.clone(), install_lock().try_lock()) {
        let _ = tokio::task::spawn_blocking(move || {
            let _one = one;
            recover_swap(&l);
        })
        .await;
    }
    let installed = binary_path().map(|p| p.exists()).unwrap_or(false);
    let mut m = load_manifest();
    let manifest = fetch_manifest().await;
    let remote = spec
        .as_ref()
        .and_then(|s| manifest.archives.get(&s.browser.key).cloned());
    // Manifest unreachable → everything reads None and we assume up to date.
    let needs_newer_launcher = engine_needs_newer_launcher(&manifest);

    // An engine installed before build stamps has none recorded, and unknown is
    // never a mismatch — so adopt one once, or the first bump never lands.
    if installed && manifest.engine_build.is_some() && installed_engine_build(&m).is_none() {
        let mut adopt = m.clone();
        adopt.installed_engine_build = manifest.engine_build.clone();
        if save_manifest(&adopt).is_ok() {
            m = adopt;
        }
    }

    let update_available = installed
        && !needs_newer_launcher
        && spec
            .as_ref()
            .is_some_and(|s| engine_outdated(&m, &manifest, &s.browser.key));
    // Stamp present AND dir has ≥1 .json (catches user-nuked dir).
    let fingerprints_installed = m.fingerprints_etag.is_some()
        && crate::store::fingerprints_dir()
            .map(|d| {
                fs::read_dir(&d)
                    .map(|it| {
                        it.flatten().any(|e| {
                            e.path().extension().and_then(|s| s.to_str()) == Some("json")
                        })
                    })
                    .unwrap_or(false)
            })
            .unwrap_or(false);
    // A failure matters while its update is still due or nothing is installed.
    let install_error = load_install_error().filter(|_| update_available || !installed);
    let update_staged = update_available
        && layout
            .as_ref()
            .and_then(swap::staged_note)
            .is_some_and(|s| remote.as_deref().is_none_or(|r| r == s.etag));

    Ok(RuntimeStatus {
        installed,
        binary_path: if installed { binary_path().ok() } else { None },
        installed_browser_etag: m.browser_etag,
        remote_browser_etag: remote,
        update_available,
        spec,
        fingerprints_installed,
        needs_newer_launcher,
        min_launcher_version: manifest.min_launcher_version,
        launcher_version: launcher_version().to_string(),
        install_error,
        update_staged,
    })
}

#[tauri::command]
pub async fn runtime_install(window: Window, force: bool) -> Result<RuntimeStatus, String> {
    let spec = host_spec().ok_or("Host platform has no published ShardBrowser engine archive")?;
    let base = runtime_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let layout = swap::Layout::host(base, &spec.browser.key);

    let manifest = fetch_manifest().await;

    // Refused rather than installed: this build could not configure it.
    if engine_needs_newer_launcher(&manifest) {
        return Err(format!(
            "This engine build needs ShardBrowser Launcher {} or newer — you are on {}. Update the launcher first.",
            manifest.min_launcher_version.as_deref().unwrap_or("?"),
            launcher_version(),
        ));
    }

    let one = install_lock().lock().await;
    // The engine as it was, should an earlier update have been cut short, and
    // the record read after that.
    let l = layout.clone();
    let _ = blocking(move || recover_swap(&l)).await;
    let mut local = load_manifest();
    let installed_now = binary_path().map(|p| p.exists()).unwrap_or(false);
    // Manifest unreachable → don't force a re-download.
    let need_browser =
        force || !installed_now || engine_outdated(&local, &manifest, &spec.browser.key);
    if need_browser {
        match install_engine(&window, &spec.browser, &layout, &manifest, force).await {
            Ok(record) => {
                // Saved at once: the engine on disk is the new one, whatever fails next.
                apply_record(&mut local, &record);
                match save_manifest(&local) {
                    Ok(()) => swap::settle(&layout),
                    // The journal keeps it for the next start.
                    Err(e) => eprintln!("[runtime] the engine is in, but its record could not be saved yet: {e}"),
                }
                clear_install_error();
            }
            Err(f) => {
                drop(one);
                return engine_failed(&window, f, &manifest, &spec.browser.key, &layout).await;
            }
        }
    }
    // The previous tree goes in the background, and a staged one nothing needs
    // (not knowable offline); what stays (a Windows lock) is swept at the next start.
    let reachable = manifest.chromium_version.is_some() || !manifest.archives.is_empty();
    let stale = !need_browser && reachable && layout.staging().exists();
    if need_browser || stale {
        let l = layout.clone();
        tauri::async_runtime::spawn(async move {
            let _one = install_lock().lock().await;
            let _ = tokio::task::spawn_blocking(move || {
                if !swap::cleanup(&l, &swap::Ops::real(&l)) {
                    eprintln!("[runtime] an earlier engine could not be removed yet; it goes at the next start");
                }
            })
            .await;
        });
    }
    drop(one);

    // The CDM is no longer fetched here. The engine's own component updater
    // downloads it into the profile's user-data-dir, which is the only place
    // Chromium reads it from: BUNDLE_WIDEVINE_CDM is off in our build, so the
    // copy this used to place inside the bundle was never opened. The launcher
    // now keeps the first one an engine downloads and seeds the rest from it
    // (launch::harvest_widevine), which also means the CDN never has to carry
    // a CDM version again.
    let widevine_etag: Option<String> = local.widevine_etag.clone();

    // Fingerprint seed: overwrites bundled templates, leaves user-added files;
    // skipped when the etag matches. User-added FP get version-migrated below.
    let fp_remote = manifest.archives.get(FINGERPRINTS_ARCHIVE_KEY).map(|s| s.as_str());
    let fp_etag = install_fingerprints(&window, force, local.fingerprints_etag.as_deref(), fp_remote)
        .await
        .map_err(|e| e.to_string())?
        .or(local.fingerprints_etag.clone());

    // Migrate already-created profiles to the engine this install just
    // placed on disk — the installed descriptor, which is the only
    // migration authority (Commit 5.2). The manifest chose what to
    // download; it contributes no migration values: no grease, TLS or
    // per-platform builds. (The fingerprint library is not migrated —
    // Commit 5.3; bundled templates were just re-seeded above, and
    // user-added donors are never normalized.) When no installed
    // descriptor exists, no version-dependent migration runs at all.
    // The applied record advances only when every eligible profile
    // migrated (Commit 5.4); on any failure the previous record is
    // saved back unchanged so a later run retries.
    let target_ver = migration_target(&local);
    let (applied_chromium_version, applied_signature, applied_target) = match &target_ver {
        Some(target) => {
            let sig = migration_signature(target);
            let mut migration_complete = true;
            if local.applied_signature.as_deref() != Some(sig.as_str()) {
                let (n, failures) = migrate_all_to(target);
                if n > 0 {
                    eprintln!("[runtime] migrated {n} profile file(s) to {sig}");
                }
                if !migration_record_advances(failures) {
                    migration_complete = false;
                    eprintln!(
                        "[runtime] migration incomplete: {failures} eligible profile write(s) failed; applied record unchanged"
                    );
                }
            }
            if migration_complete {
                (
                    Some(target.clone()),
                    Some(sig),
                    Some(EngineTarget {
                        chromium_version: target.clone(),
                        grease_brand: None,
                        grease_version: None,
                        tls: None,
                        android_chromium_version: None,
                        desktop_chromium_versions: None,
                    }),
                )
            } else {
                (
                    local.applied_chromium_version.clone(),
                    local.applied_signature.clone(),
                    local.applied_target.clone(),
                )
            }
        }
        // No established installed descriptor: no version-dependent
        // migration runs, and the applied record stays as it was.
        None => (
            local.applied_chromium_version.clone(),
            local.applied_signature.clone(),
            local.applied_target.clone(),
        ),
    };

    save_manifest(&final_manifest(
        &local,
        widevine_etag,
        fp_etag,
        applied_chromium_version,
        applied_signature,
        applied_target,
    ))
    .map_err(|e| e.to_string())?;

    let _ = window.emit("runtime:done", ());
    runtime_status().await
}

/// The install stopped short. With the previous engine still there the window
/// opens on it and the reason rides in the status; with none, it is an error.
async fn engine_failed(
    window: &Window,
    f: swap::Failure,
    manifest: &RemoteManifest,
    key: &str,
    layout: &swap::Layout,
) -> Result<RuntimeStatus, String> {
    let kept = binary_path().is_ok_and(|p| p.exists());
    let err = InstallError {
        stage: f.stage.name().to_string(),
        message: f.message,
        running_browsers: f.browsers,
        starting: f.starting,
        engine_kept: kept,
        target: manifest.archives.get(key).cloned().or_else(|| manifest.chromium_version.clone()),
        at_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64),
    };
    eprintln!("[runtime] engine install stopped at {}: {}", err.stage, err.message);
    save_install_error(&err);
    let etag = manifest.archives.get(key);
    let update_staged = swap::staged_note(layout).is_some_and(|s| etag.is_none_or(|e| *e == s.etag));
    let _ = window.emit("runtime:failed", Failed { err: &err, update_staged });
    if kept {
        runtime_status().await
    } else {
        Err(err.message)
    }
}

/// Runs `f` off the async threads; a step that panicked is a failure.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, swap::Failure> {
    tokio::task::spawn_blocking(f).await.map_err(|e| {
        swap::Failure::new(swap::Stage::Extract, format!("The engine install stopped: {e}"))
    })
}

/// Clears `SWAPPING` however the swap ends.
struct Swapping;

impl Swapping {
    fn on() -> Swapping {
        SWAPPING.store(true, Ordering::SeqCst);
        Swapping
    }
}

impl Drop for Swapping {
    fn drop(&mut self) {
        SWAPPING.store(false, Ordering::SeqCst);
    }
}

/// The engine archive downloaded (or kept from an earlier try), unpacked beside
/// the live engine, checked and swapped in (#122). Nothing installed is touched
/// before the swap, and the swap puts the previous engine back if it fails.
/// The version an install records as the installed engine version: the
/// manifest's declared version, else the staged tree's own marker —
/// never the compiled-in CHROMIUM_VERSION. When neither establishes a
/// version (on Linux there is no on-disk marker, and an unreachable
/// manifest declares none), the record carries None, so
/// `engine_version()` reports the installed engine as unknown instead of
/// manufacturing one. The compiled-in fallback remains only in the
/// legacy validation path (ua_check::engine_major).
fn installed_record_version(
    manifest_version: Option<String>,
    staged_version: Option<String>,
) -> Option<String> {
    manifest_version.or(staged_version)
}

async fn install_engine(
    window: &Window,
    spec: &ArchiveSpec,
    layout: &swap::Layout,
    manifest: &RemoteManifest,
    force: bool,
) -> Result<swap::Record, swap::Failure> {
    let wanted = manifest.archives.get(&spec.key).cloned();
    // Kept from an earlier try only while it is what the manifest offers now.
    let fits = move |etag: &str| !force && wanted.as_deref().is_none_or(|w| w == etag);
    // A GPU probe under way finishes first; none starts until this is done.
    let _gate = engine_gate().write().await;
    let l = layout.clone();
    let kept = blocking(move || swap::staged(&l)).await.ok().flatten();
    let staged = match kept.filter(|s| fits(&s.etag)) {
        Some(s) => {
            progress(window, spec, "extract", 0, 0, 100);
            s
        }
        None => {
            // An unfinished or outdated tree goes before the download: its room counts.
            let l = layout.clone();
            blocking(move || swap::drop_staging(&l, &swap::Ops::real(&l))).await??;
            let l = layout.clone();
            let dl = match blocking(move || swap::downloaded(&l)).await.ok().flatten().filter(|d| fits(&d.etag)) {
                Some(d) => d,
                None => download_engine(window, spec, layout).await?,
            };
            progress(window, spec, "extract", dl.size, dl.size, 100);
            let l = layout.clone();
            blocking(move || swap::stage(&l, &dl, &swap::Ops::real(&l))).await??
        }
    };
    // The manifest's version, as profiles are migrated to it; the tree's own
    // marker when the manifest cannot be read.
    let record = swap::Record {
        etag: staged.etag.clone(),
        version: installed_record_version(manifest.chromium_version.clone(), staged.version),
        build: manifest.engine_build.clone(),
    };
    // Launches are refused while the folder moves; one under way refuses the swap.
    let _swapping = Swapping::on();
    let (l, r) = (layout.clone(), record.clone());
    blocking(move || swap::swap(&l, &swap::Ops::real(&l), &r)).await??;
    Ok(record)
}

/// Streams the engine archive into `<key>.part` and keeps it as the download.
/// Refused before a byte is written when the disk cannot hold it unpacked too.
async fn download_engine(
    window: &Window,
    spec: &ArchiveSpec,
    layout: &swap::Layout,
) -> Result<swap::Downloaded, swap::Failure> {
    swap::drop_download(layout);
    let ops = swap::Ops::real(layout);
    let room = |total: u64| {
        let need = total.saturating_mul(1 + swap::UNPACK_GUESS).saturating_add(swap::SPACE_MARGIN);
        swap::room(&ops, &layout.base, need)
    };
    let etag = match fetch(window, spec, &layout.part(), room).await {
        Ok(etag) => etag,
        Err(e) => {
            let _ = fs::remove_file(layout.part());
            return Err(match e.downcast::<swap::Failure>() {
                Ok(f) => f,
                Err(e) => swap::Failure::new(
                    swap::Stage::Download,
                    format!("Downloading the engine failed ({e:#}). The engine you have was not touched."),
                ),
            });
        }
    };
    swap::keep_download(layout, &etag).map_err(|e| {
        swap::Failure::new(swap::Stage::Download, format!("Could not keep the downloaded engine: {e}"))
    })
}

fn progress(window: &Window, spec: &ArchiveSpec, phase: &str, received: u64, total: u64, percent: u64) {
    let _ = window.emit(
        "runtime:progress",
        serde_json::json!({
            "label": spec.label,
            "phase": phase,
            "received": received,
            "total": total,
            "percent": percent,
        }),
    );
}

/// Download + seed fingerprint library. Bundled templates are always
/// overwritten (so version bumps propagate); user-added files are left in place.
async fn install_fingerprints(
    window: &Window,
    force: bool,
    local_etag: Option<&str>,
    remote_etag: Option<&str>,
) -> Result<Option<String>> {
    if !force {
        if let (Some(local), Some(remote)) = (local_etag, remote_etag) {
            if local == remote {
                return Ok(None);
            }
        }
    }

    let dir = crate::store::fingerprints_dir()?;
    let spec = ArchiveSpec {
        key: FINGERPRINTS_ARCHIVE_KEY.into(),
        label: "Fingerprint library".into(),
    };
    // Stage outside fingerprints_dir to keep the zip wrapper dir out of the library.
    let staging = dir.join(".staging");
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging)?;
    let zip = staging.join(format!("{}.part", spec.key));
    let etag = fetch(window, &spec, &zip, |_| Ok(())).await?;
    progress(window, &spec, "extract", 0, 0, 100);
    let (z, s) = (zip.clone(), staging.clone());
    tokio::task::spawn_blocking(move || swap::unzip(&z, &s)).await??;
    let _ = fs::remove_file(&zip);

    let src = staging.join(FINGERPRINTS_TOP_DIR);
    let walk = if src.exists() { src } else { staging.clone() };
    let mut added = 0;
    let mut overwritten = 0;
    for ent in fs::read_dir(&walk)? {
        let ent = ent?;
        let p = ent.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        // Always overwrite bundled templates so engine-version bumps reach
        // existing libraries. User-added fingerprints (names not in the bundle)
        // are never iterated here, so they stay untouched.
        let dst = dir.join(p.file_name().unwrap());
        let existed = dst.exists();
        fs::copy(&p, &dst)?;
        if existed { overwritten += 1; } else { added += 1; }
    }
    // A retired bundled template would still be offered for new profiles.
    for (old, _) in RETIRED_TEMPLATES {
        let _ = fs::remove_file(dir.join(format!("{old}.json")));
    }
    let _ = fs::remove_dir_all(&staging);
    eprintln!("[runtime] fingerprints sync: added={added} overwritten={overwritten}");
    Ok(Some(etag))
}

/// Streams `spec` into `part`, emitting `runtime:progress`. `room` vets the
/// size the server announces before a byte is written. Returns the etag.
async fn fetch(
    window: &Window,
    spec: &ArchiveSpec,
    part: &Path,
    room: impl Fn(u64) -> Result<(), swap::Failure>,
) -> Result<String> {
    let url = format!("{PUB_BASE}/{}", spec.key);
    let mut resp = reqwest::Client::new().get(&url).send().await?.error_for_status()?;
    let total = resp.content_length().unwrap_or(0);
    if total > 0 {
        room(total)?;
    }
    let etag = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim_matches('"').to_string())
        .unwrap_or_default();

    let mut out = tokio::fs::File::create(part).await?;
    let mut received: u64 = 0;
    let mut last_pct: u64 = u64::MAX;
    while let Some(chunk) = resp.chunk().await? {
        out.write_all(&chunk).await?;
        received += chunk.len() as u64;
        // Emit once per integer percent.
        let pct = if total > 0 { received * 100 / total } else { 0 };
        if pct != last_pct {
            last_pct = pct;
            progress(window, spec, "download", received, total, pct);
        }
    }
    out.flush().await?;
    out.sync_all().await?;
    // A connection cut mid-body still ends as a 200: the announced length says so.
    if total > 0 && received != total {
        anyhow::bail!("the download stopped at {received} of {total} bytes");
    }
    Ok(etag)
}

/// First-4-bytes magic check; matches ELF + every Mach-O flavour.
#[cfg(unix)]
fn fix_unix_exec_bits(root: &Path) {
    use std::io::Read;
    use std::os::unix::fs::PermissionsExt;
    const MAGIC: &[[u8; 4]] = &[
        [0x7f, b'E', b'L', b'F'],                              // ELF
        [0xfe, 0xed, 0xfa, 0xcf], [0xcf, 0xfa, 0xed, 0xfe],   // Mach-O 64 BE/LE
        [0xfe, 0xed, 0xfa, 0xce], [0xce, 0xfa, 0xed, 0xfe],   // Mach-O 32 BE/LE
        [0xca, 0xfe, 0xba, 0xbe], [0xbe, 0xba, 0xfe, 0xca],   // Mach-O universal
    ];
    fn walk(dir: &Path, magic: &[[u8; 4]]) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for ent in entries.flatten() {
            let p = ent.path();
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_symlink() { continue; }
            if ft.is_dir() { walk(&p, magic); continue; }
            if !ft.is_file() { continue; }
            let mut head = [0u8; 4];
            let Ok(mut f) = fs::File::open(&p) else { continue };
            if f.read_exact(&mut head).is_err() { continue; }
            if !magic.iter().any(|m| *m == head) { continue; }
            if let Ok(meta) = fs::metadata(&p) {
                let mut perm = meta.permissions();
                perm.set_mode(perm.mode() | 0o111);
                let _ = fs::set_permissions(&p, perm);
            }
        }
    }
    walk(root, MAGIC);
}

// ---- launcher self-update check ----

#[derive(Serialize, Clone, Debug)]
pub struct LauncherVersionInfo {
    pub current: String,
    pub latest: Option<String>,
    pub update_available: bool,
    pub release_url: Option<String>,
}

fn norm_ver(v: &str) -> &str {
    v.strip_prefix('v').unwrap_or(v)
}

/// Best-effort SemVer compare, lex fallback per component.
fn is_newer(latest: &str, current: &str) -> bool {
    let a: Vec<_> = norm_ver(latest).split('.').collect();
    let b: Vec<_> = norm_ver(current).split('.').collect();
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or("0");
        let y = b.get(i).copied().unwrap_or("0");
        match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(xn), Ok(yn)) => {
                if xn != yn { return xn > yn; }
            }
            _ => {
                if x != y { return x > y; }
            }
        }
    }
    false
}

#[tauri::command]
pub async fn launcher_update_check(app: tauri::AppHandle) -> Result<LauncherVersionInfo, String> {
    let current = app.package_info().version.to_string();

    let url = format!("https://api.github.com/repos/{LAUNCHER_RELEASE_REPO}/releases/latest");
    let client = match reqwest::Client::builder()
        .user_agent(format!("shardx-launcher/{current}"))
        .build()
    {
        Ok(c) => c,
        Err(e) => return Ok(LauncherVersionInfo {
            current, latest: None, update_available: false, release_url: None,
        }).map_err(|_: String| e.to_string()),
    };

    let resp = client
        .get(&url)
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await;
    let Ok(resp) = resp else {
        return Ok(LauncherVersionInfo {
            current, latest: None, update_available: false, release_url: None,
        });
    };
    if !resp.status().is_success() {
        // 404/403 etc → report unknown rather than scare the user.
        return Ok(LauncherVersionInfo {
            current, latest: None, update_available: false, release_url: None,
        });
    }
    let body: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return Ok(LauncherVersionInfo {
            current, latest: None, update_available: false, release_url: None,
        }),
    };
    let latest = body.get("tag_name").and_then(|v| v.as_str()).map(String::from);
    let release_url = body.get("html_url").and_then(|v| v.as_str()).map(String::from);
    let update_available = match &latest {
        Some(l) => is_newer(l, &current),
        None => false,
    };
    Ok(LauncherVersionInfo { current, latest, update_available, release_url })
}
