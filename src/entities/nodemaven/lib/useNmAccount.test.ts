import { test } from "node:test";
import assert from "node:assert/strict";
import { createNmAccountStore } from "./useNmAccount.ts";
import type { NmApi } from "../model/api.ts";
import type { NmAccount, NmKeyStatus } from "../model/types.ts";

/** The account store over a fake client: state transitions for the
 *  key lifecycle, and the guarantee that the full key never lands
 *  in store state — it is write-only, so after `saveKey` the store
 *  holds presence and a hint, nothing more. */

const SECRET = "nm-live-abcdef1234567890";
const FORBIDDEN = "You do not have permission";
const ACCOUNT: NmAccount = {
    email: "owner@example.com",
    proxyUsername: "owner_example_com",
    proxyPasswordMasked: "••••••••",
    hasProxyPassword: true,
    trafficLeftBytes: 1024,
    subscriptionStatus: "active",
    trafficFrozen: false,
};

function fakeApi(over: Partial<NmApi> = {}) {
    const calls: string[] = [];
    let status: NmKeyStatus = { present: false, hint: null };
    const api: NmApi = {
        setKey: async (key) => {
            calls.push(`setKey:${key}`);
            status = { present: true, hint: `••••${key.slice(-4)}` };
        },
        keyStatus: async () => {
            calls.push("keyStatus");
            return status;
        },
        deleteKey: async () => {
            calls.push("deleteKey");
            status = { present: false, hint: null };
        },
        validateKey: async () => {
            calls.push("validateKey");
            return ACCOUNT;
        },
        request: async <T>() => {
            calls.push("request");
            return undefined as T;
        },
        ...over,
    };
    return { api, calls };
}

// The store validates in the background after init/saveKey; let the
// microtask queue drain before reading the settled state.
const settle = () => new Promise((r) => setTimeout(r, 0));

test("init with no key: loaded, idle, and no validation attempted", async () => {
    const { api, calls } = fakeApi();
    const store = createNmAccountStore(api);
    await store.getState().init();
    const s = store.getState();
    assert.equal(s.loaded, true);
    assert.deepEqual(s.keyStatus, { present: false, hint: null });
    assert.equal(s.status, "idle");
    assert.deepEqual(calls, ["keyStatus"]);
});

test("init with a stored key validates it and lands the account", async () => {
    const { api } = fakeApi({
        keyStatus: async () => ({ present: true, hint: "••••7890" }),
    });
    const store = createNmAccountStore(api);
    await store.getState().init();
    await settle();
    const s = store.getState();
    assert.equal(s.status, "ok");
    assert.deepEqual(s.account, ACCOUNT);
    assert.equal(s.error, null);
});

test("saveKey trims, stores, refreshes status and validates — and the key never enters the state", async () => {
    const { api, calls } = fakeApi();
    const store = createNmAccountStore(api);
    await store.getState().saveKey(`  ${SECRET}  `);
    await settle();
    assert.deepEqual(calls, [`setKey:${SECRET}`, "keyStatus", "validateKey"]);
    const s = store.getState();
    assert.deepEqual(s.keyStatus, { present: true, hint: "••••7890" });
    assert.equal(s.status, "ok");
    assert.ok(!JSON.stringify(s).includes(SECRET), "the full key must not appear anywhere in store state");
});

test("a refused key lands as a typed error, not a string", async () => {
    const refusal = { kind: "invalid_key", status: 403, code: null, message: FORBIDDEN, retryable: false, retryAfter: null };
    const { api } = fakeApi({
        keyStatus: async () => ({ present: true, hint: "••••7890" }),
        validateKey: async () => {
            throw refusal;
        },
    });
    const store = createNmAccountStore(api);
    await store.getState().validate();
    const s = store.getState();
    assert.equal(s.status, "err");
    assert.equal(s.account, null);
    assert.deepEqual(s.error, refusal);
});

test("removeKey clears presence, account and status", async () => {
    const { api, calls } = fakeApi({
        keyStatus: async () => ({ present: true, hint: "••••7890" }),
    });
    const store = createNmAccountStore(api);
    await store.getState().init();
    await settle();
    assert.equal(store.getState().status, "ok");
    await store.getState().removeKey();
    const s = store.getState();
    assert.deepEqual(s.keyStatus, { present: false, hint: null });
    assert.equal(s.account, null);
    assert.equal(s.status, "idle");
    assert.ok(calls.includes("deleteKey"));
});
