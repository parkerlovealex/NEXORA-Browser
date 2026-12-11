import { useEffect } from "react";
import { EmptyState } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../shared/i18n";
import { NavUserAgentIcon } from "../../shared/icons";
import { useNav } from "../../shared/model/navigation";
import { LoadingRows } from "../../shared/ui/ListStates";
import { PageBody, PageHeader } from "../../widgets/PageHeader";
import {
  useCatalogRead,
  useCatalogStore,
} from "../../entities/catalog/model/catalogStore";
import { useUaStudio } from "../../features/user-agent/model/uaStudio";
import { studioPlatformOptions } from "../../features/user-agent/ui/entryList";
import { UaBoundary, UaCardError } from "../../features/user-agent/ui/common";
import { CatalogContextCard } from "../../features/user-agent/ui/CatalogContextCard";
import { GenerateCard } from "../../features/user-agent/ui/GenerateCard";
import { ResultsCard } from "../../features/user-agent/ui/ResultsCard";

/** User-Agent Studio (v2.3.0 Stage 3C). Three cards over the
 *  active catalog: its context, generation from its verified
 *  entries, and this session's results. A session whose catalog
 *  carries no unified dataset gets the honest unavailable state
 *  and a route to the catalog settings — never a substitute
 *  generator. Studio-owned boundaries keep a render failure
 *  inside the section, then inside one card. */
export default function UserAgentPage() {
  const t = useT();
  const read = useCatalogRead();
  const loaded = useCatalogStore((s) => s.loaded);
  const loadError = useCatalogStore((s) => s.loadError);
  const openSettings = useNav((s) => s.openSettings);
  const platform = useUaStudio((s) => s.platform);
  const selectPlatform = useUaStudio((s) => s.selectPlatform);

  const ready = loaded && read !== null && read.hasUnifiedDataset();

  // The page opens on the dataset's first platform until the
  // session picks another (the model's default-selection state).
  useEffect(() => {
    if (ready && read !== null && platform === null) {
      const first = studioPlatformOptions(read)[0];
      if (first) selectPlatform(first.id);
    }
  }, [ready, read, platform, selectPlatform]);

  const loadFailed = read === null && loadError !== null;

  return (
    <>
      <PageHeader
        title={t("sidebar.navUserAgent")}
        help={{
          title: t("pageHelp.userAgent.title"),
          body: t("pageHelp.userAgent.body"),
        }}
      />
      <PageBody>
        <UaBoundary
          id="section"
          fallback={(retry) => (
            <UaCardError text={t("userAgent.sectionError")} onRetry={retry} />
          )}
        >
          {!loaded ? (
            <LoadingRows />
          ) : !ready || read === null ? (
            <EmptyState
              icon={<NavUserAgentIcon />}
              title={
                loadFailed
                  ? t("userAgent.loadFailedTitle")
                  : t("userAgent.unavailableTitle")
              }
              hint={
                loadFailed ? (
                  <>
                    {t("userAgent.loadFailedBody")}
                    <br />
                    {loadError}
                  </>
                ) : (
                  t("userAgent.unavailableBody")
                )
              }
              action={{
                label: t("userAgent.openCatalogSettings"),
                onClick: () => void openSettings("updates"),
              }}
            />
          ) : (
            <div className="flex flex-col gap-[12px]">
              <UaBoundary
                id="catalog"
                fallback={(retry) => (
                  <UaCardError text={t("userAgent.panelError")} onRetry={retry} />
                )}
              >
                <CatalogContextCard read={read} />
              </UaBoundary>
              <UaBoundary
                id="generate"
                fallback={(retry) => (
                  <UaCardError text={t("userAgent.panelError")} onRetry={retry} />
                )}
              >
                <GenerateCard read={read} />
              </UaBoundary>
              <UaBoundary
                id="results"
                fallback={(retry) => (
                  <UaCardError text={t("userAgent.panelError")} onRetry={retry} />
                )}
              >
                <ResultsCard read={read} />
              </UaBoundary>
            </div>
          )}
        </UaBoundary>
      </PageBody>
    </>
  );
}
