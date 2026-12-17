//! The launcher updating itself (#161), rebuilt in Stage 6B around the
//! Tauri updater plugin 2.14: check in the background, download silently,
//! verify, stage the package durably (`update_staging`), and install
//! only when the person explicitly says so — never automatically, never
//! on quit.
//!
//! Trust shape: the plugin is the only downloader and the only
//! verifier. Trust configuration (endpoint, production public key,
//! `requireSignedVersion: true` — Stage 6B.1 C1, so authenticated
//! versions are mandatory on the fresh-download path exactly as
//! `restore_update` already forces on the restored path) comes
//! solely from `tauri.conf.json` via `app.updater()`; neither the
//! frontend nor this module can supply paths, keys or endpoints. A
//! staged package is installed only for the exact version the person
//! approved, after a fresh offer reconciliation at the apply
//! boundary (C2: a changed or withdrawn offer stops the install;
//! only genuine network unavailability may fall back to the staged
//! metadata). A newer offer at check time preserves the verified
//! staged package until its replacement is downloaded and verified
//! (6F D3) — preserved, but neither presented as the current ready
//! update nor installable while the newer offer stands. Installation
//! goes through an update rebuilt with `Updater::restore_update` or
//! the fresh check's own update, and
//! the exact bytes that pass `Update::verify` are the bytes handed
//! to `Update::install` (which verifies them again internally).
//! Installation initiation is recorded durably before the installer
//! runs and is only ever confirmed by the new version starting
//! (C6). Only an installed copy updates itself: the portable .exe
//! carries no bundle type and is offered the release page instead
//! (`installable: false`), as is any copy whose release has no
//! `latest.json`.

use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};
use tokio::sync::Mutex as AsyncMutex;

use crate::update_staging::{cmp_version, install_outcome, InstallOutcome, Staging, MAX_PACKAGE_BYTES};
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
    /// idle | downloading | ready | deferred | installing | failed |
    /// install-not-confirmed (an install was initiated but the old
    /// version started again — C6; the staged package is kept for a
    /// retry and success is never claimed for it)
    pub phase: String,
    /// The running version, for the Center's current → available row
    /// (Stage 6D presentation exposure; no pipeline behaviour).
    pub current: String,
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

/// The install transition claim (C3): setting it refuses new profile
/// launches at the launch funnel and at `may_spawn`'s last look, and
/// dropping it — on every abort, cancellation or failure path —
/// releases that refusal. Only a successful install initiation
/// keeps it (the process is restarting into the installer).
struct InstallTransition;

impl InstallTransition {
    fn claim() -> Self {
        INSTALLING.store(true, Ordering::SeqCst);
        InstallTransition
    }

    /// The installer has taken over: the claim stays until the
    /// process ends, so nothing starts in between.
    fn keep(self) {
        std::mem::forget(self);
    }
}

impl Drop for InstallTransition {
    fn drop(&mut self) {
        INSTALLING.store(false, Ordering::SeqCst);
    }
}

/// Why the final transition must not proceed to the installer, given
/// what the guarded closure left behind. Pure, so the guard is
/// pinned by tests.
fn install_blocked(running_profiles: usize, unsealed_profiles: bool) -> Option<&'static str> {
    if running_profiles > 0 {
        Some("A profile is still running. Close it, then try the update again.")
    } else if unsealed_profiles {
        Some("A protected profile has not finished closing. Try the update again in a moment.")
    } else {
        None
    }
}

/// Map a plugin error onto the classified failure vocabulary the
/// pipeline records and reports (never the raw error alone).
fn classify(e: &UpdaterError) -> &'static str {
    match e {
        UpdaterError::MissingSignedVersion => "missing-signed-version",
        UpdaterError::SignedVersionMismatch { .. } => "signed-version-mismatch",
        UpdaterError::Minisign(_) | UpdaterError::SignatureUtf8(_) | UpdaterError::Base64(_) => "signature",
        UpdaterError::Reqwest(_) | UpdaterError::Network(_) => "network",
        // The endpoint answered, but not with a usable release
        // manifest (malformed JSON, no entry for this platform, a
        // non-success status): never a reason to trust cached
        // metadata instead (C2).
        UpdaterError::Serialization(_)
        | UpdaterError::ReleaseNotFound
        | UpdaterError::TargetNotFound(_)
        | UpdaterError::TargetsNotFound(_)
        | UpdaterError::Semver(_) => "metadata",
        UpdaterError::Io(_) => "storage",
        _ => "internal",
    }
}

/// Whether a failed fresh check is genuine network unavailability —
/// the ONLY failure under which the staged metadata may be used
/// instead (C2). A connection that cannot be made or that times out
/// qualifies; an answer that arrived but is malformed, invalid or
/// otherwise unverifiable does not, however it is classified.
fn check_failure_is_offline(e: &UpdaterError) -> bool {
    match e {
        UpdaterError::Reqwest(r) => r.is_connect() || r.is_timeout(),
        _ => false,
    }
}

/// The fresh check's outcome at the apply boundary (C2).
enum FreshCheck<'a> {
    /// The endpoint offers this version now.
    Offered(&'a str),
    /// The endpoint offers nothing newer.
    None,
    /// The endpoint could not be reached at all.
    Offline,
    /// The endpoint answered unusably (classified kind).
    Invalid(&'static str),
}

/// What the apply boundary may do with the approved version.
#[derive(Debug, PartialEq, Eq)]
enum Reconcile {
    /// The approved version is still the offer: reverify and proceed.
    ProceedFresh,
    /// Genuinely offline: the staged metadata may be restored and
    /// revalidated, and only then installed.
    ProceedOffline,
    /// The offer changed (newer, or moved backwards past the
    /// approved version): stop; a changed offer needs its own
    /// download, verification and approval.
    Changed,
    /// Nothing is offered any more: the approved update was
    /// withdrawn; invalidate the pending installation.
    Withdrawn,
    /// The fresh answer cannot be trusted: refuse, preserve the
    /// staged package, and never fall back to cached metadata.
    Refuse(&'static str),
}

fn reconcile(approved: &str, fresh: FreshCheck) -> Reconcile {
    match fresh {
        FreshCheck::Offered(version) if version == approved => Reconcile::ProceedFresh,
        FreshCheck::Offered(_) => Reconcile::Changed,
        FreshCheck::None => Reconcile::Withdrawn,
        FreshCheck::Offline => Reconcile::ProceedOffline,
        FreshCheck::Invalid(kind) => Reconcile::Refuse(kind),
    }
}

/// What a fresh offer means for the package already staged (6F D3).
/// The check-time decision and the apply-time `Changed` decision
/// share it, so the two boundaries can never disagree about whether
/// a verified package survives a changed offer.
#[derive(Debug, PartialEq, Eq)]
enum OfferDecision {
    /// The fresh offer is the staged version: it is still the
    /// current offer (revalidate before calling it ready).
    Current,
    /// The fresh offer is newer: preserve the verified staged
    /// package until the replacement is downloaded and verified —
    /// a failed or interrupted replacement must not destroy it —
    /// but it is not the current ready update and must not install
    /// while the newer offer stands. Preserving is not authorizing.
    Superseded,
    /// The fresh offer moved backwards past the staged version:
    /// that version was withdrawn, so its package is invalidated.
    Withdrawn,
}

fn offer_decision(staged: &str, fresh: &str) -> OfferDecision {
    match cmp_version(staged, fresh) {
        CmpOrdering::Equal => OfferDecision::Current,
        CmpOrdering::Less => OfferDecision::Superseded,
        CmpOrdering::Greater => OfferDecision::Withdrawn,
    }
}

/// The newer version the staged package is known to be superseded
/// by (6F D3): the durable marker, or — when a check ran while an
/// operation held the lock, or the marker could not be persisted —
/// the newer update this process already found. Either source is
/// enough to keep the preserved package from presenting as ready
/// or installing; neither is ever enough to install anything.
fn known_superseded(staging: &Staging) -> Option<String> {
    if let Some(newer) = staging.superseded_version() {
        return Some(newer.to_string());
    }
    let staged = staging.state.staged.as_ref()?;
    let found = FOUND.lock().unwrap().as_ref().map(|u| u.version.clone())?;
    (cmp_version(&staged.version, &found) == CmpOrdering::Less).then_some(found)
}

/// How a revalidated staged package is presented in status (6F D3):
/// `(phase, version, failure_kind)`. A preserved-but-superseded
/// package never reads as the current ready (or deferred) update —
/// the newer offered version is the one named, as available to
/// download, or as the failure its replacement download recorded.
/// The staged version's own deferral does not present while a newer
/// offer stands, and a failure recorded for any other version does
/// not colour the newer offer.
fn staged_status(
    staged_version: &str,
    deferred: bool,
    superseded_by: Option<&str>,
    last_failure: Option<(&str, Option<&str>)>,
) -> (&'static str, String, Option<String>) {
    match superseded_by {
        Some(newer) => match last_failure {
            Some((kind, Some(version))) if version == newer => {
                ("failed", newer.to_string(), Some(kind.to_string()))
            }
            _ => ("idle", newer.to_string(), None),
        },
        None if deferred => ("deferred", staged_version.to_string(), None),
        None => ("ready", staged_version.to_string(), None),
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
        "metadata" => "the update server returned an unusable answer".into(),
        "install" => "the installation could not start".into(),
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

/// Judge a recorded install attempt against the running version
/// (C6) and act on the verdict: confirmed installs clean the
/// staging area up; unconfirmed ones keep the staged package and
/// the attempt record, so the retry is offered honestly and success
/// is never claimed for an installer that merely started.
fn reconcile_install_attempt(staging: &mut Staging, current: &str) -> InstallOutcome {
    let outcome = install_outcome(staging.state.install_attempt.as_ref(), current);
    if outcome == InstallOutcome::Confirmed {
        let _ = staging.discard();
    }
    outcome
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
    if !busy {
        // A confirmed install cleans up after itself here; an
        // unconfirmed one keeps its staged package for the retry.
        reconcile_install_attempt(&mut staging, &current);
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    let check = tokio::time::timeout(CHECK_TIMEOUT, updater.check()).await;
    match check {
        Ok(Ok(Some(fresh))) => {
            let version = fresh.version.clone();
            let mut ready = false;
            if !busy {
                if let Some(staged) = staging.state.staged.clone() {
                    if cmp_version(&staged.version, &current) != CmpOrdering::Greater {
                        // No longer an update for the running version
                        // (installed by other means): swept, as the
                        // offline and status paths already sweep it.
                        let _ = staging.discard();
                    } else {
                        match offer_decision(&staged.version, &version) {
                            OfferDecision::Current => {
                                // The offer is (again) the staged
                                // version: the preserved package is
                                // the current offer once more, ready
                                // only if it still revalidates.
                                let _ = staging.clear_superseded();
                                match revalidate(&staging, &fresh) {
                                    Ok(_) => ready = true,
                                    Err(kind) => discard_failed(&mut staging, kind, &staged.version),
                                }
                            }
                            // 6F D3: a newer offer does not discard
                            // the verified package at check time. It
                            // is preserved until the replacement is
                            // downloaded and verified (`stage()`
                            // replaces it atomically), so a failed
                            // replacement loses nothing. The marker
                            // keeps it from being presented as the
                            // current ready update or installed
                            // while the newer offer stands; this
                            // offer itself reports `ready: false`.
                            OfferDecision::Superseded => {
                                let _ = staging.mark_superseded(&version);
                            }
                            // The endpoint moved backwards past the
                            // staged version: that version was
                            // withdrawn, so its package is
                            // invalidated.
                            OfferDecision::Withdrawn => {
                                let _ = staging.discard();
                            }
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
            // been withdrawn (or installed by other means), and no
            // earlier found update may be downloaded on stale trust.
            if !busy && staging.state.staged.is_some() {
                let _ = staging.discard();
            }
            if !busy {
                *FOUND.lock().unwrap() = None;
            }
            Ok(None)
        }
        Ok(Err(e)) => {
            eprintln!("[launcher] update check: {}", failure_message(classify(&e)));
            // Only genuine network unavailability may fall back to
            // the staged metadata (C2). An answer that arrived but
            // is malformed or invalid informs only; the staged
            // package is preserved, never offered on cached trust.
            if check_failure_is_offline(&e) {
                staged_offer(app, current, &mut staging, busy).await
            } else {
                fallback_offer(app).await
            }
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
/// A package a fresh check already superseded (6F D3) is never
/// offered here: going offline does not un-supersede it, and the
/// preserved package must not install on cached trust while a newer
/// offer is known to stand. It stays preserved for the replacement
/// download, or for the offer returning to its version.
async fn staged_offer(
    app: AppHandle,
    current: String,
    staging: &mut Staging,
    busy: bool,
) -> Result<Option<LauncherOffer>, String> {
    if !busy && known_superseded(staging).is_none() {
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

/// The download size bound, enforced during transfer (C5): the
/// announced size is checked on the first chunk and the cumulative
/// received count on every chunk; breaching either trips the abort
/// immediately, while the transfer is still in flight — the bound
/// is never discovered after an unbounded in-memory download. The
/// production limit is `MAX_PACKAGE_BYTES`; tests inject a reduced
/// one against a controlled local server.
struct Bound {
    limit: u64,
    received: AtomicU64,
    trip: tokio::sync::Notify,
}

impl Bound {
    fn new(limit: u64) -> Arc<Bound> {
        Arc::new(Bound { limit, received: AtomicU64::new(0), trip: tokio::sync::Notify::new() })
    }

    /// Account one chunk (the plugin's callback contract: chunk
    /// length and the announced total, when the server sent one).
    /// Returns the cumulative received count for progress reporting.
    fn on_chunk(&self, chunk: usize, total: Option<u64>) -> u64 {
        let now = self.received.fetch_add(chunk as u64, Ordering::SeqCst) + chunk as u64;
        if total.map_or(false, |t| t > self.limit) || now > self.limit {
            self.trip.notify_one();
        }
        now
    }
}

/// Run a download future under the bound and a total timeout.
/// Tripping the bound (or the timeout) drops the future, which
/// aborts the transfer in flight rather than letting it accumulate.
async fn run_bounded<F>(download: F, bound: Arc<Bound>, timeout: Duration) -> Result<Vec<u8>, &'static str>
where
    F: Future<Output = Result<Vec<u8>, &'static str>>,
{
    tokio::select! {
        result = download => result,
        _ = bound.trip.notified() => Err("too-large"),
        _ = tokio::time::sleep(timeout) => Err("network"),
    }
}

/// `Update::download` with the pipeline's resource bounds enforced
/// (see `Bound`). Errors come back as classified failure kinds.
async fn download_bounded(app: &AppHandle, update: &Update) -> Result<Vec<u8>, &'static str> {
    let bound = Bound::new(MAX_PACKAGE_BYTES);
    let bound_cb = bound.clone();
    let app_cb = app.clone();
    let download = async move {
        update
            .download(
                move |chunk, total| {
                    let now = bound_cb.on_chunk(chunk, total);
                    let _ = app_cb.emit(
                        "launcher-update://progress",
                        Progress { received: now, total },
                    );
                },
                || {},
            )
            .await
            .map_err(|e| classify(&e))
    };
    run_bounded(download, bound, DOWNLOAD_TIMEOUT).await
}

/// The offline apply path's restore (C2), with the 6F D3 guard: a
/// package a fresh check already superseded never installs on
/// cached trust just because the endpoint is now unreachable. The
/// package stays preserved; only a fresh offer returning to its
/// version, or the replacement staging, makes an install possible.
fn restore_for_apply(app: &AppHandle, staging: &Staging) -> Result<Update, String> {
    if known_superseded(staging).is_some() {
        return Err("The update changed since it was offered. Check for updates again.".into());
    }
    restore_staged(app, staging)?
        .ok_or_else(|| "The update is no longer available. Check for updates again.".to_string())
}

/// Installs the staged package for exactly the version the person
/// approved, and starts the new version. Refuses while another
/// operation or a data reset is active, when the staged package is
/// missing, changed, or no longer valid, and when the requested
/// version differs from the staged one.
///
/// At the boundary, in order (Stage 6B.1): a fresh offer
/// reconciliation (C2 — a changed or withdrawn offer stops the
/// install and needs its own approval; a newer offer preserves the
/// verified package until its replacement stages, a withdrawn one
/// invalidates it, and only genuine network unavailability may use
/// the staged metadata — never for a package already known to be
/// superseded, 6F D3 — revalidated through `restore_update`);
/// integrity + signature revalidation of the
/// exact bytes to be installed; the install transition claim (C3 —
/// no new profile launches, in-flight launches drained, the guarded
/// closure, still-running/unsealed profiles refuse, and the data
/// lock held across the installer call so a reset cannot overlap);
/// the durable install-attempt record (C6); and only then the
/// native installer. The window has stopped the running profiles
/// and asked about unsaved changes; this then closes what quitting
/// closes — every tracked browser gracefully, team and synced
/// sessions sent back, protected data sealed — and waits for it
/// inside QUIT_WAIT before the installer may start (Stage 6F C1).
/// On Windows the installer takes over and ends this process
/// itself; the attempt record is what the next start judges.
#[tauri::command]
pub async fn launcher_update_apply(app: AppHandle, version: String) -> Result<(), String> {
    if crate::reset::active() {
        return Err(crate::reset::WAIT.to_string());
    }
    if !installable() {
        return Err("This copy cannot update itself".into());
    }
    let _op = OP.try_lock().map_err(|_| "Another update operation is in progress".to_string())?;
    let current = app.package_info().version.to_string();
    let mut staging = Staging::open()?;
    reconcile_install_attempt(&mut staging, &current);
    let staged = staging
        .state
        .staged
        .clone()
        .ok_or("The update is not downloaded yet")?;
    if staged.version != version {
        return Err("The update changed since it was offered. Check for updates again.".into());
    }
    // C2: reconcile the approved version against a fresh check
    // before anything is installed. The approval covers this
    // version only; it never carries over to a changed offer.
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = match tokio::time::timeout(CHECK_TIMEOUT, updater.check()).await {
        Ok(Ok(Some(fresh))) => match reconcile(&version, FreshCheck::Offered(&fresh.version)) {
            Reconcile::ProceedFresh => {
                // The offer is (again) the approved version: any
                // superseded marker from an earlier newer offer no
                // longer stands against this package.
                let _ = staging.clear_superseded();
                fresh
            }
            _ => {
                // The offer changed: the staged package is not
                // installable under this approval, and the changed
                // offer needs its own download, verification and
                // approval. A newer offer preserves the verified
                // package until that replacement stages (6F D3);
                // an offer that moved backwards past the approved
                // version withdrew it, so its package is
                // invalidated. Either way the fresh offer becomes
                // the found update.
                match offer_decision(&version, &fresh.version) {
                    OfferDecision::Superseded => {
                        let _ = staging.mark_superseded(&fresh.version);
                    }
                    _ => {
                        let _ = staging.discard();
                    }
                }
                *FOUND.lock().unwrap() = Some(fresh);
                return Err("The update changed since it was offered. Check for updates again.".into());
            }
        },
        Ok(Ok(None)) => {
            debug_assert_eq!(reconcile(&version, FreshCheck::None), Reconcile::Withdrawn);
            let _ = staging.discard();
            *FOUND.lock().unwrap() = None;
            return Err("The update is no longer available. Check for updates again.".into());
        }
        Ok(Err(e)) if check_failure_is_offline(&e) => {
            debug_assert_eq!(reconcile(&version, FreshCheck::Offline), Reconcile::ProceedOffline);
            eprintln!("[launcher] update apply: offline, using the staged package");
            restore_for_apply(&app, &staging)?
        }
        Ok(Err(e)) => {
            // The endpoint answered unusably: never fall back to
            // cached metadata. The staged package is preserved for
            // a later attempt; the failure is recorded honestly.
            let kind = classify(&e);
            debug_assert_eq!(reconcile(&version, FreshCheck::Invalid(kind)), Reconcile::Refuse(kind));
            let _ = staging.record_failure(kind, Some(&version));
            return Err(format!("Launcher update: {}", failure_message(kind)));
        }
        Err(_) => {
            // Our own check timeout: genuine unavailability.
            debug_assert_eq!(reconcile(&version, FreshCheck::Offline), Reconcile::ProceedOffline);
            eprintln!("[launcher] update apply: check timed out, using the staged package");
            restore_for_apply(&app, &staging)?
        }
    };
    if update.version != version {
        // Unreachable through the reconciliation above; refuse
        // without destroying the verified package either way.
        return Err("The update changed since it was offered. Check for updates again.".into());
    }
    let bytes = match staging.read_verified() {
        Ok(bytes) => bytes,
        Err(_) => {
            discard_failed(&mut staging, "integrity", &version);
            return Err(format!("Launcher update: {}", failure_message("integrity")));
        }
    };
    if let Err(e) = update.verify(&bytes) {
        let kind = classify(&e);
        discard_failed(&mut staging, kind, &version);
        return Err(format!("Launcher update: {}", failure_message(kind)));
    }
    // C3: the final transition. Claiming it refuses new profile
    // launches (funnel and `may_spawn`); the shared graceful closure
    // (Stage 6F C1, lib.rs `close_all_profiles`) then drains launches
    // already in flight, asks every tracked browser — local ones the
    // window already asked via stopMany included — to close
    // gracefully, sends team/synced sessions back, seals protected
    // data, and waits for the tracker to empty, all inside QUIT_WAIT.
    // Nothing is force-terminated: a browser that cannot close in
    // time (suspended, held by a page) aborts the install below with
    // the staged package preserved. Every abort drops the claim,
    // releasing the launch refusal.
    let transition = InstallTransition::claim();
    let closed = crate::close_all_profiles(crate::space::open::QUIT_WAIT).await;
    // Failed closure or sealing refuses the install.
    let running = crate::process::Tracker::shared().running().len();
    if let Some(why) = install_blocked(running, crate::space::profile::any_unsealed()) {
        return Err(why.into());
    }
    if !closed {
        // A launch still in flight, or a team/synced session still being
        // sent back: the installer must not race either.
        return Err("A profile has not finished closing. Try the update again in a moment.".into());
    }
    // A reset (or data move) must not overlap the installer: the
    // same lock a reset takes is held across the install call, so
    // whichever of the two claims it first refuses the other. It is
    // taken only now, after the closure, so exit bookkeeping above
    // ran exactly as a quit's does.
    if crate::reset::active() || !crate::migrate::hold() {
        return Err(crate::reset::WAIT.to_string());
    }
    // C6: initiation is recorded durably before the installer runs.
    // If it cannot be recorded, the install does not start: an
    // unrecorded initiation could later be misreported as success.
    if staging.record_install_attempt(&version, &current).is_err() {
        crate::migrate::release();
        return Err(format!("Launcher update: {}", failure_message("storage")));
    }
    match update.install(&bytes) {
        Ok(()) => {
            // Initiated — not yet confirmed. The staged package and
            // the attempt record stay: the next start confirms by
            // the new version running, or keeps the retry if the
            // old version starts again. The transition claim and
            // the data lock stay held until the process ends.
            transition.keep();
            app.restart()
        }
        Err(e) => {
            // The installer refused to start: clear the attempt,
            // keep the staged bytes for a retry, release every
            // guard (the transition claim drops with this return).
            let _ = staging.clear_install_attempt();
            let _ = staging.record_failure("install", Some(&version));
            crate::migrate::release();
            Err(format!("Launcher update: the installation could not start ({e})"))
        }
    }
}

/// Records Later for a version (persisted in the staging state, so it
/// survives restarts). Purely presentational: it never arms an
/// install on close, on launch, or on any timer.
#[tauri::command]
pub async fn launcher_update_defer(version: String) -> Result<(), String> {
    // One operation at a time, as everywhere in the pipeline: a
    // deferral must not race a staging write.
    let _op = OP.try_lock().map_err(|_| "Another update operation is in progress".to_string())?;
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
    let current = app.package_info().version.to_string();
    if installing() {
        let version = FOUND.lock().unwrap().as_ref().map(|u| u.version.clone());
        return Ok(LauncherUpdateStatus { phase: "installing".into(), current, version, failure_kind: None });
    }
    if DOWNLOADING.load(Ordering::SeqCst) {
        let version = FOUND.lock().unwrap().as_ref().map(|u| u.version.clone());
        return Ok(LauncherUpdateStatus { phase: "downloading".into(), current, version, failure_kind: None });
    }
    let mut staging = Staging::open()?;
    // C6: an initiated install is judged by the version now
    // running. Confirmed cleans up; unconfirmed is reported as
    // exactly that, with the staged package kept for a retry —
    // unless a newer offer has since superseded that package
    // (6F D3): then the retry is not the current update, and the
    // superseded presentation below names the newer offer instead.
    // The attempt record itself is kept, so the not-confirmed
    // report returns if the offer returns to the staged version.
    let not_confirmed = reconcile_install_attempt(&mut staging, &current) == InstallOutcome::NotConfirmed;
    let superseded = known_superseded(&staging);
    if not_confirmed && superseded.is_none() {
        let version = staging.state.install_attempt.as_ref().map(|a| a.version.clone());
        return Ok(LauncherUpdateStatus {
            phase: "install-not-confirmed".into(),
            current: current.clone(),
            version,
            failure_kind: Some("install-not-confirmed".into()),
        });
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
                    Ok(_) => {
                        // 6F D3: a preserved-but-superseded package
                        // is revalidated like any other (a rotten
                        // one is discarded in the Err arm), but
                        // presented as the newer offer, never ready.
                        let failure = staging.state.last_failure.clone();
                        let (phase, version, failure_kind) = staged_status(
                            &version,
                            staging.is_deferred(&version),
                            superseded.as_deref(),
                            failure
                                .as_ref()
                                .map(|f| (f.kind.as_str(), f.version.as_deref())),
                        );
                        LauncherUpdateStatus {
                            phase: phase.into(),
                            current: current.clone(),
                            version: Some(version),
                            failure_kind,
                        }
                    }
                    Err(kind) => {
                        discard_failed(&mut staging, kind, &version);
                        LauncherUpdateStatus {
                            phase: "failed".into(),
                            current: current.clone(),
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
                    current: current.clone(),
                    version: Some(version),
                    failure_kind: Some("integrity".into()),
                });
            }
        }
    }
    if let Some(failure) = staging.state.last_failure.clone() {
        return Ok(LauncherUpdateStatus {
            phase: "failed".into(),
            current: current.clone(),
            version: failure.version.clone(),
            failure_kind: Some(failure.kind.clone()),
        });
    }
    Ok(LauncherUpdateStatus { phase: "idle".into(), current, version: None, failure_kind: None })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicU64 as TestAtomicU64;

    /// C1: signed-version enforcement is on for every path, and the
    /// production trust configuration is otherwise byte-identical:
    /// same endpoint, same full public key (ID 5FE88664ED7D8DCF).
    #[test]
    fn production_trust_config_requires_signed_version() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = &config["plugins"]["updater"];
        assert_eq!(updater["requireSignedVersion"], serde_json::json!(true));
        assert_eq!(
            updater["endpoints"],
            serde_json::json!(["https://github.com/parkerlovealex/NEXORA-Browser/releases/latest/download/latest.json"])
        );
        assert_eq!(
            updater["pubkey"],
            serde_json::json!("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDVGRTg4NjY0RUQ3RDhEQ0YKUldUUGpYM3RaSWJvWHhpVjNvVmZQWk5zaDZZT0lLZ2Y3MEQ5NGZzcjdtZDlkNitFa0pKd0lBejYK")
        );
    }

    /// C2: the apply-boundary decision for every fresh-check outcome.
    #[test]
    fn reconcile_decides_every_fresh_outcome() {
        assert_eq!(reconcile("2.3.0", FreshCheck::Offered("2.3.0")), Reconcile::ProceedFresh);
        // A newer offer never inherits the old approval.
        assert_eq!(reconcile("2.3.0", FreshCheck::Offered("2.4.0")), Reconcile::Changed);
        // An offer that moved backwards past the approved version.
        assert_eq!(reconcile("2.3.0", FreshCheck::Offered("2.2.5")), Reconcile::Changed);
        assert_eq!(reconcile("2.3.0", FreshCheck::None), Reconcile::Withdrawn);
        assert_eq!(reconcile("2.3.0", FreshCheck::Offline), Reconcile::ProceedOffline);
        assert_eq!(
            reconcile("2.3.0", FreshCheck::Invalid("metadata")),
            Reconcile::Refuse("metadata")
        );
    }

    /// 6F D3: what a fresh offer means for the staged package.
    /// Newer preserves, equal is current, backwards withdraws —
    /// the check-time and apply-time boundaries share this, so a
    /// verified package can never be discarded by one for a change
    /// the other would have preserved it through.
    #[test]
    fn offer_decision_preserves_only_for_a_newer_offer() {
        assert_eq!(offer_decision("2.3.1", "2.3.1"), OfferDecision::Current);
        assert_eq!(offer_decision("2.3.1", "2.3.2"), OfferDecision::Superseded);
        assert_eq!(offer_decision("2.3.1", "2.4.0"), OfferDecision::Superseded);
        assert_eq!(offer_decision("2.3.1", "2.3.0"), OfferDecision::Withdrawn);
        assert_eq!(offer_decision("2.3.1", "2.2.0"), OfferDecision::Withdrawn);
    }

    /// 6F D3: a preserved-but-superseded package is never the
    /// presented ready/deferred update. The newer offer is named —
    /// available, or failed when its replacement download failed —
    /// and neither the staged version's deferral nor a failure
    /// recorded for another version colours it.
    #[test]
    fn superseded_package_never_presents_as_ready() {
        assert_eq!(
            staged_status("2.3.1", false, None, None),
            ("ready", "2.3.1".to_string(), None)
        );
        assert_eq!(
            staged_status("2.3.1", true, None, None),
            ("deferred", "2.3.1".to_string(), None)
        );
        // Deferred staged 2.3.1, newer 2.3.2 offered, no download yet.
        assert_eq!(
            staged_status("2.3.1", true, Some("2.3.2"), None),
            ("idle", "2.3.2".to_string(), None)
        );
        // The replacement download failed oversized (s15): the
        // failure named is the newer version's, not a ready 2.3.1.
        assert_eq!(
            staged_status("2.3.1", true, Some("2.3.2"), Some(("too-large", Some("2.3.2")))),
            ("failed", "2.3.2".to_string(), Some("too-large".to_string()))
        );
        // A failure recorded for the staged version itself does
        // not present as the newer offer's failure.
        assert_eq!(
            staged_status("2.3.1", false, Some("2.3.2"), Some(("network", Some("2.3.1")))),
            ("idle", "2.3.2".to_string(), None)
        );
    }

    /// 6F D3 / s15 at unit level: stage and defer 2.3.1, a fresh
    /// check offers 2.3.2, the replacement download fails — the
    /// verified 2.3.1 package and its deferral survive intact,
    /// presented as the failed 2.3.2 offer; when 2.3.2 finally
    /// downloads and stages, it replaces 2.3.1 atomically and is
    /// presented ready under its own (undeferred) version.
    #[test]
    fn failed_replacement_preserves_deferred_staged_package() {
        let root = std::env::temp_dir().join(format!(
            "nexora-update-supersede-{}",
            std::process::id()
        ));
        let mut staging = Staging::open_at(root.clone()).unwrap();
        staging
            .stage("2.3.1", serde_json::json!({ "version": "2.3.1", "platforms": {} }), b"verified 2.3.1")
            .unwrap();
        staging.defer("2.3.1").unwrap();
        // Check now: 2.3.2 offered. The old code discarded here.
        assert_eq!(offer_decision("2.3.1", "2.3.2"), OfferDecision::Superseded);
        staging.mark_superseded("2.3.2").unwrap();
        assert_eq!(staging.read_verified().unwrap(), b"verified 2.3.1");
        // Oversized replacement download fails.
        staging.record_failure("too-large", Some("2.3.2")).unwrap();
        assert_eq!(staging.read_verified().unwrap(), b"verified 2.3.1");
        assert!(staging.is_deferred("2.3.1"));
        assert!(!staging.is_deferred("2.3.2"));
        let failure = staging.state.last_failure.clone().unwrap();
        assert_eq!(
            staged_status(
                "2.3.1",
                staging.is_deferred("2.3.1"),
                staging.superseded_version(),
                Some((&failure.kind, failure.version.as_deref())),
            ),
            ("failed", "2.3.2".to_string(), Some("too-large".to_string()))
        );
        // Retry succeeds: staging the replacement is the promotion.
        staging
            .stage("2.3.2", serde_json::json!({ "version": "2.3.2", "platforms": {} }), b"verified 2.3.2")
            .unwrap();
        assert_eq!(staging.superseded_version(), None);
        assert_eq!(staging.read_verified().unwrap(), b"verified 2.3.2");
        assert_eq!(
            staged_status("2.3.2", staging.is_deferred("2.3.2"), staging.superseded_version(), None),
            ("ready", "2.3.2".to_string(), None)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// C2: only genuine network unavailability is offline. Answers
    /// that arrived but are unusable never qualify, however they
    /// classify.
    #[test]
    fn only_network_unavailability_counts_as_offline() {
        let malformed: UpdaterError =
            serde_json::from_str::<serde_json::Value>("{ nope").unwrap_err().into();
        for e in [
            malformed,
            UpdaterError::ReleaseNotFound,
            UpdaterError::TargetNotFound("windows-x86_64".into()),
            UpdaterError::MissingSignedVersion,
            UpdaterError::Network("download failed".into()),
        ] {
            assert!(!check_failure_is_offline(&e), "{e} must not fall back to cached metadata");
        }
        assert_eq!(classify(&UpdaterError::ReleaseNotFound), "metadata");
        assert_eq!(classify(&UpdaterError::TargetNotFound("x".into())), "metadata");
    }

    /// C3: the transition claim refuses launches while held and is
    /// released by dropping it (every abort path), and the data
    /// lock a reset takes cannot be claimed twice — install and
    /// reset refuse each other through it.
    #[test]
    fn install_transition_claims_and_releases() {
        let _serial = crate::migrate::serial();
        assert!(!installing());
        {
            let _transition = InstallTransition::claim();
            assert!(installing());
        }
        assert!(!installing(), "a dropped claim releases the launch refusal");
        assert!(crate::migrate::hold());
        assert!(!crate::migrate::hold(), "a reset holding the lock refuses the install claim");
        crate::migrate::release();
        assert!(crate::migrate::hold());
        crate::migrate::release();
    }

    /// C3: in-flight launches are drained, not raced; a launch that
    /// does not finish in time refuses the install instead.
    #[tokio::test]
    async fn launches_drain_before_install() {
        let _serial = crate::migrate::serial();
        assert!(crate::launch::wait_drained(Duration::from_millis(200)).await);
        let launching = crate::launch::Launching::start();
        assert!(
            !crate::launch::wait_drained(Duration::from_millis(150)).await,
            "a launch in flight blocks the transition"
        );
        drop(launching);
        assert!(crate::launch::wait_drained(Duration::from_millis(200)).await);
    }

    /// C3: failed closure or sealing refuses the installer.
    #[test]
    fn still_open_profiles_block_install() {
        assert!(install_blocked(0, false).is_none());
        assert!(install_blocked(1, false).is_some());
        assert!(install_blocked(0, true).is_some());
    }

    /// C5 (unit): the bound trips on an announced total over the
    /// cap, and on cumulative receipt over the cap even when the
    /// announced total lied low.
    #[tokio::test]
    async fn bound_trips_on_announced_and_cumulative_breach() {
        let bound = Bound::new(1024);
        bound.on_chunk(10, Some(2048));
        let out = run_bounded(std::future::pending::<Result<Vec<u8>, &'static str>>(), bound, Duration::from_secs(5)).await;
        assert_eq!(out, Err("too-large"));

        let bound = Bound::new(1024);
        bound.on_chunk(600, Some(100));
        bound.on_chunk(600, Some(100));
        let out = run_bounded(std::future::pending::<Result<Vec<u8>, &'static str>>(), bound, Duration::from_secs(5)).await;
        assert_eq!(out, Err("too-large"));
    }

    /// A controlled local HTTP server for the C5 transfer tests: it
    /// answers one request with `head`, then drips `body` in
    /// `chunk`-byte pieces every `delay`, counting bytes actually
    /// written before the client goes away or the body ends.
    fn serve(
        head: String,
        body: Vec<u8>,
        chunk: usize,
        delay: Duration,
    ) -> (String, Arc<TestAtomicU64>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let written = Arc::new(TestAtomicU64::new(0));
        let written_srv = written.clone();
        let handle = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else { return };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            if stream.write_all(head.as_bytes()).is_err() {
                return;
            }
            for piece in body.chunks(chunk) {
                if stream.write_all(piece).is_err() {
                    return;
                }
                written_srv.fetch_add(piece.len() as u64, Ordering::SeqCst);
                std::thread::sleep(delay);
            }
        });
        (format!("http://{addr}/package"), written, handle)
    }

    /// The client half of the C5 tests: the same chunk-accounting
    /// contract the plugin's download callback uses, over a real
    /// HTTP transfer from the local server.
    async fn fetch_bounded(url: String, bound: Arc<Bound>, timeout: Duration) -> Result<Vec<u8>, &'static str> {
        let bound_cb = bound.clone();
        let download = async move {
            let client = reqwest::Client::builder().no_proxy().build().map_err(|_| "network")?;
            let mut response = client.get(&url).send().await.map_err(|_| "network")?;
            let total = response.content_length();
            let mut buffer = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| "network")? {
                bound_cb.on_chunk(chunk.len(), total);
                buffer.extend_from_slice(&chunk);
            }
            Ok(buffer)
        };
        run_bounded(download, bound, timeout).await
    }

    /// C5: a declared Content-Length over the cap aborts the
    /// transfer in flight — the server never finishes sending.
    #[tokio::test]
    async fn declared_oversize_aborts_during_transfer() {
        // The body is far larger than loopback socket buffers and
        // drips slowly, so a client that merely accumulated it
        // would take ~30 s and the server would write it all; the
        // bound must end the transfer almost immediately. The
        // server thread is deliberately not joined: after the
        // abort its writes fail on their own.
        let body = vec![7u8; 4 * 1024 * 1024];
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let (url, written, _server) = serve(head, body, 4096, Duration::from_millis(30));
        let started = std::time::Instant::now();
        let out = fetch_bounded(url, Bound::new(64 * 1024), Duration::from_secs(10)).await;
        assert_eq!(out, Err("too-large"));
        assert!(started.elapsed() < Duration::from_secs(5), "aborted during transfer");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            written.load(Ordering::SeqCst) < 1024 * 1024,
            "the transfer was aborted, not accumulated: {} bytes written",
            written.load(Ordering::SeqCst)
        );
    }

    /// C5: with no Content-Length, the cumulative counter aborts
    /// the stream as soon as it crosses the cap.
    #[tokio::test]
    async fn undeclared_oversize_aborts_during_transfer() {
        let body = vec![7u8; 4 * 1024 * 1024];
        let head = "HTTP/1.0 200 OK\r\n\r\n".to_string();
        let (url, written, _server) = serve(head, body, 4096, Duration::from_millis(20));
        let bound = Bound::new(64 * 1024);
        let started = std::time::Instant::now();
        let out = fetch_bounded(url, bound.clone(), Duration::from_secs(10)).await;
        assert_eq!(out, Err("too-large"));
        assert!(started.elapsed() < Duration::from_secs(5), "aborted during transfer");
        assert!(
            bound.received.load(Ordering::SeqCst) <= 64 * 1024 + 16 * 1024,
            "receipt stopped at the cap, not after the body: {}",
            bound.received.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(written.load(Ordering::SeqCst) < 1024 * 1024);
    }

    /// C5: an incorrect declared length (the body ends early) and an
    /// interrupted download both reject cleanly — no bytes, hence
    /// no new ready package.
    #[tokio::test]
    async fn truncated_body_rejects_cleanly() {
        let head = "HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n".to_string();
        let (url, _written, server) = serve(head, vec![7u8; 1000], 512, Duration::from_millis(1));
        let out = fetch_bounded(url, Bound::new(512 * 1024), Duration::from_secs(10)).await;
        assert_eq!(out, Err("network"));
        let _ = server.join();
    }

    /// C5: a stalled transfer aborts on the timeout, cleanly.
    #[tokio::test]
    async fn stalled_transfer_aborts_on_timeout() {
        let head = "HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n".to_string();
        let (url, _written, _server) = serve(head, vec![7u8; 100_000], 512, Duration::from_millis(500));
        let started = std::time::Instant::now();
        let out = fetch_bounded(url, Bound::new(512 * 1024), Duration::from_millis(300)).await;
        assert_eq!(out, Err("network"));
        assert!(started.elapsed() < Duration::from_secs(3), "the timeout, not the body, ended it");
    }

    /// C5: an oversized replacement download leaves the previously
    /// verified staged package intact (staging happens only after a
    /// bounded download returns bytes).
    #[tokio::test]
    async fn oversized_replacement_preserves_staged_package() {
        let root = std::env::temp_dir().join(format!(
            "nexora-update-bound-{}",
            std::process::id()
        ));
        let mut staging = Staging::open_at(root.clone()).unwrap();
        staging
            .stage("2.3.0", serde_json::json!({ "version": "2.3.0", "platforms": {} }), b"old package")
            .unwrap();
        let body = vec![7u8; 100_000];
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let (url, _written, _server) = serve(head, body, 512, Duration::from_millis(5));
        let out = fetch_bounded(url, Bound::new(1024), Duration::from_secs(10)).await;
        assert_eq!(out, Err("too-large"));
        assert_eq!(staging.read_verified().unwrap(), b"old package");
        let _ = std::fs::remove_dir_all(&root);
    }
}
