import { useState } from "react";
import { Button, Checkbox, Switch } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { Field } from "../../../shared/ui/Field";
import { FieldGroup } from "../../../shared/ui/FieldGroup";
import { toast } from "../../../shared/model/toast";
import { nmOps, type NmWebhook } from "../../../entities/nodemaven";
import { saveWebhook } from "../lib/panelActions.ts";
import { confirmDanger, failToast, NmEmpty, NmErrorLine, NmOneTimeSecret, NmPanel, NmRead, NmWrite, RefreshButton, useNmLoad } from "./common.tsx";

type SecretState = { value: string; previousValidUntil?: string } | null;

export function NmWebhooksPanel() {
    const t = useT();
    const { data, error, loading, reload } = useNmLoad(async () => (await nmOps.listWebhooks()).results);
    const { data: eventTypes } = useNmLoad(async () => (await nmOps.webhookEventTypes()).results);
    const [url, setUrl] = useState("");
    const [description, setDescription] = useState("");
    const [events, setEvents] = useState<string[]>([]);
    const [eventsText, setEventsText] = useState("");
    const [enabled, setEnabled] = useState(true);
    const [thresholdGb, setThresholdGb] = useState("");
    const [editing, setEditing] = useState<NmWebhook | null>(null);
    const [detail, setDetail] = useState<NmWebhook | null>(null);
    const [secret, setSecret] = useState<SecretState>(null);
    const [busy, setBusy] = useState(false);

    const resetForm = () => {
        setUrl(""); setDescription(""); setEvents([]); setEventsText(""); setEnabled(true); setThresholdGb(""); setEditing(null);
    };

    const chosenEvents = () => (eventTypes?.length ? events : eventsText.split(",").map((s) => s.trim()).filter(Boolean));

    const save = () => void (async () => {
        setBusy(true);
        try {
            const thresholds = thresholdGb.trim() === "" ? undefined : [Math.round(Number(thresholdGb) * 1024 ** 3)];
            const result = await saveWebhook(nmOps, editing, {
                url: url.trim(),
                events: chosenEvents(),
                description: description.trim() || undefined,
                enabled,
                config: thresholds ? { balance: { thresholds_bytes: thresholds } } : undefined,
            });
            if (result.secret) setSecret({ value: result.secret });
            toast.ok(t("nodemaven.webhooks.saved"));
            resetForm();
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const beginEdit = (hook: NmWebhook) => {
        setEditing(hook);
        setUrl(hook.url);
        setDescription(hook.description ?? "");
        setEvents(hook.events);
        setEventsText(hook.events.join(", "));
        setEnabled(hook.enabled);
        setThresholdGb(hook.config?.balance?.thresholds_bytes?.[0] != null ? String(hook.config.balance.thresholds_bytes[0] / 1024 ** 3) : "");
    };

    const remove = (hook: NmWebhook) => void (async () => {
        if (!(await confirmDanger(t("nodemaven.webhooks.deleteTitle"), t("nodemaven.webhooks.deleteMessage", { url: hook.url }), t("nodemaven.webhooks.deleteConfirm")))) return;
        setBusy(true);
        try {
            await nmOps.deleteWebhook(hook.id);
            toast.ok(t("nodemaven.webhooks.deleted"));
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const rotate = (hook: NmWebhook) => void (async () => {
        if (!(await confirmDanger(t("nodemaven.webhooks.rotateTitle"), t("nodemaven.webhooks.rotateMessage"), t("nodemaven.webhooks.rotateConfirm")))) return;
        setBusy(true);
        try {
            const rotated = await nmOps.rotateWebhookSecret(hook.id);
            setSecret({ value: rotated.secret, previousValidUntil: rotated.previous_secret_valid_until ?? undefined });
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const view = (hook: NmWebhook) => void (async () => {
        try {
            setDetail(await nmOps.getWebhook(hook.id));
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        }
    })();

    const toggleEvent = (code: string, on: boolean) => setEvents((prev) => (on ? [...prev, code] : prev.filter((c) => c !== code)));

    return (
        <NmPanel id="webhooks" title={t("nodemaven.webhooks.title")} actions={<RefreshButton onClick={() => void reload()} loading={loading} />}>
            <NmRead>
                <NmErrorLine error={error} />
                {data && data.length === 0 && <NmEmpty text={t("nodemaven.webhooks.empty")} />}
                {data?.map((hook) => (
                    <div key={hook.id} className="flex flex-wrap items-center gap-3 border-b border-stroke-soft-200 pb-2 last:border-0">
                        <span className="min-w-0 break-all font-mono text-help text-text-strong-950">{hook.url}</span>
                        <span className="text-help text-text-sub-600">{hook.events.join(", ")}</span>
                        <span className="text-help text-text-sub-600">{hook.enabled ? t("nodemaven.webhooks.enabled") : t("nodemaven.webhooks.disabled")}</span>
                        <span className="ml-auto flex gap-2">
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => view(hook)}>{t("nodemaven.webhooks.view")}</Button>
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => beginEdit(hook)}>{t("nodemaven.webhooks.edit")}</Button>
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => rotate(hook)}>{t("nodemaven.webhooks.rotate")}</Button>
                            <Button variant="error" mode="stroke" size="xsmall" onClick={() => remove(hook)}>{t("nodemaven.webhooks.delete")}</Button>
                        </span>
                    </div>
                ))}
                {detail && (
                    <p className="m-0 text-help text-text-sub-600">
                        {t("nodemaven.webhooks.detail", {
                            url: detail.url,
                            created: detail.created_at,
                            last: detail.last_delivery ? `${detail.last_delivery.status} ${detail.last_delivery.at}` : t("nodemaven.account.none"),
                        })}
                    </p>
                )}
            </NmRead>
            <NmWrite>
                {secret && (
                    <NmOneTimeSecret
                        secret={secret.value}
                        note={secret.previousValidUntil ? t("nodemaven.webhooks.previousValid", { until: secret.previousValidUntil }) : undefined}
                        onDone={() => setSecret(null)}
                    />
                )}
                <div className="grid grid-cols-2 gap-3">
                    <Field label={t("nodemaven.webhooks.url")} value={url} onChange={setUrl} mono placeholder="https://" />
                    <Field label={t("nodemaven.webhooks.description")} value={description} onChange={setDescription} />
                </div>
                {eventTypes && eventTypes.length > 0 ? (
                    <div className="flex flex-col gap-1">
                        {eventTypes.map((type) => (
                            <Checkbox key={type.type} label={type.description || type.type} checked={events.includes(type.type)} onCheckedChange={(on) => toggleEvent(type.type, on)} />
                        ))}
                    </div>
                ) : (
                    <Field label={t("nodemaven.webhooks.events")} value={eventsText} onChange={setEventsText} placeholder={t("nodemaven.webhooks.eventsPlaceholder")} />
                )}
                <div className="grid grid-cols-2 gap-3">
                    <Field label={t("nodemaven.webhooks.thresholdGb")} value={thresholdGb} onChange={setThresholdGb} placeholder={t("nodemaven.webhooks.thresholdPlaceholder")} />
                    <FieldGroup label={t("nodemaven.webhooks.enabledLabel")}>
                        {(labelId) => <Switch aria-labelledby={labelId} checked={enabled} onChange={setEnabled} />}
                    </FieldGroup>
                </div>
                <div className="flex gap-2">
                    <Button variant="primary" mode="filled" size="xsmall" isLoading={busy} disabled={!url.trim() || chosenEvents().length === 0} onClick={save}>
                        {editing ? t("nodemaven.webhooks.save") : t("nodemaven.webhooks.create")}
                    </Button>
                    {editing && (
                        <Button variant="neutral" mode="stroke" size="xsmall" onClick={resetForm}>{t("nodemaven.common.cancel")}</Button>
                    )}
                </div>
            </NmWrite>
        </NmPanel>
    );
}
