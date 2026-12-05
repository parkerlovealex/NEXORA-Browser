import { Button } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { toast } from "../../../shared/model/toast";
import { nmOps, type NmNotification } from "../../../entities/nodemaven";
import { failToast, NmEmpty, NmErrorLine, NmPanel, RefreshButton, useNmLoad } from "./common.tsx";

const textOf = (n: NmNotification): string =>
    n.title ?? n.message ?? n.text ?? (typeof n.type === "string" ? n.type : JSON.stringify(n));

export function NmNotificationsPanel() {
    const t = useT();
    const { data, error, loading, reload } = useNmLoad(() => nmOps.listNotifications());
    const markRead = (n: NmNotification) => void (async () => {
        const id = n.id ?? n.notification_id;
        if (!id) return;
        try {
            await nmOps.markNotificationRead(id);
            toast.ok(t("nodemaven.notifications.marked"));
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        }
    })();
    return (
        <NmPanel id="notifications" title={t("nodemaven.notifications.title")} actions={<RefreshButton onClick={() => void reload()} loading={loading} />}>
            <NmErrorLine error={error} />
            {data && data.length === 0 && <NmEmpty text={t("nodemaven.notifications.empty")} />}
            {data?.map((n) => (
                <div key={n.id ?? n.notification_id} className="flex flex-wrap items-center gap-3 border-b border-stroke-soft-200 pb-2 last:border-0">
                    <span className="min-w-0 flex-1 text-help text-text-sub-600">{textOf(n)}</span>
                    {n.created_at && <span className="text-help text-text-sub-600">{n.created_at}</span>}
                    <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => markRead(n)}>
                        {t("nodemaven.notifications.markRead")}
                    </Button>
                </div>
            ))}
        </NmPanel>
    );
}
