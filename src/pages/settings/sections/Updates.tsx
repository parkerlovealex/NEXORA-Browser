import { Component, Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button, Card, ProgressBar } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { DetailRow, DetailsCard } from "../../../shared/ui/DetailsCard";
import { fmtBytesProgress } from "../../../shared/lib/format";
import { GH_REPO_URL } from "../../../shared/lib/utils";
import { useCatalogStore } from "../../../entities/catalog/model/catalogStore";
import {
  checkLauncherOffer,
  deferLauncherUpdate,
  downloadLauncherUpdate,
  fetchLauncherStatus,
  restartNowLauncherUpdate,
  type LauncherOffer,
} from "../../../features/launcher-update";
import {
  appCardState,
  restartCatalogNote,
  type AppPhase,
} from "../../../features/update-center/model/updateCenter";
import { CatalogSection } from "./Catalog";

/** Settings → Updates: the Update Center (v2.3.0 Stage 6D). One
 *  presentation, two independent pipelines. The application card
 *  (Stage 6B) and the catalog card (Stage 6C, the existing catalog
 *  section) each read their own store/commands and call only their
 *  own actions; this file holds no combined state and no combined
 *  action. Each card is error-isolated, so a fault in one cannot
 *  unmount the other. The About update row and the old Catalog tab
 *  consolidated here (Stage 6A §9); there is no second surface. */
export function UpdatesSection() {
  return (
    <div className="flex flex-col gap-[14px]">
      <UpdateBoundary id="app">
        <AppUpdateCard />
      </UpdateBoundary>
      <UpdateBoundary id="catalog">
        <CatalogSection />
      </UpdateBoundary>
    </div>
  );
}

class UpdateBoundaryCore extends Component<
  { id: string; fallback: (retry: () => void) => ReactNode; children: ReactNode },
  { error: unknown; attempt: number }
> {
  state = { error: null as unknown, attempt: 0 };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  componentDidCatch(error: unknown) {
    const name = error instanceof Error ? error.name : typeof error;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[update-center] card "${this.props.id}" failed to render (${name}: ${message})`);
  }

  render() {
    if (this.state.error !== null) return this.props.fallback(this.retry);
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
  }

  private retry = () => {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  };
}

function UpdateBoundary({ id, children }: { id: string; children: ReactNode }) {
  const t = useT();
  return (
    <UpdateBoundaryCore
      id={id}
      fallback={(retry) => (
        <Card padding="md" className="flex items-center justify-between gap-3">
          <p className="m-0">{t("settings.updates.panelError")}</p>
          <Button variant="neutral" mode="stroke" size="xsmall" onClick={retry}>
            {t("settings.updates.retry")}
          </Button>
        </Card>
      )}
    >
      {children}
    </UpdateBoundaryCore>
  );
}

/** The application pipeline's card. On open it reads the native
 *  status only (no network): a staged, deferred, failed or
 *  not-confirmed update is shown as it is. Checking, downloading,
 *  Later and Restart now are this pipeline's actions alone. */
function AppUpdateCard() {
  const t = useT();
  const [phase, setPhase] = useState<AppPhase>("idle");
  const [current, setCurrent] = useState<string | null>(null);
  const [offer, setOffer] = useState<LauncherOffer | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [upToDate, setUpToDate] = useState(false);
  const [failureKind, setFailureKind] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ received: number; total: number | null } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const status = await fetchLauncherStatus();
      if (!alive.current) return;
      setCurrent(status.current);
      setVersion(status.version);
      setFailureKind(status.failure_kind);
      setPhase(status.phase);
      if (status.phase === "ready" || status.phase === "deferred" || status.phase === "install-not-confirmed") {
        setOffer((prev) =>
          prev && prev.version === status.version
            ? prev
            : status.version
              ? {
                  current: status.current,
                  version: status.version,
                  installable: true,
                  release_url: null,
                  ready: true,
                  deferred: status.phase === "deferred",
                }
              : prev,
        );
      }
    } catch {
      if (alive.current) setPhase("failed");
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const check = async () => {
    setPhase("checking");
    setUpToDate(false);
    try {
      const found = await checkLauncherOffer();
      if (!alive.current) return;
      setOffer(found);
      if (found === null) {
        setVersion(null);
        setUpToDate(true);
        setPhase("idle");
        return;
      }
      setCurrent(found.current);
      setVersion(found.version);
      setPhase(found.ready ? (found.deferred ? "deferred" : "ready") : "idle");
    } catch {
      if (!alive.current) return;
      setPhase("failed");
      setFailureKind("network");
    }
  };

  const download = async () => {
    // The status read can name a version without an offer in hand
    // (a fresh page): fetch the offer first, then download it.
    let current = offer;
    if (!current) {
      try {
        current = await checkLauncherOffer();
      } catch {
        setPhase("failed");
        setFailureKind("network");
        return;
      }
      if (!current || !alive.current) return;
      setOffer(current);
      setVersion(current.version);
    }
    setPhase("downloading");
    setProgress({ received: 0, total: null });
    const ok = await downloadLauncherUpdate((received, total) => {
      if (alive.current) setProgress({ received, total });
    });
    if (!alive.current) return;
    setProgress(null);
    if (ok) {
      setOffer({ ...current, ready: true });
      setPhase("ready");
    } else {
      setPhase("failed");
      setFailureKind("download");
    }
  };

  const later = async () => {
    if (!version) return;
    await deferLauncherUpdate(version);
    if (alive.current) setPhase("deferred");
  };

  const restartNow = async () => {
    if (!version) return;
    // A committed catalog change may be mentioned; a staged one is
    // never approved, confirmed or discarded by this action.
    const catalog = useCatalogStore.getState();
    const note =
      restartCatalogNote({
        checkState: catalog.checkState,
        activationPhase: catalog.activationPhase,
        staged: catalog.stagedUpdate !== null,
        removalPending: catalog.stagedUpdate?.removalReleaseId != null,
        pendingChange: catalog.pendingChange !== null,
        sourceRemote: catalog.source === "remote",
      }) === "pending"
        ? t("settings.updates.catalogPendingNote")
        : null;
    const started = await restartNowLauncherUpdate(version, note, () => {
      if (alive.current) setPhase("installing");
    });
    // Refused or aborted (a profile could not close, unsaved changes
    // kept): the card goes back to the native truth — ready/deferred
    // with Restart now offered again — never stuck on Installing.
    if (!started && alive.current) await refreshStatus();
  };

  const installable = offer?.installable ?? true;
  const v = version ?? "";
  const statusText =
    phase === "checking" ? t("settings.updates.appChecking")
    : phase === "downloading" ? t("settings.updates.appDownloading", { v })
    : phase === "installing" ? t("settings.updates.appInstalling", { v })
    : phase === "ready" ? (installable ? t("settings.updates.appReady", { v }) : t("settings.updates.appAvailable", { v }))
    : phase === "deferred" ? t("settings.updates.appDeferred", { v })
    : phase === "install-not-confirmed" ? t("settings.updates.appNotConfirmed", { v })
    : phase === "failed" ? t("settings.updates.appFailed")
    : version !== null ? t("settings.updates.appAvailable", { v })
    : upToDate ? t("settings.updates.appUpToDate")
    : t("settings.updates.appNotChecked");
  const card = appCardState({ phase, current, version, installable, upToDate, failureKind });
  const pct =
    progress?.total && progress.total > 0
      ? Math.min(100, Math.floor((progress.received * 100) / progress.total))
      : 0;

  return (
    <div className="flex flex-col gap-[10px]">
      <DetailsCard id="app-update" title="NEXORA Browser">
        <DetailRow id="app-current" label={t("settings.updates.currentLabel")} copy={current ? { value: current } : undefined}>
          {current ?? "…"}
        </DetailRow>
        <DetailRow id="app-available" label={t("settings.updates.availableLabel")}>
          {version ?? "—"}
        </DetailRow>
        <DetailRow id="app-status" label={t("settings.updates.statusLabel")}>
          <span className={card.warn ? "text-warning-text" : undefined}>
            {statusText}
          </span>
        </DetailRow>
      </DetailsCard>

      {phase === "downloading" && (
        <div className="flex flex-col gap-1">
          <ProgressBar aria-label={t("settings.updates.appDownloading", { v: version ?? "" })} value={pct} showValue />
          {progress?.total ? (
            <p className="m-0 text-secondary text-text-sub-600">
              {fmtBytesProgress(progress.received, progress.total)}
            </p>
          ) : null}
        </div>
      )}
      {card.readyNote && phase !== "downloading" && (
        <p className="m-0">{t("settings.updates.appReadyNote", { v: version ?? "" })}</p>
      )}
      {phase === "install-not-confirmed" && (
        <p className="m-0 text-warning-text">{t("settings.updates.appNotConfirmedNote", { v: version ?? "" })}</p>
      )}

      <div className="flex flex-wrap gap-2">
        {card.actions.includes("app:check") && (
          <Button aria-label={t("settings.updates.appCheckLabel")} disabled={phase === "checking"} onClick={() => void check()}>{t("settings.catalog.checkNow")}</Button>
        )}
        {card.actions.includes("app:download") && (
          <Button variant="primary" onClick={() => void download()}>
            {t("settings.updates.download")}
          </Button>
        )}
        {card.actions.includes("app:later") && (
          <Button variant="neutral" mode="stroke" onClick={() => void later()}>{t("settings.updates.later")}</Button>
        )}
        {card.actions.includes("app:restart-now") && (
          <Button variant="primary" onClick={() => void restartNow()}>
            {t("settings.updates.restartNow")}
          </Button>
        )}
        {card.actions.includes("app:open-release") && (
          <Button
            variant="primary"
            onClick={() => void openUrl(offer?.release_url ?? `${GH_REPO_URL}/releases/latest`).catch(() => {})}
          >
            {t("settings.updates.openRelease")}
          </Button>
        )}
      </div>
    </div>
  );
}
