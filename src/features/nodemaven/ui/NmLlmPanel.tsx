import { useMemo, useState } from "react";
import { Button, Checkbox, Textarea } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { Field } from "../../../shared/ui/Field";
import { nmOps, splitQuestions, type NmLlmBatch } from "../../../entities/nodemaven";
import { LlmPanelModel } from "../lib/panelActions.ts";
import { NmEmpty, NmErrorLine, NmPanel, NmRead, NmWrite } from "./common.tsx";

const PLATFORMS = [
    { id: "chatgpt", name: "ChatGPT" },
    { id: "gemini", name: "Gemini" },
    { id: "perplexity", name: "Perplexity" },
] as const;
type Platform = (typeof PLATFORMS)[number]["id"];

/// AI Brand Visibility (the provider's LLM checks). The credit
/// balance shown here is the LLM balance only: it is a separate
/// figure from the account's proxy traffic and the two are never
/// added together. Nothing is submitted until the user presses
/// the submit button; opening or refreshing this panel only reads.
export function NmLlmPanel() {
    const t = useT();
    const model = useMemo(() => new LlmPanelModel(nmOps), []);
    const [balance, setBalance] = useState<number | null>(null);
    const [batch, setBatch] = useState<NmLlmBatch | null>(null);
    const [questions, setQuestions] = useState("");
    const [platforms, setPlatforms] = useState<Platform[]>(["chatgpt"]);
    const [country, setCountry] = useState("");
    const [region, setRegion] = useState("");
    const [city, setCity] = useState("");
    const [error, setError] = useState<unknown>(null);
    const [busy, setBusy] = useState(false);

    const refreshBalance = () => void (async () => {
        try {
            setBalance(await model.refreshBalance());
            setError(null);
        } catch (e) {
            setError(e);
        }
    })();

    const submit = () => void (async () => {
        setBusy(true);
        try {
            const result = await model.submit({
                questions: splitQuestions(questions),
                platforms,
                country,
                region: region || undefined,
                city: city || undefined,
            });
            setBatch(result);
            setError(null);
        } catch (e) {
            setError(e);
        } finally {
            setBusy(false);
        }
    })();

    const refreshResults = () => void (async () => {
        try {
            setBatch(await model.refreshResults());
            setError(null);
        } catch (e) {
            setError(e);
        }
    })();

    const togglePlatform = (id: Platform, on: boolean) =>
        setPlatforms((prev) => (on ? [...prev, id] : prev.filter((p) => p !== id)));

    return (
        <NmPanel id="llm" title={t("nodemaven.llm.title")} actions={
            <Button variant="neutral" mode="stroke" size="xsmall" onClick={refreshBalance}>{t("nodemaven.llm.refreshBalance")}</Button>
        }>
            <NmRead>
                <p className="m-0 text-help text-text-sub-600">
                    {t("nodemaven.llm.balanceLine", { balance: balance === null ? t("nodemaven.account.unknown") : String(balance) })}
                </p>
                <p className="m-0 text-help text-text-sub-600">{t("nodemaven.llm.balanceNote")}</p>
                {batch ? (
                    <div className="flex flex-col gap-2">
                        <p className="m-0 text-help text-text-sub-600">{t("nodemaven.llm.requestLine", { id: batch.request_id })}</p>
                        {batch.results.map((r, i) => (
                            <div key={`${r.question}-${r.platform}-${i}`} className="flex flex-col gap-1 border-b border-stroke-soft-200 pb-2 last:border-0">
                                <span className="text-help text-text-strong-950">{r.question}</span>
                                <span className="text-help text-text-sub-600">{t("nodemaven.llm.resultLine", { platform: r.platform, status: r.status })}</span>
                                {r.raw_response && <span className="text-help text-text-sub-600">{r.raw_response.slice(0, 400)}</span>}
                            </div>
                        ))}
                        <div>
                            <Button variant="neutral" mode="stroke" size="xsmall" onClick={refreshResults}>{t("nodemaven.llm.refreshResults")}</Button>
                        </div>
                    </div>
                ) : (
                    <NmEmpty text={t("nodemaven.llm.noBatch")} />
                )}
                <NmErrorLine error={error} />
            </NmRead>
            <NmWrite>
                <Textarea
                    label={t("nodemaven.llm.questions")}
                    value={questions}
                    onChange={(e) => setQuestions(e.target.value)}
                    rows={4}
                    placeholder={t("nodemaven.llm.questionsPlaceholder")}
                />
                <div className="flex flex-col gap-1">
                    {PLATFORMS.map((p) => (
                        <Checkbox key={p.id} label={p.name} checked={platforms.includes(p.id)} onCheckedChange={(on) => togglePlatform(p.id, on)} />
                    ))}
                </div>
                <div className="grid grid-cols-3 gap-3">
                    <Field label={t("nodemaven.generator.country")} value={country} onChange={setCountry} />
                    <Field label={t("nodemaven.generator.region")} value={region} onChange={setRegion} />
                    <Field label={t("nodemaven.generator.city")} value={city} onChange={setCity} />
                </div>
                <p className="m-0 text-help text-text-sub-600">{t("nodemaven.llm.submitNote")}</p>
                <div>
                    <Button variant="primary" mode="filled" size="xsmall" isLoading={busy} disabled={!questions.trim() || !platforms.length || !country.trim()} onClick={submit}>
                        {t("nodemaven.llm.submit")}
                    </Button>
                </div>
            </NmWrite>
        </NmPanel>
    );
}
