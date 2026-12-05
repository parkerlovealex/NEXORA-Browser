import { invoke } from "@tauri-apps/api/core";
import type { NmAccount, NmKeyStatus } from "./types.ts";

/** The invoke seam, stubbed in tests (the catalog client's fetcher
 *  seam, same idea). Every NodeMaven call goes through the Rust
 *  `nm_*` commands: the frontend never holds the API key and never
 *  talks to api.nodemaven.com itself. */
export type NmInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const defaultInvoke: NmInvoke = (cmd, args) => invoke(cmd, args);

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
};

export function createNmApi(inv: NmInvoke = defaultInvoke): NmApi {
    return {
        setKey: (key) => inv<void>("nm_set_key", { key }),
        keyStatus: () => inv<NmKeyStatus>("nm_key_status"),
        deleteKey: () => inv<void>("nm_delete_key"),
        validateKey: () => inv<NmAccount>("nm_validate_key"),
    };
}

export const nmApi = createNmApi();
