import { useEffect, useState } from "react";
import { Button, Card, Input } from "@proxyshard/shardx-ui-kit";
import { KeyIcon } from "../../../shared/icons";
import { useT } from "../../../shared/i18n";
import { DetailsCard, DetailRow } from "../../../shared/ui/DetailsCard";
import { toast } from "../../../shared/model/toast";
import {
    formatBytes,
    nmOps,
    useNmAccount,
    type NmAccountStatus,
    type NmAccountBalance,
} from "../../../entities/nodemaven";
import { confirmDanger, NmErrorLine } from "./common.tsx";

/// The API key card and, once a key validates, the account card.
/// The key field is write-only: it starts empty every time, its
/// draft is cleared on save, and the saved key is shown only as
/// the masked hint Rust returns. Nothing here can read a key back.
export function NmKeyCard() {
    const t = useT();
    const keyStatus = useNmAccount((s) => s.keyStatus);
    const account = useNmAccount((s) => s.account);
    const status = useNmAccount((s) => s.status);
    const error = useNmAccount((s) => s.error);
    const saveKey = useNmAccount((s) => s.saveKey);
    const removeKey = useNmAccount((s) => s.removeKey);
    const validate = useNmAccount((s) => s.validate);
    const [draft, setDraft] = useState("");
    const [changing, setChanging] = useState(false);
    const [accountStatus, setAccountStatus] = useState<NmAccountStatus | null>(null);
    const [balance, setBalance] = useState<NmAccountBalance | null>(null);
    const [factsError, setFactsError] = useState<unknown>(null);

    const loadFacts = async () => {
        try {
            const [s, b] = await Promise.all([nmOps.getAccount(), nmOps.getAccountBalance()]);
            setAccountStatus(s);
            setBalance(b);
            setFactsError(null);
        } catch (e) {
            setFactsError(e);
        }
    };
    useEffect(() => {
        if (status === "ok") void loadFacts();
        // loadFacts is stable enough for this trigger: it re-runs
        // when validation next succeeds.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status]);

    const save = async () => {
        await saveKey(draft);
        setDraft("");
        setChanging(false);
    };
    const remove = async () => {
        if (!(await confirmDanger(t("nodemaven.key.deleteTitle"), t("nodemaven.key.deleteMessage"), t("nodemaven.key.deleteConfirm")))) return;
        await removeKey();
        toast.ok(t("nodemaven.key.deleted"));
    };

    if (!keyStatus?.present) {
        return (
            <Card data-nm-key-setup padding="sm" className="flex flex-col gap-3">
                <div className="flex flex-col gap-1">
                    <h2 className="m-0 text-section-title text-text-strong-950">{t("nodemaven.key.setupTitle")}</h2>
                    <p className="m-0 max-w-[72ch] text-help text-text-sub-600">{t("nodemaven.key.setupHelp")}</p>
                </div>
                <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                        <Input
                            inputSize="xsmall"
                            secret
                            type="password"
                            aria-label={t("nodemaven.key.fieldLabel")}
                            leftIcon={<KeyIcon className="size-3.5" />}
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter" && draft.trim()) void save(); }}
                        />
                    </div>
                    <Button variant="primary" mode="filled" size="xsmall" disabled={!draft.trim()} isLoading={status === "checking"} onClick={() => void save()}>
                        {t("nodemaven.key.save")}
                    </Button>
                </div>
                <NmErrorLine error={error} />
            </Card>
        );
    }

    // The provider can send a null subscription (a traffic-only
    // account) or a null restriction list: both read as absent
    // facts here, never as a throw mid-render.
    const subscription = accountStatus?.subscription ?? null;
    const restrictions = accountStatus?.restrictions ?? [];

    return (
        <div className="flex flex-col gap-[12px]">
            <DetailsCard id="nodemaven-account" title={t("nodemaven.account.title")}>
                <DetailRow id="key" label={t("nodemaven.key.fieldLabel")}>
                    {keyStatus.hint ?? t("nodemaven.key.stored")}
                </DetailRow>
                {account && (
                    <>
                        <DetailRow id="email" label={t("nodemaven.account.email")} copy={{ value: account.email }}>
                            {account.email}
                        </DetailRow>
                        <DetailRow id="proxy-username" label={t("nodemaven.account.proxyUsername")} copy={{ value: account.proxyUsername }}>
                            {account.proxyUsername}
                        </DetailRow>
                        <DetailRow id="proxy-password" label={t("nodemaven.account.proxyPassword")}>
                            {account.proxyPasswordMasked}
                        </DetailRow>
                        <DetailRow id="traffic" label={t("nodemaven.account.balance")}>
                            {formatBytes(balance?.traffic_remaining ?? account.trafficLeftBytes)}
                        </DetailRow>
                        <DetailRow id="subscription" label={t("nodemaven.account.subscription")}>
                            {subscription?.plan_name
                                ? `${subscription.plan_name} (${subscription.status})`
                                : account.subscriptionStatus}
                        </DetailRow>
                        <DetailRow id="valid-until" label={t("nodemaven.account.validUntil")}>
                            {subscription?.valid_until ?? t("nodemaven.account.none")}
                        </DetailRow>
                        <DetailRow id="traffic-allowed" label={t("nodemaven.account.trafficAllowed")}>
                            {accountStatus ? (accountStatus.traffic_allowed ? t("nodemaven.account.yes") : t("nodemaven.account.no")) : t("nodemaven.account.unknown")}
                        </DetailRow>
                        <DetailRow id="frozen" label={t("nodemaven.account.frozen")}>
                            {account.trafficFrozen ? t("nodemaven.account.yes") : t("nodemaven.account.no")}
                        </DetailRow>
                        {restrictions.map((r) => (
                            <DetailRow key={r.code} id={`restriction-${r.code}`} label={r.code}>
                                {r.detail}
                            </DetailRow>
                        ))}
                    </>
                )}
            </DetailsCard>
            <NmErrorLine error={error ?? factsError} />
            <div className="flex flex-wrap items-center gap-2">
                <Button variant="neutral" mode="stroke" size="xsmall" isLoading={status === "checking"} onClick={() => { void validate(); void loadFacts(); }}>
                    {t("nodemaven.key.validate")}
                </Button>
                <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => setChanging((v) => !v)}>
                    {t("nodemaven.key.change")}
                </Button>
                <Button variant="error" mode="stroke" size="xsmall" onClick={() => void remove()}>
                    {t("nodemaven.key.delete")}
                </Button>
            </div>
            {changing && (
                <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                        <Input
                            inputSize="xsmall"
                            secret
                            type="password"
                            aria-label={t("nodemaven.key.newFieldLabel")}
                            leftIcon={<KeyIcon className="size-3.5" />}
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            onKeyDown={(e) => { if (e.key === "Enter" && draft.trim()) void save(); }}
                        />
                    </div>
                    <Button variant="primary" mode="filled" size="xsmall" disabled={!draft.trim()} isLoading={status === "checking"} onClick={() => void save()}>
                        {t("nodemaven.key.save")}
                    </Button>
                </div>
            )}
        </div>
    );
}
