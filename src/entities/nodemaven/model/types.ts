/** NodeMaven account facts, as the Rust layer returns them from
 *  `GET /users/me` — with the proxy password already masked there.
 *  The API key itself never crosses into JS at all: it is written to
 *  the OS credential vault through `nm_set_key` and read back by
 *  nobody (see src-tauri/src/nodemaven.rs). */
export type NmAccount = {
    email: string;
    proxyUsername: string;
    /** Fixed mask, never any part of the real password. */
    proxyPasswordMasked: string;
    hasProxyPassword: boolean;
    /** Traffic left, in bytes (the API's `data` field). */
    trafficLeftBytes: number;
    subscriptionStatus: string;
    trafficFrozen: boolean;
};

/** Whether a key is stored, and a masked hint for showing which one.
 *  This is all `nm_key_status` ever reveals: presence plus the last
 *  four characters. */
export type NmKeyStatus = { present: boolean; hint: string | null };

/** The typed error every `nm_*` command rejects with (Rust `NmError`,
 *  built from the NodeMaven OpenAPI error schemas). */
export type NmError = {
    kind:
        | "no_key"
        | "invalid_key"
        | "invalid_input"
        | "api"
        | "http"
        | "redirect"
        | "transport"
        | "vault"
        | "parse"
        | "unknown";
    /** HTTP status, when the error came from a response. */
    status: number | null;
    /** The API's machine-readable error code (OpenAPI `CodeEnum`), when sent. */
    code: string | null;
    message: string;
    retryable: boolean;
    /** Seconds to wait before retrying (rate limiting only). */
    retryAfter: number | null;
};
