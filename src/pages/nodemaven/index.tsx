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
                <div className="flex flex-col gap-[12px]">
                    <NmKeyCard />
                    {ready && (
                        <>
                            <NmProxyGenerator />
                            <NmSubUsersPanel />
                            <NmWhitelistPanel />
                            <NmStatisticsPanel />
                            <NmApiKeysPanel />
                            <NmWebhooksPanel />
                            <NmNotificationsPanel />
                            <NmLlmPanel />
                        </>
                    )}
                </div>
            </PageBody>
        </>
    );
}
