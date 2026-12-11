import { useEffect } from "react";
import { AlertModal, Button } from "@proxyshard/shardx-ui-kit";
import { appLocale, useT } from "../../../shared/i18n";
import { DetailRow, DetailsCard } from "../../../shared/ui/DetailsCard";
import { useCatalogStore } from "../../../entities/catalog/model/catalogStore";
import { catalogCardState } from "../../../features/update-center/model/updateCenter";

/** Settings → About Catalog (Phase 5.4.8.4). A pure consumer of the
 *  catalog store: it displays the resolved state and calls the
 *  store's actions — no verification, no filesystem work, no second
 *  activation path lives here. Activation-class actions take effect
 *  at the next launch (Amendment B): once one succeeds, the section
 *  reports the pending change and asks for a restart instead of
 *  pretending the running session changed catalogs. */
export function CatalogSection() {
  const t = useT();
  const baseline = useCatalogStore((s) => s.baseline);
  const source = useCatalogStore((s) => s.source);
  const loaded = useCatalogStore((s) => s.loaded);
  const checkState = useCatalogStore((s) => s.checkState);
  const activationPhase = useCatalogStore((s) => s.activationPhase);
  const checkFailureKind = useCatalogStore((s) => s.checkFailureKind);
  const checkReason = useCatalogStore((s) => s.checkReason);
  const offerReleaseId = useCatalogStore((s) => s.offerReleaseId);
  const lastSuccessfulCheckAt = useCatalogStore((s) => s.lastSuccessfulCheckAt);
  const confirmation = useCatalogStore((s) => s.confirmation);
  const stagedUpdate = useCatalogStore((s) => s.stagedUpdate);
  const discardStaged = useCatalogStore((s) => s.discardStaged);
  const pendingChange = useCatalogStore((s) => s.pendingChange);
  const actionError = useCatalogStore((s) => s.actionError);
  const checkNow = useCatalogStore((s) => s.checkNow);
  const activateUpdate = useCatalogStore((s) => s.activateUpdate);
  const confirmUpdate = useCatalogStore((s) => s.confirmUpdate);
  const cancelConfirmation = useCatalogStore((s) => s.cancelConfirmation);
  const rollBack = useCatalogStore((s) => s.rollBack);
  const restoreBundled = useCatalogStore((s) => s.restoreBundled);
  const loadError = useCatalogStore((s) => s.loadError);
  const load = useCatalogStore((s) => s.load);

  // The section is a resolution consumer in its own right (Phase
  // 5.4.8.6 fix): opening it must establish the baseline it exists
  // to display. Resolution otherwise ran only when a profile-form
  // field mounted, so a fresh install that came straight here
  // showed ellipses forever. load() is idempotent — the profile
  // fields' trigger and this one race harmlessly.
  useEffect(() => {
    void load();
  }, [load]);

  const card = catalogCardState({
    checkState,
    activationPhase,
    staged: stagedUpdate !== null,
    removalPending: stagedUpdate?.removalReleaseId != null,
    pendingChange: pendingChange !== null,
    sourceRemote: source === "remote",
  });
  const busy = card.busy;
  const locked = pendingChange !== null;

  // The ruled status vocabulary (v2.3.0 Stage 1): Checking /
  // Up to date / Update available / Downloading / Verifying /
  // Update ready (the pending-change block below) / Temporarily
  // rate limited / Network unavailable / Verification failed —
  // plus the path-unavailable state, whose ruled sentence is the
  // checkReason line under the card.
  const statusText =
    activationPhase === "staged" && stagedUpdate !== null
      ? stagedUpdate.removalReleaseId !== null
        ? t("settings.catalog.statusRemovalRequired", { id: stagedUpdate.releaseId })
        : t("settings.catalog.statusStaged", { id: stagedUpdate.releaseId })
      : activationPhase === "downloading"
        ? t("settings.catalog.statusDownloading")
      : activationPhase === "verifying"
        ? t("settings.catalog.statusVerifying")
        : activationPhase === "verification-failed"
          ? t("settings.catalog.statusVerificationFailed")
          : checkState === "checking"
            ? t("settings.catalog.statusChecking")
            : checkState === "available"
              ? t("settings.catalog.statusAvailable", { id: offerReleaseId ?? "" })
              : checkState === "no-update"
                ? t("settings.catalog.statusNoUpdate")
                : checkState === "path-unavailable"
                  ? t("settings.catalog.statusPathUnavailable")
                  : checkState === "failed"
                    ? checkFailureKind === "rate-limited"
                      ? t("settings.catalog.statusRateLimited")
                      : checkFailureKind === "validation"
                        ? t("settings.catalog.statusVerificationFailed")
                        : checkFailureKind === "transport" || checkFailureKind === "http"
                          ? t("settings.catalog.statusNetwork")
                          : t("settings.catalog.statusFailed")
                    : t("settings.catalog.statusNever");

  const lastCheckText =
    lastSuccessfulCheckAt === null
      ? t("settings.catalog.lastCheckNever")
      : new Intl.DateTimeFormat(appLocale(), { dateStyle: "medium", timeStyle: "short" }).format(
          new Date(lastSuccessfulCheckAt),
        );

  const pendingText =
    pendingChange === null
      ? null
      : pendingChange.kind === "activated"
        ? t("settings.catalog.pendingActivated", { id: pendingChange.releaseId ?? "" })
        : pendingChange.kind === "rolled-back"
          ? t("settings.catalog.pendingRolledBack", { id: pendingChange.releaseId ?? "" })
          : t("settings.catalog.pendingRestored");

  const bc = confirmation?.breakingChanges;
  const removalSections = bc
    ? [
        { label: t("settings.catalog.confirmDevices"), items: bc.removedDevices },
        { label: t("settings.catalog.confirmBrowsers"), items: bc.removedBrowserVersions },
        { label: t("settings.catalog.confirmTemplates"), items: bc.removedTemplates },
      ].filter((s) => s.items.length > 0)
    : [];
  const removalLists = bc ? (
    <span className="flex flex-col gap-2">
      {removalSections.map((s) => (
        <span key={s.label} className="flex flex-col gap-0.5">
          <strong>{s.label}</strong>
          {s.items.map((item) => (
            <span key={item}>{item}</span>
          ))}
        </span>
      ))}
    </span>
  ) : null;

  return (
    <div className="flex flex-col gap-[10px]">
      <DetailsCard id="catalog" title={t("settings.catalog.cardTitle")}>
        <DetailRow id="catalog-active" label={t("settings.catalog.activeLabel")} copy={baseline ? { value: baseline.releaseId } : undefined}>
          {loaded && baseline ? baseline.releaseId : "…"}
        </DetailRow>
        <DetailRow id="catalog-source" label={t("settings.catalog.sourceLabel")}>
          {source === "remote"
            ? t("settings.catalog.sourceRemote")
            : source === "bundled"
              ? t("settings.catalog.sourceBundled")
              : "…"}
        </DetailRow>
        <DetailRow id="catalog-sequence" label={t("settings.catalog.sequenceLabel")}>
          {loaded && baseline ? baseline.releaseSequence : "…"}
        </DetailRow>
        <DetailRow id="catalog-available" label={t("settings.updates.availableLabel")}>
          {stagedUpdate
            ? `${stagedUpdate.releaseId} (${stagedUpdate.releaseSequence})`
            : (offerReleaseId ?? "—")}
        </DetailRow>
        <DetailRow id="catalog-status" label={t("settings.catalog.statusLabel")}>
          <span
            className={
              checkState === "available" ||
              checkState === "failed" ||
              checkState === "path-unavailable" ||
              activationPhase === "verification-failed"
                ? "text-warning-text"
                : undefined
            }
          >
            {statusText}
          </span>
        </DetailRow>
        <DetailRow id="catalog-last-check" label={t("settings.catalog.lastCheckLabel")}>
          {lastCheckText}
        </DetailRow>
      </DetailsCard>

      {loadError !== null && <p className="m-0">{loadError}</p>}
      {checkReason !== null && <p className="m-0">{checkReason}</p>}
      {actionError !== null && <p className="m-0 text-warning-text">{actionError}</p>}

      {stagedUpdate !== null && pendingText === null && (
        <p className="m-0">{t("settings.catalog.stagedNote")}</p>
      )}

      {pendingText !== null ? (
        <div className="flex flex-col gap-1">
          <p className="m-0">{pendingText}</p>
          <p className="m-0">{t("settings.catalog.restartRequired")}</p>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {card.actions.includes("catalog:check") && (
            <Button aria-label={t("settings.catalog.checkLabel")} disabled={busy || locked} onClick={() => void checkNow()}>
              {t("settings.catalog.checkNow")}
            </Button>
          )}
          {(card.actions.includes("catalog:activate") || card.actions.includes("catalog:download")) &&
            offerReleaseId !== null && (
              <Button variant="primary" disabled={busy || locked} onClick={() => void activateUpdate()}>
                {card.actions.includes("catalog:activate")
                  ? t("settings.catalog.activate")
                  : t("settings.catalog.download")}
              </Button>
            )}
          {card.actions.includes("catalog:discard") && (
            <Button disabled={busy || locked} onClick={() => void discardStaged()}>
              {t("settings.catalog.discardStaged")}
            </Button>
          )}
          {card.actions.includes("catalog:rollback") && (
            <Button disabled={busy || locked} onClick={() => void rollBack()}>
              {t("settings.catalog.rollback")}
            </Button>
          )}
          {card.actions.includes("catalog:restore") && (
            <Button disabled={busy || locked} onClick={() => void restoreBundled()}>
              {t("settings.catalog.restore")}
            </Button>
          )}
        </div>
      )}

      <AlertModal
        open={confirmation !== null}
        status="warning"
        title={t("settings.catalog.confirmTitle")}
        description={
          <span className="flex flex-col gap-2">
            <span>
              {t("settings.catalog.confirmBody", {
                id: confirmation?.releaseId ?? "",
                seq: confirmation?.releaseSequence ?? 0,
              })}
            </span>
            {removalLists}
          </span>
        }
        confirmLabel={t("settings.catalog.confirmActivate")}
        cancelLabel={t("settings.catalog.cancel")}
        onConfirm={() => void confirmUpdate()}
        onCancel={cancelConfirmation}
        onClose={cancelConfirmation}
      />
    </div>
  );
}
