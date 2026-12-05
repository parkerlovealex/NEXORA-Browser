import { useState } from "react";
import { Button } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { Field } from "../../../shared/ui/Field";
import { toast } from "../../../shared/model/toast";
import { nmOps, type NmApiKey } from "../../../entities/nodemaven";
import { confirmDanger, failToast, NmEmpty, NmErrorLine, NmOneTimeSecret, NmPanel, NmRead, NmWrite, RefreshButton, useNmLoad } from "./common.tsx";

export function NmApiKeysPanel() {
    const t = useT();
    const { data, error, loading, reload } = useNmLoad(async () => (await nmOps.listApiKeys()).results);
    const [name, setName] = useState("");
    const [expires, setExpires] = useState("");
    const [secret, setSecret] = useState<string | null>(null);
    const [detail, setDetail] = useState<NmApiKey | null>(null);
    const [busy, setBusy] = useState(false);

    const create = () => void (async () => {
        setBusy(true);
        try {
            const created = await nmOps.createApiKey({
                name: name.trim(),
                expires_at: expires ? new Date(expires).toISOString() : null,
            });
            setSecret(created.secret);
            setName("");
            setExpires("");
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const revoke = (key: NmApiKey) => void (async () => {
        if (!key.id) return;
        if (!(await confirmDanger(t("nodemaven.apikeys.revokeTitle"), t("nodemaven.apikeys.revokeMessage", { name: key.name }), t("nodemaven.apikeys.revokeConfirm")))) return;
        setBusy(true);
        try {
            await nmOps.revokeApiKey(key.id);
            toast.ok(t("nodemaven.apikeys.revoked"));
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const revokeAll = () => void (async () => {
        if (!(await confirmDanger(t("nodemaven.apikeys.revokeAllTitle"), t("nodemaven.apikeys.revokeAllMessage"), t("nodemaven.apikeys.revokeAllConfirm")))) return;
        setBusy(true);
        try {
            await nmOps.revokeAllApiKeys();
            toast.ok(t("nodemaven.apikeys.revokedAll"));
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    })();

    const view = (key: NmApiKey) => void (async () => {
        if (!key.id) return;
        try {
            setDetail(await nmOps.getApiKey(key.id));
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        }
    })();

    return (
        <NmPanel id="api-keys" title={t("nodemaven.apikeys.title")} actions={<RefreshButton onClick={() => void reload()} loading={loading} />}>
            <NmRead>
                <NmErrorLine error={error} />
                {data && data.length === 0 && <NmEmpty text={t("nodemaven.apikeys.empty")} />}
                {data?.map((key) => (
                    <div key={key.id} className="flex flex-wrap items-center gap-3 border-b border-stroke-soft-200 pb-2 last:border-0">
                        <span className="text-help text-text-strong-950">{key.name}</span>
                        <span className="text-help text-text-sub-600">{t("nodemaven.apikeys.line", { created: key.created_at, expires: key.expires_at ?? t("nodemaven.account.none"), state: key.enabled ? t("nodemaven.account.yes") : t("nodemaven.account.no") })}</span>
                        <span className="ml-auto flex gap-2">
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => view(key)}>{t("nodemaven.apikeys.view")}</Button>
                            <Button variant="error" mode="stroke" size="xsmall" onClick={() => revoke(key)}>{t("nodemaven.apikeys.revoke")}</Button>
                        </span>
                    </div>
                ))}
                {detail && (
                    <p className="m-0 text-help text-text-sub-600">
                        {t("nodemaven.apikeys.detail", { name: detail.name, created: detail.created_at, expires: detail.expires_at ?? t("nodemaven.account.none") })}
                    </p>
                )}
                <div>
                    <Button variant="error" mode="stroke" size="xsmall" disabled={busy || !data?.length} onClick={revokeAll}>
                        {t("nodemaven.apikeys.revokeAll")}
                    </Button>
                </div>
            </NmRead>
            <NmWrite>
                {secret && <NmOneTimeSecret secret={secret} onDone={() => setSecret(null)} />}
                <div className="grid grid-cols-2 gap-3">
                    <Field label={t("nodemaven.apikeys.name")} value={name} onChange={setName} />
                    <Field label={t("nodemaven.apikeys.expires")} value={expires} onChange={setExpires} type="datetime-local" />
                </div>
                <div>
                    <Button variant="primary" mode="filled" size="xsmall" isLoading={busy} disabled={!name.trim()} onClick={create}>
                        {t("nodemaven.apikeys.create")}
                    </Button>
                </div>
            </NmWrite>
        </NmPanel>
    );
}
