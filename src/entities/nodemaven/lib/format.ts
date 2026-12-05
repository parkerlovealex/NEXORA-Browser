import type { NmConnectionType, NmProtocol, NmSessionMode, NmWebhook, NmWebhookInput } from "../model/operations.ts";

export const GIB = 1024 ** 3;

export function gbToBytes(gb: number): number {
    if (!Number.isFinite(gb) || gb < 0) throw new Error("traffic GB must be a non-negative number");
    return Math.round(gb * GIB);
}

export function bytesToGb(bytes: number): number {
    return bytes / GIB;
}

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes)) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = Math.abs(bytes);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    const shown = unit === 0 ? Math.round(value).toString() : value.toFixed(value >= 100 ? 0 : 2).replace(/\.?0+$/, "");
    return `${bytes < 0 ? "-" : ""}${shown} ${units[unit]}`;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** NodeMaven statistics dates are dd-mm-yyyy. Date inputs use
 *  their local calendar day (the day the user picked); ISO dates
 *  are converted; an already formatted value passes through. */
export function formatNmDate(value: Date | string): string {
    if (value instanceof Date) {
        return `${pad2(value.getDate())}-${pad2(value.getMonth() + 1)}-${value.getFullYear()}`;
    }
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (iso) return `${iso[3]}-${iso[2]}-${iso[1]}`;
    if (/^\d{2}-\d{2}-\d{4}$/.test(value)) return value;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new Error("invalid statistics date");
    return formatNmDate(parsed);
}

export type ProxyGeneratorConfig = {
    country?: string;
    region?: string;
    city?: string;
    zip?: string;
    isp?: string;
    connectionType: NmConnectionType;
    ipv4Only?: boolean;
    sessionMode: NmSessionMode;
    sessionId?: string;
    ttlSeconds?: number;
    filter?: "medium" | "medium-speed-fast" | "speed-fast" | "none";
    protocol: NmProtocol;
};

const usernameValue = (value: string) => value.trim().toLowerCase().replace(/\s+/g, "_");

export function formatTtl(seconds: number): string {
    let rest = Math.floor(seconds);
    const hours = Math.floor(rest / 3600);
    rest %= 3600;
    const minutes = Math.floor(rest / 60);
    const secs = rest % 60;
    return `${hours ? `${hours}h` : ""}${minutes ? `${minutes}m` : ""}${secs ? `${secs}s` : ""}` || "0s";
}

/** Builds the targeting username in the dashboard's fixed order:
 *  country, region, city or ZIP, ISP, mobile type, IPv4, session,
 *  TTL, filter, no-rotation. */
export function buildProxyUsername(baseUsername: string, cfg: ProxyGeneratorConfig): string {
    let out = baseUsername.trim();
    const add = (key: string, value?: string) => {
        if (value && value.trim()) out += `-${key}-${usernameValue(value)}`;
    };
    add("country", cfg.country);
    add("region", cfg.region);
    if (cfg.zip) add("zip", cfg.zip);
    else add("city", cfg.city);
    add("isp", cfg.isp);
    if (cfg.connectionType === "mobile") out += "-type-mobile";
    if (cfg.ipv4Only) out += "-ipv4-true";
    if (cfg.sessionId) add("sid", cfg.sessionId);
    if (cfg.sessionMode === "sticky" && cfg.ttlSeconds) out += `-ttl-${formatTtl(cfg.ttlSeconds)}`;
    if (cfg.filter === "medium") out += "-filter-medium";
    if (cfg.filter === "medium-speed-fast") out += "-filter-medium-speed-fast";
    if (cfg.filter === "speed-fast") out += "-speed-fast";
    if (cfg.sessionMode === "no_rotation") out += "-norotate-true";
    return out;
}

export function buildProxyString(username: string, password: string, protocol: NmProtocol): string {
    const port = protocol === "socks5" ? 1080 : 8080;
    return `${protocol}://${username}:${password}@gate.nodemaven.com:${port}`;
}

export function generateSessionId(random: () => number = Math.random): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    return Array.from({ length: 13 }, () => alphabet[Math.min(alphabet.length - 1, Math.floor(random() * alphabet.length))]).join("");
}

export function validateGeneratorConfig(cfg: ProxyGeneratorConfig & { username: string; password: string }): string[] {
    const problems: string[] = [];
    if (!cfg.username.trim()) problems.push("username");
    if (!cfg.password) problems.push("password");
    if (!cfg.country) problems.push("country");
    if (cfg.zip && (cfg.region || cfg.city)) problems.push("zip_scope");
    if (cfg.sessionMode === "sticky") {
        if (!cfg.sessionId) problems.push("session_id");
        if (!cfg.ttlSeconds || cfg.ttlSeconds < 1) problems.push("ttl_seconds");
    }
    return problems;
}

/** Webhook updates are full replacements: every field of the
 *  stored webhook is sent, with the edit laid over it. Dropping a
 *  field would reset it on the server. */
export function completeWebhookUpdate(existing: NmWebhook, patch: Partial<NmWebhookInput>): NmWebhookInput {
    return {
        url: patch.url ?? existing.url,
        events: patch.events ?? [...existing.events],
        description: patch.description ?? existing.description,
        enabled: patch.enabled ?? existing.enabled,
        config: patch.config ?? existing.config,
    };
}

export function splitQuestions(text: string): string[] {
    return text.split(/\r?\n/).map((q) => q.trim()).filter(Boolean);
}
