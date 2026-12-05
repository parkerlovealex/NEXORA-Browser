import { create } from "zustand";
import { nmApi, type NmApi } from "../model/api.ts";
import { nmErrorFrom } from "../model/errors.ts";
import type { NmAccount, NmError, NmKeyStatus } from "../model/types.ts";

export type NmStatus = "idle" | "checking" | "ok" | "err";

export type NmAccountStore = {
    // null = the vault has not been asked yet. Only presence and a
    // masked hint ever land here — the key itself is write-only and
    // no state in this store can hold it.
    keyStatus: NmKeyStatus | null;
    account: NmAccount | null;
    status: NmStatus;
    error: NmError | null;
    loaded: boolean;

    init: () => Promise<void>;
    validate: () => Promise<void>;
    saveKey: (next: string) => Promise<void>;
    removeKey: () => Promise<void>;
};

/// The store, over an injectable client so tests drive it with a
/// fake (the production instance below uses the real `nm_*` seam).
export function createNmAccountStore(api: NmApi) {
    let initing = false;
    return create<NmAccountStore>((set, get) => ({
        keyStatus: null,
        account: null,
        status: "idle",
        error: null,
        loaded: false,

        init: async () => {
            // Once: a second call while the first is on its way
            // (React runs effects twice in development) would ask twice.
            if (get().loaded || initing) return;
            initing = true;
            try {
                const keyStatus = await api.keyStatus();
                set({ keyStatus, loaded: true });
                if (keyStatus.present) void get().validate();
            } catch (e) {
                set({ keyStatus: { present: false, hint: null }, loaded: true, error: nmErrorFrom(e) });
            } finally {
                initing = false;
            }
        },
        // Validate the stored key against GET /users/me (in Rust) and
        // pull the account facts.
        validate: async () => {
            set({ status: "checking", error: null });
            try {
                const account = await api.validateKey();
                set({ account, status: "ok" });
            } catch (e) {
                set({ account: null, status: "err", error: nmErrorFrom(e) });
            }
        },
        saveKey: async (next) => {
            try {
                await api.setKey(next.trim());
                set({ keyStatus: await api.keyStatus(), error: null });
                void get().validate();
            } catch (e) {
                set({ error: nmErrorFrom(e) });
            }
        },
        removeKey: async () => {
            try {
                await api.deleteKey();
                set({ keyStatus: { present: false, hint: null }, account: null, status: "idle", error: null });
            } catch (e) {
                set({ error: nmErrorFrom(e) });
            }
        },
    }));
}

export const useNmAccount = createNmAccountStore(nmApi);
