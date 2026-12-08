import { useT } from "../../../shared/i18n";
import type { CatalogRead } from "../../../entities/catalog/model/catalogRead";
import { useCatalogStore } from "../../../entities/catalog/model/catalogStore";
import { DetailsCard, DetailRow } from "../../../shared/ui/DetailsCard";

/** Card 01 — catalog context (v2.3.0 Stage 3C). The session's own
 *  facts from the CatalogRead facade: the active release and its
 *  sequence, where the snapshot came from, the dataset's entry
 *  counts and, on a grouped release, the device index size. A
 *  pending catalog change is announced, never applied here — the
 *  session keeps the release above until a restart. */
export function CatalogContextCard({ read }: { read: CatalogRead }) {
  const t = useT();
  const source = useCatalogStore((s) => s.source);
  const pendingChange = useCatalogStore((s) => s.pendingChange);
  const counts = read.datasetCounts();
  return (
    <DetailsCard id="user-agent-catalog" title={t("userAgent.catalogTitle")}>
      <DetailRow
        id="ua-release"
        label={t("settings.catalog.activeLabel")}
        copy={{ value: read.releaseId }}
      >
        {read.releaseId}
      </DetailRow>
      <DetailRow id="ua-sequence" label={t("settings.catalog.sequenceLabel")}>
        {read.releaseSequence}
      </DetailRow>
      <DetailRow id="ua-source" label={t("settings.catalog.sourceLabel")}>
        {source === "remote"
          ? t("settings.catalog.sourceRemote")
          : source === "bundled"
            ? t("settings.catalog.sourceBundled")
            : "—"}
      </DetailRow>
      {counts !== null && (
        <DetailRow id="ua-entries" label={t("userAgent.entriesLabel")}>
          {t("userAgent.counts", {
            verified: counts.verified,
            candidates: counts.candidate,
            deferred: counts.deferred,
          })}
        </DetailRow>
      )}
      {read.hasGroupedIndex() && (
        <DetailRow id="ua-device-index" label={t("userAgent.deviceIndexLabel")}>
          {t("userAgent.deviceIndexCount", { n: read.groupedIndexDeviceCount() ?? 0 })}
        </DetailRow>
      )}
      {pendingChange !== null && (
        <p className="m-0 text-secondary text-text-soft-400">{t("userAgent.pendingChange")}</p>
      )}
    </DetailsCard>
  );
}
