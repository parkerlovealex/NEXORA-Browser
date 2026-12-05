import { invoke } from "@tauri-apps/api/core";
import type { NmAccount, NmKeyStatus } from "./types.ts";

/** The invoke seam, stubbed in tests (the catalog client's fetcher
 *  seam, same idea). Every NodeMaven call goes through the Rust
 *  `nm_*` commands: the frontend never holds the API key and never
 *  talks to api.nodemaven.com itself. */
export type NmInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const defaultInvoke: NmInvoke = (cmd, args) => invoke(cmd, args);

export type NmHttpMethod = "GET" | "POST" | "PUT" | "DELETE";
export type NmQueryValue = string | number | boolean | null | undefined;
export type NmRequest = {
    method: NmHttpMethod;
    path: string;
    query?: Record<string, NmQueryValue>;
    body?: unknown;
};

export type NmApi = {
    /** Write-only: stores the key in the OS credential vault. There
     *  is deliberately no getter — the key cannot be read back. */
    setKey: (key: string) => Promise<void>;
    keyStatus: () => Promise<NmKeyStatus>;
    deleteKey: () => Promise<void>;
    /** Asks Rust to check the stored key against `GET /users/me`;
     *  the answer carries account facts with the proxy password
     *  already masked. */
    validateKey: () => Promise<NmAccount>;
    /** The generic Stage 2 transport. The frontend names an
     *  approved operation; Rust loads the vault key, refuses
     *  redirects, and masks proxy passwords in the answer. */
    request: <T>(req: NmRequest) => Promise<T>;
};

export function createNmApi(inv: NmInvoke = defaultInvoke): NmApi {
    return {
        setKey: (key) => inv<void>("nm_set_key", { key }),
        keyStatus: () => inv<NmKeyStatus>("nm_key_status"),
        deleteKey: () => inv<void>("nm_delete_key"),
        validateKey: () => inv<NmAccount>("nm_validate_key"),
        request: <T>(req: NmRequest) =>
            inv<T>("nm_request", {
                method: req.method,
                path: req.path,
                query: req.query ?? null,
                body: req.body ?? null,
            }),
    };
}

export const nmApi = createNmApi();
