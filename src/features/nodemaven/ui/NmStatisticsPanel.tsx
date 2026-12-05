import { useState } from "react";
import { Button, SegmentControl } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { Field } from "../../../shared/ui/Field";
import { FieldGroup } from "../../../shared/ui/FieldGroup";
import { formatBytes, nmOps, useNmAccount, type NmStatisticsSeries } from "../../../entities/nodemaven";
import { statisticsQuery } from "../lib/panelActions.ts";
import { NmEmpty, NmErrorLine, NmPanel } from "./common.tsx";

type Loaded = {
    data: NmStatisticsSeries;
    requests: NmStatisticsSeries;
    domains: { domain_name: string; requests: number; data: number }[];
};

export function NmStatisticsPanel() {
    const t = useT();
    const account = useNmAccount((s) => s.account);
    const [username, setUsername] = useState("");
    const [start, setStart] = useState("");
    const [end, setEnd] = useState("");
    const [source, setSource] = useState<"proxy" | "browser">("proxy");
    const [loaded, setLoaded] = useState<Loaded | null>(null);
    const [error, setError] = useState<unknown>(null);
    const [busy, setBusy] = useState(false);

    const load = () => void (async () => {
        setBusy(true);
        try {
            const q = statisticsQuery({ username: username || account?.proxyUsername || "", start, end, source });
            const [data, requests, domains] = await Promise.all([
                nmOps.statisticsData(q),
                nmOps.statisticsRequests(q),
                nmOps.statisticsDomains(q),
            ]);
            setLoaded({ data, requests, domains: domains.data });
            setError(null);
        } catch (e) {
            setError(e);
        } finally {
            setBusy(false);
        }
    })();

    const total = (s: NmStatisticsSeries | undefined) => (s?.data ?? []).reduce((sum, n) => sum + n, 0);

    return (
        <NmPanel id="statistics" title={t("nodemaven.statistics.title")} actions={
            <Button variant="primary" mode="filled" size="xsmall" isLoading={busy} onClick={load}>{t("nodemaven.statistics.load")}</Button>
        }>
            <div className="grid grid-cols-4 gap-3">
                <Field label={t("nodemaven.statistics.username")} value={username} onChange={setUsername} mono placeholder={account?.proxyUsername ?? ""} />
                <Field label={t("nodemaven.statistics.start")} value={start} onChange={setStart} type="date" />
                <Field label={t("nodemaven.statistics.end")} value={end} onChange={setEnd} type="date" />
                <FieldGroup label={t("nodemaven.statistics.source")}>
                    {(labelId) => (
                        <SegmentControl aria-labelledby={labelId} size="xsmall" value={source} items={[
                            { value: "proxy", label: t("nodemaven.statistics.proxy") },
                            { value: "browser", label: t("nodemaven.statistics.browser") },
                        ]} onChange={(v) => setSource(v as "proxy" | "browser")} />
                    )}
                </FieldGroup>
            </div>
            <NmErrorLine error={error} />
            {loaded ? (
                <div className="flex flex-col gap-2">
                    <p className="m-0 text-help text-text-sub-600">
                        {t("nodemaven.statistics.totals", { data: formatBytes(total(loaded.data)), requests: total(loaded.requests) })}
                    </p>
                    <div className="flex flex-col gap-1">
                        {(loaded.data.labels ?? []).map((label, i) => (
                            <div key={label} className="flex justify-between text-help text-text-sub-600">
                                <span>{label}</span>
                                <span>{formatBytes(loaded.data.data[i] ?? 0)}</span>
                            </div>
                        ))}
                    </div>
                    {loaded.domains.length === 0
                        ? <NmEmpty text={t("nodemaven.statistics.noDomains")} />
                        : loaded.domains.slice(0, 20).map((d) => (
                            <div key={d.domain_name} className="flex justify-between text-help text-text-sub-600">
                                <span className="font-mono">{d.domain_name}</span>
                                <span>{t("nodemaven.statistics.domainLine", { requests: d.requests, data: formatBytes(d.data) })}</span>
                            </div>
                        ))}
                </div>
            ) : (
                <NmEmpty text={t("nodemaven.statistics.hint")} />
            )}
        </NmPanel>
    );
}
