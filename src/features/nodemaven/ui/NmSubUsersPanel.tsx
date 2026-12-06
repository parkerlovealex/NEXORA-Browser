import { useState } from "react";
import { Button, Checkbox } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { Field } from "../../../shared/ui/Field";
import { toast } from "../../../shared/model/toast";
import { bytesToGb, formatBytes, nmOps, type NmSubUser } from "../../../entities/nodemaven";
import { subUserCreateFromGb } from "../lib/panelActions.ts";
import { confirmDanger, failToast, NmEmpty, NmErrorLine, NmPanel, NmRead, NmWrite, RefreshButton, useNmLoad } from "./common.tsx";

/// The envelope's payload, as a list of rows: a single-user answer
/// wraps, a missing payload empties, and a non-object entry is
/// dropped — the list renders what it was actually given.
const asList = (payload: NmSubUser | NmSubUser[] | null | undefined): NmSubUser[] =>
    (Array.isArray(payload) ? payload : payload ? [payload] : [])
        .filter((u): u is NmSubUser => u !== null && typeof u === "object");

export function NmSubUsersPanel() {
    const t = useT();
    const { data, error, loading, reload } = useNmLoad(async () => asList((await nmOps.listSubUsers()).payload));
    const [username, setUsername] = useState("");
    const [password, setPassword] = useState("");
    const [limitGb, setLimitGb] = useState("");
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [edit, setEdit] = useState<{ id: string; username: string; password: string; limitGb: string } | null>(null);
    const [busy, setBusy] = useState(false);

    const act = async (fn: () => Promise<unknown>, okText: string) => {
        setBusy(true);
        try {
            await fn();
            toast.ok(okText);
            await reload();
        } catch (e) {
            failToast(t("nodemaven.common.failed"), e);
        } finally {
            setBusy(false);
        }
    };

    const create = () => void act(async () => {
        const limit = limitGb.trim() === "" ? null : Number(limitGb);
        await nmOps.createSubUser(subUserCreateFromGb({ username, password, limitGb: limit }));
        setUsername(""); setPassword(""); setLimitGb("");
    }, t("nodemaven.subusers.created"));

    const saveEdit = () => {
        if (!edit) return;
        void act(async () => {
            const limit = edit.limitGb.trim() === "" ? null : Number(edit.limitGb);
            await nmOps.updateSubUser({
                id: edit.id,
                ...(edit.username.trim() ? { proxy_username: edit.username.trim() } : {}),
                ...(edit.password ? { proxy_password: edit.password } : {}),
                ...(limit === null
                    ? { is_traffic_limited: false, traffic_limit: null }
                    : { is_traffic_limited: true, traffic_limit: Math.round(limit * 1024 ** 3) }),
            });
            setEdit(null);
        }, t("nodemaven.subusers.updated"));
    };

    const remove = (user: NmSubUser) => void (async () => {
        if (!(await confirmDanger(t("nodemaven.subusers.deleteTitle"), t("nodemaven.subusers.deleteMessage", { username: user.proxy_username }), t("nodemaven.subusers.deleteConfirm")))) return;
        await act(() => nmOps.deleteSubUser(user.id), t("nodemaven.subusers.deleted"));
    })();

    const reset = () => void (async () => {
        if (!selected.size) return;
        if (!(await confirmDanger(t("nodemaven.subusers.resetTitle"), t("nodemaven.subusers.resetMessage"), t("nodemaven.subusers.resetConfirm")))) return;
        await act(async () => {
            await nmOps.resetSubUsersUsage([...selected]);
            setSelected(new Set());
        }, t("nodemaven.subusers.resetDone"));
    })();

    const toggle = (id: string, on: boolean) => setSelected((prev) => {
        const next = new Set(prev);
        if (on) next.add(id); else next.delete(id);
        return next;
    });

    return (
        <NmPanel id="sub-users" title={t("nodemaven.subusers.title")} actions={<RefreshButton onClick={() => void reload()} loading={loading} />}>
            <NmRead>
                <NmErrorLine error={error} />
                {data && data.length === 0 && <NmEmpty text={t("nodemaven.subusers.empty")} />}
                {data?.map((u) => (
                    <div key={u.id} className="flex flex-wrap items-center gap-3 border-b border-stroke-soft-200 pb-2 last:border-0">
                        <Checkbox checked={selected.has(u.id)} onCheckedChange={(on) => toggle(u.id, on)} aria-label={t("nodemaven.subusers.select")} />
                        <span className="min-w-[128px] font-mono text-help text-text-strong-950">{u.proxy_username}</span>
                        <span className="text-help text-text-sub-600">{t("nodemaven.subusers.used", { used: formatBytes(u.used_traffic), limit: u.is_traffic_limited && u.traffic_limit != null ? formatBytes(u.traffic_limit) : t("nodemaven.subusers.unlimited") })}</span>
                        {u.is_default_user && <span className="text-help text-text-sub-600">{t("nodemaven.subusers.default")}</span>}
                        <span className="ml-auto flex gap-2">
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => setEdit({ id: u.id, username: u.proxy_username, password: "", limitGb: u.traffic_limit != null ? String(bytesToGb(u.traffic_limit)) : "" })}>
                                {t("nodemaven.subusers.edit")}
                            </Button>
                            <Button variant="error" mode="stroke" size="xsmall" onClick={remove.bind(null, u)}>
                                {t("nodemaven.subusers.delete")}
                            </Button>
                        </span>
                    </div>
                ))}
                <div>
                    <Button variant="neutral" mode="stroke" size="xsmall" disabled={!selected.size || busy} onClick={reset}>
                        {t("nodemaven.subusers.resetSelected")}
                    </Button>
                </div>
            </NmRead>
            <NmWrite>
                {edit ? (
                    <div className="flex flex-col gap-2">
                        <div className="grid grid-cols-3 gap-3">
                            <Field label={t("nodemaven.subusers.username")} value={edit.username} onChange={(v) => setEdit({ ...edit, username: v })} mono />
                            <Field label={t("nodemaven.subusers.newPassword")} value={edit.password} onChange={(v) => setEdit({ ...edit, password: v })} type="password" secret />
                            <Field label={t("nodemaven.subusers.limitGb")} value={edit.limitGb} onChange={(v) => setEdit({ ...edit, limitGb: v })} placeholder={t("nodemaven.subusers.limitPlaceholder")} />
                        </div>
                        <div className="flex gap-2">
                            <Button variant="primary" mode="filled" size="xsmall" isLoading={busy} onClick={saveEdit}>{t("nodemaven.subusers.saveEdit")}</Button>
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => setEdit(null)}>{t("nodemaven.common.cancel")}</Button>
                        </div>
                    </div>
                ) : (
                    <div className="flex flex-col gap-2">
                        <div className="grid grid-cols-3 gap-3">
                            <Field label={t("nodemaven.subusers.username")} value={username} onChange={setUsername} mono />
                            <Field label={t("nodemaven.subusers.password")} value={password} onChange={setPassword} type="password" secret />
                            <Field label={t("nodemaven.subusers.limitGb")} value={limitGb} onChange={setLimitGb} placeholder={t("nodemaven.subusers.limitPlaceholder")} />
                        </div>
                        <div>
                            <Button variant="primary" mode="filled" size="xsmall" isLoading={busy} disabled={!username.trim() || !password} onClick={create}>
                                {t("nodemaven.subusers.create")}
                            </Button>
                        </div>
                    </div>
                )}
            </NmWrite>
        </NmPanel>
    );
}
