import { useEffect } from "react";
import { useT } from "../../shared/i18n";
import { PageBody, PageHeader } from "../../widgets/PageHeader";
import { showMeAround } from "../../features/tour";
import { useNmAccount } from "../../entities/nodemaven";
import { NmDashboardButton } from "../../features/nodemaven/ui/NmDashboardButton";
import { NmKeyCard } from "../../features/nodemaven/ui/NmKeyCard";
import { NmProxyGenerator } from "../../features/nodemaven/ui/NmProxyGenerator";
import { NmSubUsersPanel } from "../../features/nodemaven/ui/NmSubUsersPanel";
import { NmWhitelistPanel } from "../../features/nodemaven/ui/NmWhitelistPanel";
import { NmStatisticsPanel } from "../../features/nodemaven/ui/NmStatisticsPanel";
import { NmApiKeysPanel } from "../../features/nodemaven/ui/NmApiKeysPanel";
import { NmWebhooksPanel } from "../../features/nodemaven/ui/NmWebhooksPanel";
import { NmNotificationsPanel } from "../../features/nodemaven/ui/NmNotificationsPanel";
import { NmLlmPanel } from "../../features/nodemaven/ui/NmLlmPanel";
import { NmBoundary, NmCardError } from "../../features/nodemaven/ui/common.tsx";

/// The NodeMaven section: the key and account first, then the
/// proxy generator, then the account management panels, then AI
/// Brand Visibility. Until a key validates, only the setup card
/// shows: every panel below it needs the account.
export default function NodeMavenPage() {
    const t = useT();
    const status = useNmAccount((s) => s.status);
    const init = useNmAccount((s) => s.init);

    useEffect(() => {
        void init();
    }, [init]);

    const ready = status === "ok";
    return (
        <>
            <PageHeader
                title={t("nodemaven.title")}
                help={{ title: t("pageHelp.nodemaven.title"), body: t("pageHelp.nodemaven.body"), onTour: () => showMeAround("nodemaven") }}
                actions={<NmDashboardButton />}
            />
            <PageBody>
                {/* Three boundary layers: the section, the account
                    card inside it, and every panel. Each boundary
                    wraps its component from the OUTSIDE: a panel's
                    rows are built during the panel's own render, so
                    a boundary inside the panel could not catch a
                    throw from building them. A render throw in any
                    one surface degrades to that surface's error and
                    Retry; the rest of the app — and of this page —
                    stays mounted. */}
                <NmBoundary
                    id="section"
                    fallback={(retry) => <NmCardError text={t("nodemaven.common.sectionError")} onRetry={retry} />}
                >
                    <div className="flex flex-col gap-[12px]">
                        <NmBoundary
                            id="account"
                            fallback={(retry) => <NmCardError text={t("nodemaven.common.panelError")} onRetry={retry} />}
                        >
                            <NmKeyCard />
                        </NmBoundary>
                        {ready && (
                            <>
                                <NmBoundary id="generator"><NmProxyGenerator /></NmBoundary>
                                <NmBoundary id="sub-users"><NmSubUsersPanel /></NmBoundary>
                                <NmBoundary id="whitelist"><NmWhitelistPanel /></NmBoundary>
                                <NmBoundary id="statistics"><NmStatisticsPanel /></NmBoundary>
                                <NmBoundary id="api-keys"><NmApiKeysPanel /></NmBoundary>
                                <NmBoundary id="webhooks"><NmWebhooksPanel /></NmBoundary>
                                <NmBoundary id="notifications"><NmNotificationsPanel /></NmBoundary>
                                <NmBoundary id="llm"><NmLlmPanel /></NmBoundary>
                            </>
                        )}
                    </div>
                </NmBoundary>
            </PageBody>
        </>
    );
}
