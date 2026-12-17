import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useProfile } from "../../../entities/profile";
import { useCatalogStore } from "../../../entities/catalog/model/catalogStore";
import { t } from "../../../shared/i18n";
import { commitFocusedField } from "../../../shared/lib/commitField";
import { fmtBytesProgress } from "../../../shared/lib/format";
import { GH_REPO_URL } from "../../../shared/lib/utils";
import { confirmModal } from "../../../shared/model/confirm";
import { toast } from "../../../shared/model/toast";
import { confirmLeave } from "../../../shared/model/unsaved";
import { confirmOpenSessions } from "../../team-sessions";

/** What `launcher_update_offer` answers (launcher_update.rs): a newer version,
 *  whether this copy installs it itself (the portable .exe does not), whether
 *  the package is already downloaded, verified and staged (`ready`), and
 *  whether the person already pressed Later for this version (`deferred`,
 *  persisted natively across restarts). */
export type LauncherOffer = {
  current: string;
  version: string;
  installable: boolean;
  release_url: string | null;
  ready: boolean;
  deferred: boolean;
};

/** The version "Not now" was pressed for: not asked again until the next start. */
let notNow: string | null = null;
/** A question or an update under way. A background run makes a second
 *  background run wait; a person asking (Settings, What's new) waits for
 *  the run to finish and then goes ahead. */
let inFlight: Promise<void> | null = null;

export async function fetchLauncherOffer(): Promise<LauncherOffer | null> {
  try {
    return await invoke<LauncherOffer | null>("launcher_update_offer");
  } catch {
    return null;
  }
}

/** The Stage 6B flow for an installable offer: the package is downloaded
 *  silently in the background first (with a progress toast only when the
 *  person asked), verified and staged natively, and only then is the
 *  person asked — "Update" installs the staged package, "Not now" records
 *  Later natively. `waitFree`, when given, is awaited after the download
 *  so the question never stacks on another dialog. */
export async function offerLauncherUpdate(
  offer: LauncherOffer,
  asked = false,
  waitFree?: () => Promise<void>,
): Promise<void> {
  if (inFlight) {
    if (!asked) return;
    await inFlight.catch(() => {});
  }
  const run = runOffer(offer, asked, waitFree);
  inFlight = run;
  try {
    await run;
  } finally {
    if (inFlight === run) inFlight = null;
  }
}

async function runOffer(offer: LauncherOffer, asked: boolean, waitFree?: () => Promise<void>): Promise<void> {
  if (!asked && (notNow === offer.version || offer.deferred)) return;
  if (offer.installable && !offer.ready) {
    // Download first: silently in the background, or with the progress
    // toast when the person is watching (Settings, What's new).
    const ok = asked ? await downloadWithToast(offer.version) : await downloadSilently();
    if (!ok) return;
  }
  if (waitFree) await waitFree();
  const s = useProfile.getState();
  const running = s.profiles.filter((p) => s.running[p.id]);
  const base = !offer.installable
    ? t("launcherUpdate.helpDownload")
    : running.length > 0 ? t("launcherUpdate.helpRunning") : t("launcherUpdate.help");
  // Stage 6D: one decision language everywhere (Later / Restart
  // now), and a committed catalog change is mentioned — never
  // approved — when this restart will load it.
  const catalogPending = offer.installable && useCatalogStore.getState().pendingChange !== null;
  const message = catalogPending ? `${base} ${t("settings.updates.catalogPendingNote")}` : base;
  const yes = await confirmModal({
    title: t("launcherUpdate.title", { v: offer.version }),
    message,
    items: offer.installable ? running.map((p) => ({ label: p.name })) : undefined,
    buttons: [
      { label: offer.installable ? t("settings.updates.later") : t("launcherUpdate.notNow"), value: false },
      { label: offer.installable ? t("settings.updates.restartNow") : t("launcherUpdate.download"), value: true, primary: true },
    ],
  });
  if (!yes) {
    notNow = offer.version;
    if (offer.installable) {
      // Later is persisted natively, so it survives a restart.
      await invoke("launcher_update_defer", { version: offer.version }).catch(() => {});
    }
    return;
  }
  if (!offer.installable) {
    await openUrl(offer.release_url ?? `${GH_REPO_URL}/releases/latest`).catch(() => {});
    return;
  }
  await installReady(offer.version);
}

/** Background download: no toast, no prompt on failure — the failure is
 *  recorded natively and surfaces in Settings; the next check retries. */
async function downloadSilently(): Promise<boolean> {
  try {
    await invoke("launcher_update_download");
    return true;
  } catch {
    return false;
  }
}

/** Download with the progress toast, for a person who asked. */
async function downloadWithToast(v: string): Promise<boolean> {
  const p = toast.progress({ title: t("launcherUpdate.downloading", { v }), total: 100 });
  const unlisten = await listen<{ received: number; total: number | null }>("launcher-update://progress", (e) => {
    const { received, total } = e.payload;
    if (total) p.update(Math.min(99, Math.floor((received * 100) / total)), t("launcherUpdate.downloadingSize", { v, progress: fmtBytesProgress(received, total) }));
  }).catch(() => () => {});
  try {
    await invoke("launcher_update_download");
  } catch (e) {
    p.done({ title: t("launcherUpdate.failed"), detail: String(e), failed: 1 });
    return false;
  } finally {
    unlisten();
  }
  p.done({ title: t("launcherUpdate.downloaded", { v }) });
  return true;
}

/** Installs the staged package: asks about unsaved changes and open team
 *  profiles as Quit does, asks the running profiles to close gracefully
 *  (Stage 6F C1: never escalated), then applies — the native apply waits
 *  for those browsers to actually exit, inside QUIT_WAIT, before the
 *  installer may start, and aborts with the staged package preserved if
 *  one cannot close. The launcher restarts on the new version (on
 *  Windows the installer restarts it). True only when the apply was
 *  accepted; false on every refusal, so the Update Center card can
 *  restore its accurate retryable state instead of sticking on
 *  Installing. `onInstalling` fires as the apply starts. */
async function installReady(v: string, onInstalling?: () => void): Promise<boolean> {
  commitFocusedField();
  if (!(await confirmLeave()) || !(await confirmOpenSessions())) {
    toast.info(t("launcherUpdate.later"));
    return false;
  }
  const s = useProfile.getState();
  const ids = Object.keys(s.running).filter((id) => s.running[id]);
  if (ids.length > 0 && (await s.stopMany(ids, true)).length > 0) {
    toast.fail({ title: t("launcherUpdate.failed"), detail: t("launcherUpdate.stillRunning") });
    return false;
  }
  toast.info(t("launcherUpdate.installing", { v }));
  onInstalling?.();
  try {
    await invoke("launcher_update_apply", { version: v });
    return true;
  } catch (e) {
    toast.fail({ title: t("launcherUpdate.failed"), detail: e });
    return false;
  }
}

/** Settings and What's new: checks again and asks at once. */
export async function askLauncherUpdate(): Promise<void> {
  const offer = await fetchLauncherOffer();
  if (offer) await offerLauncherUpdate(offer, true);
  else toast.ok(t("settings.updates.appUpToDate"));
}

/* ---------------- Stage 6D: the Update Center's app card ----------------
 * Presentation exposure only: the same native commands, the same
 * guards. Nothing here approves, confirms or touches the catalog
 * pipeline. */

/** What `launcher_update_status` answers (launcher_update.rs). */
export type LauncherUpdateStatus = {
  phase: "idle" | "downloading" | "ready" | "deferred" | "installing" | "failed" | "install-not-confirmed";
  current: string;
  version: string | null;
  failure_kind: string | null;
};

export async function fetchLauncherStatus(): Promise<LauncherUpdateStatus> {
  return invoke<LauncherUpdateStatus>("launcher_update_status");
}

/** The offer check, with failures kept distinct from "no update":
 *  the Center shows failed/offline honestly instead of up to date. */
export async function checkLauncherOffer(): Promise<LauncherOffer | null> {
  return invoke<LauncherOffer | null>("launcher_update_offer");
}

/** Downloads and stages the offered package, reporting progress to
 *  the Center's own progress bar (no toast: the person is looking at
 *  the card). Resolves true when the package is ready. */
export async function downloadLauncherUpdate(
  onProgress: (received: number, total: number | null) => void,
): Promise<boolean> {
  const unlisten = await listen<{ received: number; total: number | null }>(
    "launcher-update://progress",
    (e) => onProgress(e.payload.received, e.payload.total),
  ).catch(() => () => {});
  try {
    await invoke("launcher_update_download");
    return true;
  } catch {
    return false;
  } finally {
    unlisten();
  }
}

/** Later: persists the deferral natively; the staged package stays. */
export async function deferLauncherUpdate(version: string): Promise<void> {
  notNow = version;
  await invoke("launcher_update_defer", { version }).catch(() => {});
}

/** Restart now: the explicit installation action. The confirmation
 *  names the running profiles it closes; `catalogNote`, when given,
 *  only mentions a catalog change that is already committed and will
 *  take effect on this restart — it approves nothing on the catalog
 *  side. Cancelling, or a profile that will not stop, leaves the
 *  staged package ready (installReady's existing guards). */
export async function restartNowLauncherUpdate(
  version: string,
  catalogNote: string | null,
  onInstalling?: () => void,
): Promise<boolean> {
  const s = useProfile.getState();
  const running = s.profiles.filter((p) => s.running[p.id]);
  const base = running.length > 0 ? t("launcherUpdate.helpRunning") : t("launcherUpdate.help");
  const yes = await confirmModal({
    title: t("launcherUpdate.title", { v: version }),
    message: catalogNote ? `${base} ${catalogNote}` : base,
    items: running.map((p) => ({ label: p.name })),
    buttons: [
      { label: t("settings.updates.later"), value: false },
      { label: t("settings.updates.restartNow"), value: true, primary: true },
    ],
  });
  if (!yes) return false;
  return installReady(version, onInstalling);
}
