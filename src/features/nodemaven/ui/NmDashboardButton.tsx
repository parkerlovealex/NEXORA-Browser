import { openUrl } from "@tauri-apps/plugin-opener";
import { Button, Tooltip } from "@proxyshard/shardx-ui-kit";
import { DASHBOARD_URL } from "../../../shared/lib/utils";
import { useT } from "../../../shared/i18n";

export function NmDashboardButton() {
    const t = useT();
    return (
        <Tooltip content={t("openDashboardButton.tooltip")}>
            <Button
                variant="neutral"
                mode="stroke"
                size="xsmall"
                onClick={() => { void openUrl(DASHBOARD_URL).catch(() => {}); }}
            >
                {t("openDashboardButton.label")}
            </Button>
        </Tooltip>
    );
}
