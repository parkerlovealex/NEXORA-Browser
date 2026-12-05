import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button, Card, Checkbox, CopyButton } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { confirmModal } from "../../../shared/model/confirm";
import { toast } from "../../../shared/model/toast";
import { nmErrorFrom } from "../../../entities/nodemaven";

/// Shared pieces for the NodeMaven panels: a titled card, the
/// read/write split the panels keep (reads on top, the actions
/// that change the account below their own heading), and the
/// load/error plumbing every panel repeats.

export function NmPanel({ id, title, actions, children }: {
    id: string;
    title: string;
    actions?: ReactNode;
    children: ReactNode;
}) {
    return (
        <Card data-nm-panel={id} padding="sm" className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
                <h2 className="m-0 text-section-title text-text-strong-950">{title}</h2>
                {actions}
            </div>
            {children}
        </Card>
    );
}

export function NmRead({ children }: { children: ReactNode }) {
    const t = useT();
    return (
        <section className="flex flex-col gap-2">
            <h3 className="m-0 text-secondary font-medium text-text-soft-400">{t("nodemaven.common.read")}</h3>
            {children}
        </section>
    );
}

export function NmWrite({ children }: { children: ReactNode }) {
    const t = useT();
    return (
        <section className="flex flex-col gap-2 border-t border-stroke-soft-200 pt-3">
            <h3 className="m-0 text-secondary font-medium text-text-soft-400">{t("nodemaven.common.write")}</h3>
            {children}
        </section>
    );
}

export function NmEmpty({ text }: { text: string }) {
    return <p className="m-0 text-help text-text-sub-600">{text}</p>;
}

export function NmErrorLine({ error }: { error: unknown }) {
    if (!error) return null;
    return <p role="alert" className="m-0 text-help text-error-text">{nmErrorFrom(error).message}</p>;
}

export function failToast(title: string, error: unknown) {
    toast.fail({ title, detail: nmErrorFrom(error).message });
}

export function useNmLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<unknown>(null);
    const [loading, setLoading] = useState(false);
    const reload = useCallback(async () => {
        setLoading(true);
        try {
            setData(await load());
            setError(null);
        } catch (e) {
            setError(e);
        } finally {
            setLoading(false);
        }
        // The loader identity is the caller's inline closure; the
        // explicit deps are the contract.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps);
    useEffect(() => { void reload(); }, [reload]);
    return { data, setData, error, loading, reload };
}

export function RefreshButton({ onClick, loading }: { onClick: () => void; loading?: boolean }) {
    const t = useT();
    return (
        <Button variant="neutral" mode="stroke" size="xsmall" isLoading={loading} onClick={onClick}>
            {t("nodemaven.common.refresh")}
        </Button>
    );
}

/// Every destructive NodeMaven action goes through the same
/// explicit confirmation: the action names itself on the button.
export async function confirmDanger(title: string, message: string, confirmLabel: string): Promise<boolean> {
    return Boolean(await confirmModal({ title, message, confirmLabel, danger: true, alert: true }));
}

/// A provider secret shown exactly once. The value lives only in
/// the calling panel's component state until the user
/// acknowledges it; it is never written to storage, settings, or
/// diagnostics, and this component offers no way to re-read it.
export function NmOneTimeSecret({ secret, note, onDone }: { secret: string; note?: string; onDone: () => void }) {
    const t = useT();
    const [acknowledged, setAcknowledged] = useState(false);
    return (
        <div role="alert" className="flex flex-col gap-2 rounded-surface border border-stroke-soft-200 p-3">
            <span className="text-help font-medium text-text-strong-950">{t("nodemaven.secret.title")}</span>
            <span className="break-all font-mono text-help text-text-sub-600">{secret}</span>
            {note && <span className="text-help text-text-sub-600">{note}</span>}
            <div className="flex flex-wrap items-center gap-2">
                <CopyButton size="3xsmall" onCopy={async () => { await navigator.clipboard.writeText(secret); }} />
                <Checkbox label={t("nodemaven.secret.ack")} checked={acknowledged} onCheckedChange={setAcknowledged} />
                <Button variant="primary" mode="filled" size="xsmall" disabled={!acknowledged} onClick={onDone}>
                    {t("nodemaven.secret.done")}
                </Button>
            </div>
        </div>
    );
}
