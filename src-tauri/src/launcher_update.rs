//! The launcher updating itself (#161), rebuilt in Stage 6B around the
//! Tauri updater plugin 2.14: check in the background, download silently,
//! verify, stage the package durably (`update_staging`), and install
//! only when the person explicitly says so — never automatically, never
//! on quit.
//!
//! Trust shape: the plugin is the only downloader and the only
//! verifier. Trust configuration (endpoint, production public key)
//! comes solely from `tauri.conf.json` via `app.updater()`; neither the
//! frontend nor this module can supply paths, keys or endpoints. A
//! staged package is installed only through an update rebuilt with
//! `Updater::restore_update` from the staged release metadata, which
//! forces signed-version authentication, and the exact bytes that pass
//! `Update::verify` are the bytes handed to `Update::install` (which
//! verifies them again internally). Only an installed copy updates
//! itself: the portable .exe carries no bundle type and is offered the
//! release page instead (`installable: false`), as is any copy whose
//! release has no `latest.json`.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};
use tokio::sync::Mutex as AsyncMutex;

use crate::update_staging::{cmp_version, Staging, MAX_PACKAGE_BYTES};
use std::cmp::Ordering as CmpOrdering;

/// How long a background check may take before it counts as offline.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a package download may take in total. The size bound is
/// enforced separately, per chunk, in the download itself.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20 * 60);

/// What the window offers: a version, and whether this copy can install it.
#[derive(Serialize, Clone, Debug)]
pub struct LauncherOffer {
    pub current: String,
    pub version: String,
    pub installable: bool,
    /// The release page, for a copy that cannot install the update itself.
    pub release_url: Option<String>,
    /// The package is downloaded, verified and staged: installing it
    /// needs no network and no second download.
    pub ready: bool,
    /// The person already pressed Later for this version (persisted).
    pub deferred: bool,
}

/// The pipeline's state, for the window (Stage 6B plumbing; the Update
/// Center presents it from 6C).
#[derive(Serialize, Clone, Debug)]
pub struct LauncherUpdateStatus {
    /// idle | downloading | ready | deferred | failed
    pub phase: String,
    pub version: Option<String>,
    pub failure_kind: Option<String>,
}

/// The update the last check (or a staging restore) produced.
static FOUND: Mutex<Option<Update>> = Mutex::new(None);
/// One update operation at a time: a second download or apply while
/// one is in flight is refused, never queued.
static OP: AsyncMutex<()> = AsyncMutex::const_new(());
/// A download is running (status reporting only).
static DOWNLOADING: AtomicBool = AtomicBool::new(false);
/// The final install transition is under way: new profile launches
/// are refused from here to the restart (see `launch.rs`).
static INSTALLING: AtomicBool = AtomicBool::new(false);

/// Why a profile launch is refused while an install is finishing.
pub const INSTALLING_BLOCK: &str = "The launcher is installing an update.";

/// True while `launcher_update_apply` is in its final transition.
pub fn installing() -> bool {
    INSTALLING.load(Ordering::SeqCst)
}

/// Map a plugin error onto the classified failure vocabulary the
/// pipeline records and reports (never the raw error alone).
fn classify(e: &UpdaterError) -> &'static str {
    match e {
        UpdaterError::MissingSignedVersion => "missing-signed-version",
        UpdaterError::SignedVersionMismatch { .. } => "signed-version-mismatch",
        UpdaterError::Minisign(_) | UpdaterError::SignatureUtf8(_) | UpdaterError::Base64(_) => "signature",
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) => "network",
        UpdaterError::Io(_) => "storage",
        _ => "internal",
    }
}

fn failure_message(kind: &str) -> String {
    match kind {
        "network" => "the update server could not be reached".into(),
        "signature" => "the update package failed signature verification".into(),
        "missing-signed-version" => "the update package carries no authenticated version".into(),
        "signed-version-mismatch" => "the update package was signed for a different version".into(),
        "integrity" => "the staged update package failed its integrity check".into(),
        "storage" => "the update package could not be stored on this computer".into(),
        "too-large" => "the update package exceeds the accepted size limit".into(),
        _ => "the update failed for an internal reason".into(),
    }
}

/// This copy can replace itself: a release build that came in a bundle.
fn installable() -> bool {
    !cfg!(debug_assertions) && tauri::utils::platform::bundle_type().is_some()
}

/// Rebuild the staged update from its recorded release metadata.
/// `Ok(None)` when the staged release is no longer an update for the
/// running version (the plugin applies the same strictly-newer
/// comparator as a live check, so cached metadata cannot authorize a
/// downgrade or a reinstall of the running version).
fn restore_staged(app: &AppHandle, staging: &Staging) -> Result<Option<Update>, String> {
    let Some(staged) = staging.state.staged.as_ref() else {
        return Ok(None);
    };
    let updater = app.updater().map_err(|e| e.to_string())?;
    updater.restore_update(staged.raw_json.clone()).map_err(|e| e.to_string())
}

/// The signature half of revalidation: staged bytes against the given
/// update's signature and the production key, via the plugin.
fn revalidate(staging: &Staging, update: &Update) -> Result<Vec<u8>, &'static str> {
    let bytes = staging.read_verified().map_err(|_| "integrity")?;
    update.verify(&bytes).map_err(|e| classify(&e))?;
    Ok(bytes)
}

/// Drop the staged package after a failed revalidation and remember
/// why, so the failure is reported honestly instead of the package
/// being offered again.
fn discard_failed(staging: &mut Staging, kind: &str, version: &str) {
    let _ = staging.discard();
    let _ = staging.record_failure(kind, Some(version));
}

#[tauri::command]
pub async fn launcher_update_offer(app: AppHandle) -> Result<Option<LauncherOffer>, String> {
    let current = app.package_info().version.to_string();
    if !installable() {
        return fallback_offer(app).await;
    }
    let mut staging = Staging::open()?;
    // While a download or install holds the operation lock, staging is
    // left exactly as it is; the offer below still answers from the
    // live check.
    let busy = OP.try_lock().is_err();
    let updater = app.updater().map_err(|e| e.to_string())?;
    let check = tokio::time::timeout(CHECK_TIMEOUT, updater.check()).await;
    match check {
        Ok(Ok(Some(fresh))) => {
            let version = fresh.version.clone();
            let mut ready = false;
            if !busy {
                if let Some(staged) = staging.state.staged.clone() {
                    match cmp_version(&staged.version, &version) {
                        CmpOrdering::Equal => match revalidate(&staging, &fresh) {
                            Ok(_) => ready = true,
                            Err(kind) => discard_failed(&mut staging, kind, &staged.version),
                        },
                        // Superseded by the fresh offer, or the endpoint
                        // moved backwards past the staged version
                        // (withdrawn): either way the staged package is
                        // not installable under this offer.
                        _ => {
                            let _ = staging.discard();
                        }
                    }
                }
            }
            let deferred = staging.is_deferred(&version);
            *FOUND.lock().unwrap() = Some(fresh);
            Ok(Some(LauncherOffer { current, version, installable: true, release_url: None, ready, deferred }))
        }
        Ok(Ok(None)) => {
            // The endpoint offers nothing newer: a staged package has
            // been withdrawn (or installed by other means).
            if !busy && staging.state.staged.is_some() {
                let _ = staging.discard();
            }
            Ok(None)
        }
        Ok(Err(e)) => {
            eprintln!("[launcher] update check: {}", failure_message(classify(&e)));
            staged_offer(app, current, &mut staging, busy).await
        }
        Err(_) => {
            eprintln!("[launcher] update check: timed out");
            staged_offer(app, current, &mut staging, busy).await
        }
    }
}

/// Offline (or check-failed) path: the staged package may still be
/// offered — and installed — if it revalidates against its own
/// recorded metadata. Otherwise the portable-style fallback informs.
async fn staged_offer(
    app: AppHandle,
    current: String,
    staging: &mut Staging,
    busy: bool,
) -> Result<Option<LauncherOffer>, String> {
    if !busy {
        if let Some(staged) = staging.state.staged.clone() {
            if cmp_version(&staged.version, &current) == CmpOrdering::Greater {
                match restore_staged(&app, staging) {
                    Ok(Some(restored)) => match revalidate(staging, &restored) {
                        Ok(_) => {
                            let version = staged.version.clone();
                            let deferred = staging.is_deferred(&version);
                            *FOUND.lock().unwrap() = Some(restored);
                            return Ok(Some(LauncherOffer {
                                current,
                                version,
                                installable: true,
                                release_url: None,
                                ready: true,
                                deferred,
                            }));
                        }
                        Err(kind) => discard_failed(staging, kind, &staged.version),
                    },
                    // No longer an update, or the metadata is unusable:
                    // the staged package cannot be trusted forward.
                    _ => {
                        let _ = staging.discard();
                    }
                }
            } else {
                // Staged version is not newer than the running one:
                // already installed or stale.
                let _ = staging.discard();
            }
        }
    }
    fallback_offer(app).await
}

/// The GitHub-API inform-only path (portable copies, and the plugin
/// path's failure fallback): it can name a release but never install.
async fn fallback_offer(app: AppHandle) -> Result<Option<LauncherOffer>, String> {
    let info = crate::runtime::launcher_update_check(app).await?;
    Ok(match (info.update_available, info.latest) {
        (true, Some(latest)) => Some(LauncherOffer {
            current: info.current,
            version: latest.trim_start_matches('v').to_string(),
            installable: false,
            release_url: info.release_url,
            ready: false,
            deferred: false,
        }),
        _ => None,
    })
}

#[derive(Serialize, Clone)]
struct Progress {
    received: u64,
    total: Option<u64>,
}

/// Downloads the found update (silently, in the background) and stages
/// the verified package durably. Progress goes to the window as
/// `launcher-update://progress`. A package already staged and valid
/// for the same version makes this a no-op; a staged package that
/// fails revalidation is discarded and downloaded fresh.
#[tauri::command]
pub async fn launcher_update_download(app: AppHandle) -> Result<String, String> {
    if !installable() {
        return Err("This copy cannot update itself".into());
    }
    let _op = OP.try_lock().map_err(|_| "Another update operation is in progress".to_string())?;
    let update = FOUND.lock().unwrap().clone().ok_or("No update was found to download")?;
    let mut staging = Staging::open()?;
    if let Some(staged) = staging.state.staged.clone() {
        if staged.version == update.version {
            match revalidate(&staging, &update) {
                Ok(_) => return Ok(update.version),
                Err(_) => {
                    let _ = staging.discard();
                }
            }
        }
    }
    DOWNLOADING.store(true, Ordering::SeqCst);
    let outcome = download_bounded(&app, &update).await;
    DOWNLOADING.store(false, Ordering::SeqCst);
    let bytes = match outcome {
        Ok(bytes) => bytes,
        Err(kind) => {
            let _ = staging.record_failure(kind, Some(&update.version));
            return Err(format!("Launcher update: {}", failure_message(kind)));
        }
    };
    // The plugin verified these bytes inside `download()`; stage them
    // durably (the previous staged package survives until the new one
    // is fully promoted — see `update_staging`).
    if staging.stage(&update.version, update.raw_json.clone(), &bytes).is_err() {
        let _ = staging.record_failure("storage", Some(&update.version));
        return Err(format!("Launcher update: {}", failure_message("storage")));
    }
    Ok(update.version)
}

/// `Update::download` with the pipeline's resource bounds enforced:
/// the announced size is checked on the first chunk, the cumulative
/// received count on every chunk, and breaching either aborts the
/// transfer (the future is dropped) instead of discovering the fact
/// after an unbounded in-memory download. A total timeout applies on
/// top. Errors come back as classified failure kinds.
async fn download_bounded(app: &AppHandle, update: &Update) -> Result<Vec<u8>, &'static str> {
    let trip = Arc::new(tokio::sync::Notify::new());
    let trip_cb = trip.clone();
    let received = Arc::new(AtomicU64::new(0));
    let received_cb = received.clone();
    let app_cb = app.clone();
    let download = update.download(
        move |chunk, total| {
            let now = received_cb.fetch_add(chunk as u64, Ordering::SeqCst) + chunk as u64;
            if total.map_or(false, |t| t > MAX_PACKAGE_BYTES) || now > MAX_PACKAGE_BYTES {
                trip_cb.notify_one();
            }
            let _ = app_cb.emit(
                "launcher-update://progress",
                Progress { received: now, total },
            );
        },
        || {},
    );
    tokio::select! {
        result = download => result.map_err(|e| classify(&e)),
        _ = trip.notified() => Err("too-large"),
        _ = tokio::time::sleep(DOWNLOAD_TIMEOUT) => Err("network"),
    }
}

/// Installs the staged package for exactly the version the person
/// approved, and starts the new version. Refuses while another
/// operation or a data reset is active, when the staged package is
/// missing, changed, or no longer valid, and when the requested
/// version differs from the staged one. The window has stopped the
/// running profiles and asked about unsaved changes; this closes what
/// quitting closes (team and synced profiles, protected profiles'
/// data). On Windows the installer takes over and ends this process
/// itself.
#[tauri::command]
pub async fn launcher_update_apply(app: AppHandle, version: String) -> Result<(), String> {
    if crate::reset::active() {
        return Err(crate::reset::WAIT.to_string());
    }
    if !installable() {
        return Err("This copy cannot update itself".into());
    }
    let _op = OP.try_lock().map_err(|_| "Another update operation is in progress".to_string())?;
    let mut staging = Staging::open()?;
    let staged = staging
        .state
        .staged
        .clone()
        .ok_or("The update is not downloaded yet")?;
    if staged.version != version {
        return Err("The update changed since it was offered. Check for updates again.".into());
    }
    // Revalidate at the boundary, from the recorded metadata: the
    // restored update re-binds the production trust configuration and
    // forces signed-version authentication.
    let restored = restore_staged(&app, &staging)?
        .ok_or("The update is no longer available. Check for updates again.")?;
    if restored.version != version {
        let _ = staging.discard();
        return Err("The update changed since it was offered. Check for updates again.".into());
    }
    let bytes = match staging.read_verified() {
        Ok(bytes) => bytes,
        Err(_) => {
            discard_failed(&mut staging, "integrity", &version);
            return Err(format!("Launcher update: {}", failure_message("integrity")));
        }
    };
    if let Err(e) = restored.verify(&bytes) {
        let kind = classify(&e);
        discard_failed(&mut staging, kind, &version);
        return Err(format!("Launcher update: {}", failure_message(kind)));
    }
    // The final transition: no new profile launches from here, and
    // what quitting closes is closed before the installer runs.
    INSTALLING.store(true, Ordering::SeqCst);
    crate::space::open::close_all(crate::space::open::QUIT_WAIT).await;
    crate::space::profile::close_unsealed(crate::space::open::QUIT_WAIT).await;
    match restored.install(&bytes) {
        Ok(()) => {
            // Installed: the staged copy has served its purpose.
            let _ = staging.discard();
            app.restart()
        }
        Err(e) => {
            // The staged bytes are retained, so Try again does not
            // download them twice.
            INSTALLING.store(false, Ordering::SeqCst);
            Err(format!("Launcher update: the installation could not start ({e})"))
        }
    }
}

/// Records Later for a version (persisted in the staging state, so it
/// survives restarts). Purely presentational: it never arms an
/// install on close, on launch, or on any timer.
#[tauri::command]
pub async fn launcher_update_defer(version: String) -> Result<(), String> {
    let mut staging = Staging::open()?;
    let offered = staging.state.staged.as_ref().map(|s| s.version.clone());
    let found = FOUND.lock().unwrap().as_ref().map(|u| u.version.clone());
    if offered.as_deref() != Some(version.as_str()) && found.as_deref() != Some(version.as_str()) {
        return Err("No such update was offered".into());
    }
    staging.defer(&version)
}

/// The pipeline's current state, revalidated on read so what it
/// reports is what an install would find.
#[tauri::command]
pub async fn launcher_update_status(app: AppHandle) -> Result<LauncherUpdateStatus, String> {
    let mut staging = Staging::open()?;
    if DOWNLOADING.load(Ordering::SeqCst) {
        let version = staging
            .state
            .staged
            .as_ref()
            .map(|s| s.version.clone())
            .or_else(|| FOUND.lock().unwrap().as_ref().map(|u| u.version.clone()));
        return Ok(LauncherUpdateStatus { phase: "downloading".into(), version, failure_kind: None });
    }
    if let Some(staged) = staging.state.staged.clone() {
        let version = staged.version.clone();
        // A status read tells the truth: revalidate, and a package
        // that fails is discarded and reported as the failure it is.
        // A package that is simply no longer an update (the running
        // version caught up by other means) is swept silently.
        match restore_staged(&app, &staging) {
            Ok(Some(restored)) => {
                return Ok(match revalidate(&staging, &restored) {
                    Ok(_) => LauncherUpdateStatus {
                        phase: if staging.is_deferred(&version) { "deferred".into() } else { "ready".into() },
                        version: Some(version),
                        failure_kind: None,
                    },
                    Err(kind) => {
                        discard_failed(&mut staging, kind, &version);
                        LauncherUpdateStatus {
                            phase: "failed".into(),
                            version: Some(version),
                            failure_kind: Some(kind.into()),
                        }
                    }
                });
            }
            Ok(None) => {
                let _ = staging.discard();
            }
            Err(_) => {
                discard_failed(&mut staging, "integrity", &version);
                return Ok(LauncherUpdateStatus {
                    phase: "failed".into(),
                    version: Some(version),
                    failure_kind: Some("integrity".into()),
                });
            }
        }
    }
    if let Some(failure) = staging.state.last_failure.clone() {
        return Ok(LauncherUpdateStatus {
            phase: "failed".into(),
            version: failure.version.clone(),
            failure_kind: Some(failure.kind.clone()),
        });
    }
    Ok(LauncherUpdateStatus { phase: "idle".into(), version: None, failure_kind: None })
}
