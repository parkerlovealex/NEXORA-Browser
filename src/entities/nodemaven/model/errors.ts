import type { NmError } from "./types.ts";

const KINDS: ReadonlySet<string> = new Set([
    "no_key",
    "invalid_key",
    "invalid_input",
    "api",
    "http",
    "redirect",
    "transport",
    "vault",
    "parse",
    "unknown",
]);

const FALLBACK_MESSAGE = "NodeMaven request failed";

/// Turns whatever an `nm_*` invoke rejected with into the typed
/// `NmError`. The Rust commands reject with the serialized error
/// object itself; anything else (a plain string, a foreign object)
/// degrades to `kind: "unknown"` with its message kept when it has
/// one — never an invented detail.
export function nmErrorFrom(err: unknown): NmError {
    if (typeof err === "string") {
        return { kind: "unknown", status: null, code: null, message: err || FALLBACK_MESSAGE, retryable: false, retryAfter: null };
    }
    if (err !== null && typeof err === "object") {
        const e = err as Record<string, unknown>;
        if (typeof e.message === "string" && e.message) {
            const kind = typeof e.kind === "string" && KINDS.has(e.kind) ? e.kind : "unknown";
            return {
                kind: kind as NmError["kind"],
                status: typeof e.status === "number" ? e.status : null,
                code: typeof e.code === "string" ? e.code : null,
                message: e.message,
                retryable: e.retryable === true,
                retryAfter: typeof e.retryAfter === "number" ? e.retryAfter : null,
            };
        }
    }
    return { kind: "unknown", status: null, code: null, message: FALLBACK_MESSAGE, retryable: false, retryAfter: null };
}

/// Whether the failure means the key itself was refused, as opposed
/// to NodeMaven being unreachable or the account being limited: the
/// two ask for different fixes (the ProxyShard `keyRejected`, same
/// question for the new provider).
export function keyRejected(err: NmError): boolean {
    return err.kind === "invalid_key" || err.code === "invalid_api_key" || err.code === "authentication_required";
}
