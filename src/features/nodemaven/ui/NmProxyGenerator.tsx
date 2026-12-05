import { useEffect, useMemo, useState } from "react";
import { Button, SegmentControl, Switch } from "@proxyshard/shardx-ui-kit";
import { useT } from "../../../shared/i18n";
import { Field } from "../../../shared/ui/Field";
import { FieldGroup } from "../../../shared/ui/FieldGroup";
import { NumField } from "../../../shared/ui/NumField";
import { SelectField } from "../../../shared/ui/SelectField";
import { CopyField } from "../../../shared/ui/CopyField";
import { toast } from "../../../shared/model/toast";
import {
    buildProxyString,
    buildProxyUsername,
    generateSessionId,
    nmOps,
    useNmAccount,
    validateGeneratorConfig,
    type NmCapabilities,
    type NmCity,
    type NmConnectionType,
    type NmCountry,
    type NmIsp,
    type NmLocationCheck,
    type NmProtocol,
    type NmProxyType,
    type NmRegion,
    type NmSessionMode,
} from "../../../entities/nodemaven";
import { NmErrorLine, NmPanel, NmRead, NmWrite } from "./common.tsx";

type Loc = { code: string; name: string };
const locOptions = (items: Loc[]) => [
    { value: "", label: "" },
    ...items.map((x) => ({ value: x.code, label: x.name })),
];

/// The proxy generator. Targeting values come from the locations
/// API as the user drills down; the valid configuration surface
/// comes from /proxy-capabilities/ for the chosen product. The
/// account password is masked and never leaves Rust, so a usable
/// string and the location check need the proxy password typed
/// here: it lives only in this form, is never stored, and goes
/// only into the check request and the string on screen.
export function NmProxyGenerator() {
    const t = useT();
    const account = useNmAccount((s) => s.account);
    const [product, setProduct] = useState<NmProxyType>("residential");
    const [protocol, setProtocol] = useState<NmProtocol>("http");
    const [sessionMode, setSessionMode] = useState<NmSessionMode>("rotating");
    const [filter, setFilter] = useState<"medium" | "medium-speed-fast" | "speed-fast" | "none">("medium");
    const [capabilities, setCapabilities] = useState<NmCapabilities | null>(null);
    const [countries, setCountries] = useState<NmCountry[]>([]);
    const [regions, setRegions] = useState<NmRegion[]>([]);
    const [cities, setCities] = useState<NmCity[]>([]);
    const [isps, setIsps] = useState<NmIsp[]>([]);
    const [country, setCountry] = useState("");
    const [region, setRegion] = useState("");
    const [city, setCity] = useState("");
    const [isp, setIsp] = useState("");
    const [zip, setZip] = useState("");
    const [ipv4Only, setIpv4Only] = useState(false);
    const [sessionId, setSessionId] = useState("");
    const [ttl, setTtl] = useState(600);
    const [password, setPassword] = useState("");
    const [error, setError] = useState<unknown>(null);
    const [checking, setChecking] = useState(false);
    const [check, setCheck] = useState<NmLocationCheck | null>(null);

    const connectionType: NmConnectionType = product === "mobile" ? "mobile" : "residential";

    useEffect(() => {
        nmOps.proxyCapabilities(product)
            .then(setCapabilities)
            .catch((e) => setError(e));
        nmOps.locationCountries({ connection_type: connectionType, limit: 1000 })
            .then((r) => setCountries(r.results))
            .catch((e) => setError(e));
        // A product change starts the drill-down again.
        setCountry(""); setRegion(""); setCity(""); setIsp(""); setZip("");
    }, [product, connectionType]);

    useEffect(() => {
        setRegion(""); setCity(""); setIsp("");
        if (!country) { setRegions([]); return; }
        nmOps.locationRegions({ country__code: country, connection_type: connectionType, limit: 1000 })
            .then((r) => setRegions(r.results))
            .catch((e) => setError(e));
    }, [country, connectionType]);

    useEffect(() => {
        setCity(""); setIsp("");
        if (!country || !region) { setCities([]); return; }
        nmOps.locationCities({ country__code: country, region__code: region, connection_type: connectionType, limit: 1000 })
            .then((r) => setCities(r.results))
            .catch((e) => setError(e));
    }, [country, region, connectionType]);

    useEffect(() => {
        setIsp("");
        if (!country) { setIsps([]); return; }
        nmOps.locationIsps({ country__code: country, region__code: region || undefined, city__code: city || undefined, connection_type: connectionType, limit: 1000, offset: 0 })
            .then((r) => setIsps(r.isps))
            .catch(() => setIsps([]));
    }, [country, region, city, connectionType]);

    const cfg = useMemo(() => ({
        country: country || undefined,
        region: region || undefined,
        city: city || undefined,
        zip: zip || undefined,
        isp: isp || undefined,
        connectionType,
        ipv4Only,
        sessionMode,
        sessionId: sessionId || undefined,
        ttlSeconds: ttl,
        filter,
        protocol,
    }), [country, region, city, zip, isp, connectionType, ipv4Only, sessionMode, sessionId, ttl, filter, protocol]);

    const username = account ? buildProxyUsername(account.proxyUsername, cfg) : "";
    const shownPassword = password || account?.proxyPasswordMasked || "";
    const proxyString = username ? buildProxyString(username, shownPassword, protocol) : "";
    const problems = account ? validateGeneratorConfig({ ...cfg, username, password }) : ["username"];

    const runCheck = async () => {
        if (!account) return;
        if (problems.length) {
            toast.err(t("nodemaven.generator.incomplete"));
            return;
        }
        setChecking(true);
        setCheck(null);
        try {
            const result = await nmOps.checkProxyLocation({
                credentials: { username, password },
                config: {
                    proxy_type: product,
                    protocol,
                    session_mode: sessionMode,
                    ttl_seconds: sessionMode === "sticky" ? ttl : undefined,
                    targeting: {
                        country: country || undefined,
                        region: region || undefined,
                        city: city || undefined,
                        isp: isp || undefined,
                        zipcode: zip || undefined,
                    },
                },
                timeout_seconds: 30,
            });
            setCheck(result);
        } catch (e) {
            setError(e);
        } finally {
            setChecking(false);
        }
    };

    const protocolOptions = capabilities?.protocols?.length
        ? capabilities.protocols
        : ["http", "socks5"];
    const sessionOptions = capabilities && "session_modes" in capabilities && capabilities.session_modes.length
        ? capabilities.session_modes
        : ["rotating", "sticky", "no_rotation"];
    const sessionLabel = (m: string) => m === "sticky"
        ? t("nodemaven.generator.session.sticky")
        : m === "no_rotation"
            ? t("nodemaven.generator.session.no_rotation")
            : t("nodemaven.generator.session.rotating");

    return (
        <NmPanel id="generator" title={t("nodemaven.generator.title")}>
            <NmRead>
                <div className="grid grid-cols-2 gap-3">
                    <FieldGroup label={t("nodemaven.generator.product")}>
                        {(labelId) => (
                            <SegmentControl
                                aria-labelledby={labelId}
                                size="xsmall"
                                value={product}
                                items={[
                                    { value: "residential", label: t("nodemaven.generator.residential") },
                                    { value: "mobile", label: t("nodemaven.generator.mobile") },
                                    { value: "isp", label: t("nodemaven.generator.isp") },
                                ]}
                                onChange={(v) => setProduct(v as NmProxyType)}
                            />
                        )}
                    </FieldGroup>
                    <FieldGroup label={t("nodemaven.generator.protocol")}>
                        {(labelId) => (
                            <SegmentControl
                                aria-labelledby={labelId}
                                size="xsmall"
                                value={protocol}
                                items={protocolOptions.map((p) => ({ value: p, label: p.toUpperCase() }))}
                                onChange={(v) => setProtocol(v as NmProtocol)}
                            />
                        )}
                    </FieldGroup>
                    <SelectField label={t("nodemaven.generator.country")} value={country} onChange={setCountry} isSearchable options={locOptions(countries)} />
                    <SelectField label={t("nodemaven.generator.region")} value={region} onChange={setRegion} isSearchable options={locOptions(regions)} />
                    <SelectField label={t("nodemaven.generator.city")} value={city} onChange={setCity} isSearchable options={locOptions(cities)} />
                    <SelectField label={t("nodemaven.generator.isp")} value={isp} onChange={setIsp} isSearchable options={locOptions(isps)} />
                    <Field label={t("nodemaven.generator.zip")} value={zip} onChange={setZip} />
                    <SelectField
                        label={t("nodemaven.generator.session")}
                        value={sessionMode}
                        onChange={(v) => setSessionMode(v as NmSessionMode)}
                        options={sessionOptions.map((m) => ({ value: m, label: sessionLabel(m) }))}
                    />
                    <Field label={t("nodemaven.generator.sessionId")} value={sessionId} onChange={setSessionId} mono />
                    <NumField label={t("nodemaven.generator.ttl")} value={ttl} min={1} onChange={setTtl} />
                    <SelectField
                        label={t("nodemaven.generator.filter")}
                        value={filter}
                        onChange={(v) => setFilter(v as typeof filter)}
                        options={[
                            { value: "medium", label: t("nodemaven.generator.filter.medium") },
                            { value: "medium-speed-fast", label: t("nodemaven.generator.filter.mediumSpeed") },
                            { value: "speed-fast", label: t("nodemaven.generator.filter.speed") },
                            { value: "none", label: t("nodemaven.generator.filter.none") },
                        ]}
                    />
                    <FieldGroup label={t("nodemaven.generator.ipv4Only")}>
                        {(labelId) => <Switch aria-labelledby={labelId} checked={ipv4Only} onChange={setIpv4Only} />}
                    </FieldGroup>
                </div>
                <div className="flex flex-wrap gap-2">
                    <Button variant="neutral" mode="stroke" size="xsmall" onClick={() => setSessionId(generateSessionId())}>
                        {t("nodemaven.generator.newSession")}
                    </Button>
                </div>
                {account && (
                    <p className="m-0 text-help text-text-sub-600">
                        {t("nodemaven.generator.credentials", { username: account.proxyUsername, password: account.proxyPasswordMasked })}
                    </p>
                )}
                <CopyField label={t("nodemaven.generator.username")} value={username} />
                <CopyField label={t("nodemaven.generator.string")} value={proxyString} secret={Boolean(password)} />
            </NmRead>
            <NmWrite>
                <Field
                    label={t("nodemaven.generator.password")}
                    value={password}
                    onChange={setPassword}
                    type="password"
                    secret
                    placeholder={t("nodemaven.generator.passwordHint")}
                />
                <p className="m-0 text-help text-text-sub-600">{t("nodemaven.generator.passwordHelp")}</p>
                <div className="flex flex-wrap items-center gap-2">
                    <Button variant="primary" mode="filled" size="xsmall" isLoading={checking} disabled={!account} onClick={() => void runCheck()}>
                        {t("nodemaven.generator.check")}
                    </Button>
                    {problems.length > 0 && <span className="text-help text-text-sub-600">{t("nodemaven.generator.incomplete")}</span>}
                </div>
                {check && (
                    <div data-nm-check className="flex flex-col gap-1 text-help text-text-sub-600">
                        <span>{t("nodemaven.generator.checkStatus", { status: check.status })}</span>
                        <span>{t("nodemaven.generator.checkExit", { ip: check.exit_ip })}</span>
                        <span>{t("nodemaven.generator.checkObserved", { country: check.observed.country, region: check.observed.region, city: check.observed.city, isp: check.observed.isp })}</span>
                        <span>{t("nodemaven.generator.checkMatch", { match: check.location_match ? t("nodemaven.account.yes") : t("nodemaven.account.no") })}</span>
                        <span>{t("nodemaven.generator.checkLatency", { ms: check.latency_ms })}</span>
                        {check.mismatched.map((m) => (
                            <span key={m.level}>{t("nodemaven.generator.checkMismatch", { level: m.level, expected: m.expected, observed: m.observed })}</span>
                        ))}
                        {check.error_message && <span>{check.error_message}</span>}
                    </div>
                )}
                <NmErrorLine error={error} />
            </NmWrite>
        </NmPanel>
    );
}
