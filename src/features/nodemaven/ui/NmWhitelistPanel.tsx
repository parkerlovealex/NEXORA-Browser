import { useState } from "react";
import { Button, SegmentControl, Switch } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { Field } from "../../../shared/ui/Field";
import { FieldGroup } from "../../../shared/ui/FieldGroup";
import { NumField } from "../../../shared/ui/NumField";
import { toast } from "../../../shared/model/toast";
import { nmOps, type NmWhitelistIp } from "../../../entities/nodemaven";
import { confirmDanger, failToast, NmEmpty, NmErrorLine, NmPanel, NmRead, NmWrite, RefreshButton, useNmLoad } from "./common.tsx";

type Form = {
    id?: string;
    ip: string;
    name: string;
    protocol: "http" | "socks5";
    type: "residential" | "mobile";
    ttl: number;
    ports: number;
    country: string;
    region: string;
    city: string;
    isp: string;
    sticky: boolean;
    quality: boolean;
};

const emptyForm: Form = {
    ip: "", name: "", protocol: "http", type: "residential", ttl: 86400, ports: 1,
    country: "", region: "", city: "", isp: "", sticky: false, quality: false,
};

const formOf = (item: NmWhitelistIp): Form => ({
    id: item.id,
    ip: item.ip ?? "",
    name: item.name ?? "",
    protocol: (item.protocol ?? "HTTP").toLowerCase() === "socks5" ? "socks5" : "http",
    type: item.type ?? "residential",
    ttl: item.ttl ?? 86400,
    ports: item.number_of_proxies ?? item.ports?.length ?? 1,
    country: item.country_code ?? "",
    region: item.region_code ?? "",
    city: item.city_code ?? "",
    isp: item.isp_code ?? "",
    sticky: item.sticky,
    quality: item.quality_filter_enabled ?? false,
});

export function NmWhitelistPanel() {
    const t = useT();
    const { data, error, loading, reload } = useNmLoad(async () => (await nmOps.listWhitelist()).results);
    const [form, setForm] = useState<Form>(emptyForm);
    const [detail, setDetail] = useState<NmWhitelistIp | null>(null);
    const [busy, setBusy] = useState(false);
    const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

    const save = () => void (async () => {
        setBusy(true);
        try {
            await nmOps.upsertWhitelist({
                id: form.id,
                ip: form.ip.trim(),
                name: form.name.trim() || undefined,
                protocol: form.protocol === "socks5" ? "SOCKS5" : "HTTP",
                type: form.type,
                ttl: form.ttl,
                ports_count: form.ports,
                sticky: form.sticky,
                quality_filter_enabled: form.quality,
                country: form.country.trim().toUpperCase() || undefined,
                region: form.region.trim() || undefined,
                city: form.city.trim() || undefined,
                isp: form.isp.trim() || undefined,
            });
            toast.ok(t("nodemaven.whitelist.saved"));
            setForm(emptyForm);
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const remove = (item: NmWhitelistIp) => void (async () => {
        if (!item.id) return;
        if (!(await confirmDanger(t("nodemaven.whitelist.deleteTitle"), t("nodemaven.whitelist.deleteMessage", { ip: item.ip ?? "" }), t("nodemaven.whitelist.deleteConfirm")))) return;
        setBusy(true);
        try {
            await nmOps.deleteWhitelist(item.id);
            toast.ok(t("nodemaven.whitelist.deleted"));
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const view = (item: NmWhitelistIp) => void (async () => {
        if (!item.id) return;
        try {
            setDetail(await nmOps.getWhitelist(item.id));
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        }
    })();

    return (
        <NmPanel id="whitelist" title={t("nodemaven.whitelist.title")} actions={<RefreshButton onClick={() => void reload()} loading={loading} />}>
            <NmRead>
                <NmErrorLine error={error} />
                {data && data.length === 0 && <NmEmpty text={t("nodemaven.whitelist.empty")} />}
                {data?.map((item) => (
                    <div key={item.id ?? item.ip} className="flex flex-wrap items-center gap-3 border-b border-stroke-soft-200 pb-2 last:border-0">
                        <span className="font-mono text-help text-text-strong-950">{item.ip}</span>
                        <span className="text-help text-text-sub-600">{(item.protocol ?? "").toUpperCase()} / {item.type ?? ""}</span>
                        <span className="text-help text-text-sub-600">{t("nodemaven.whitelist.ttlLine", { ttl: item.ttl ?? 0, ports: item.number_of_proxies ?? item.ports?.length ?? 0 })}</span>
                        <span className="ml-auto flex gap-2">
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => view(item)}>{t("nodemaven.whitelist.view")}</Button>
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => setForm(formOf(item))}>{t("nodemaven.whitelist.edit")}</Button>
                            <Button variant="error" mode="stroke" size="xsmall" onClick={() => remove(item)}>{t("nodemaven.whitelist.delete")}</Button>
                        </span>
                    </div>
                ))}
                {detail && (
                    <p className="m-0 text-help text-text-sub-600">
                        {t("nodemaven.whitelist.detail", {
                            ip: detail.ip ?? "",
                            protocol: detail.protocol ?? "",
                            type: detail.type ?? "",
                            ttl: detail.ttl ?? 0,
                            country: detail.country_code ?? "",
                            region: detail.region_code ?? "",
                            city: detail.city_code ?? "",
                            isp: detail.isp_code ?? "",
                        })}
                    </p>
                )}
            </NmRead>
            <NmWrite>
                <div className="grid grid-cols-3 gap-3">
                    <Field label={t("nodemaven.whitelist.ip")} value={form.ip} onChange={(v) => set("ip", v)} mono />
                    <Field label={t("nodemaven.whitelist.name")} value={form.name} onChange={(v) => set("name", v)} />
                    <NumField label={t("nodemaven.whitelist.ttl")} value={form.ttl} min={60} onChange={(v) => set("ttl", v)} />
                    <FieldGroup label={t("nodemaven.whitelist.protocol")}>
                        {(labelId) => (
                            <SegmentControl aria-labelledby={labelId} size="xsmall" value={form.protocol} items={[{ value: "http", label: "HTTP" }, { value: "socks5", label: "SOCKS5" }]} onChange={(v) => set("protocol", v as Form["protocol"])} />
                        )}
                    </FieldGroup>
                    <FieldGroup label={t("nodemaven.whitelist.type")}>
                        {(labelId) => (
                            <SegmentControl aria-labelledby={labelId} size="xsmall" value={form.type} items={[{ value: "residential", label: t("nodemaven.generator.residential") }, { value: "mobile", label: t("nodemaven.generator.mobile") }]} onChange={(v) => set("type", v as Form["type"])} />
                        )}
                    </FieldGroup>
                    <NumField label={t("nodemaven.whitelist.ports")} value={form.ports} min={1} max={1000} onChange={(v) => set("ports", v)} />
                    <Field label={t("nodemaven.generator.country")} value={form.country} onChange={(v) => set("country", v)} />
                    <Field label={t("nodemaven.generator.region")} value={form.region} onChange={(v) => set("region", v)} />
                    <Field label={t("nodemaven.generator.city")} value={form.city} onChange={(v) => set("city", v)} />
                    <Field label={t("nodemaven.generator.isp")} value={form.isp} onChange={(v) => set("isp", v)} />
                    <FieldGroup label={t("nodemaven.whitelist.sticky")}>
                        {(labelId) => <Switch aria-labelledby={labelId} checked={form.sticky} onChange={(v) => set("sticky", v)} />}
                    </FieldGroup>
                    <FieldGroup label={t("nodemaven.whitelist.quality")}>
                        {(labelId) => <Switch aria-labelledby={labelId} checked={form.quality} onChange={(v) => set("quality", v)} />}
                    </FieldGroup>
                </div>
                <div className="flex gap-2">
                    <Button variant="primary" mode="filled" size="xsmall" isLoading={busy} disabled={!form.ip.trim()} onClick={save}>
                        {form.id ? t("nodemaven.whitelist.save") : t("nodemaven.whitelist.add")}
                    </Button>
                    {form.id && (
                        <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => setForm(emptyForm)}>{t("nodemaven.common.cancel")}</Button>
                    )}
                </div>
            </NmWrite>
        </NmPanel>
    );
}
