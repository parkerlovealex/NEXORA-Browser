import { test } from "node:test";
import assert from "node:assert/strict";
import { createNmApi, type NmInvoke } from "./api.ts";
import type { NmAccount, NmKeyStatus } from "./types.ts";

/** The nm_* invoke contract: command names, argument shapes, and
 *  the write-only key rule — nothing the client returns may carry
 *  the key it was given. All calls run against a recording stub;
 *  no Tauri runtime and no network are involved. */

const SECRET = "nm-live-abcdef1234567890";
const BAD_KEY = "bad key";

function stubInvoke(replies: Record<string, unknown>) {
    const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
    const inv: NmInvoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
        calls.push({ cmd, args });
        if (cmd in replies) return replies[cmd] as T;
        throw new Error(`unexpected command ${cmd}`);
    };
    return { inv, calls };
}

const ACCOUNT: NmAccount = {
    email: "owner@example.com",
    proxyUsername: "owner_example_com",
    proxyPasswordMasked: "••••••••",
    hasProxyPassword: true,
    trafficLeftBytes: 5368709120,
    subscriptionStatus: "active",
    trafficFrozen: false,
};

test("setKey writes through nm_set_key with the key as its only argument", async () => {
    const { inv, calls } = stubInvoke({ nm_set_key: undefined });
    const api = createNmApi(inv);
    await api.setKey(SECRET);
    assert.deepEqual(calls, [{ cmd: "nm_set_key", args: { key: SECRET } }]);
});

test("the client exposes no way to read the key back", () => {
    const api = createNmApi(async <T>() => undefined as T);
    assert.deepEqual(Object.keys(api).sort(), ["deleteKey", "keyStatus", "request", "setKey", "validateKey"]);
});

test("keyStatus and deleteKey hit their commands with no arguments", async () => {
    const status: NmKeyStatus = { present: true, hint: "••••7890" };
    const { inv, calls } = stubInvoke({ nm_key_status: status, nm_delete_key: undefined });
    const api = createNmApi(inv);
    assert.deepEqual(await api.keyStatus(), status);
    await api.deleteKey();
    assert.deepEqual(calls.map((c) => c.cmd), ["nm_key_status", "nm_delete_key"]);
    assert.ok(calls.every((c) => c.args === undefined));
});

test("validateKey returns the account facts the Rust layer produced", async () => {
    const { inv, calls } = stubInvoke({ nm_validate_key: ACCOUNT });
    const api = createNmApi(inv);
    const account = await api.validateKey();
    assert.deepEqual(account, ACCOUNT);
    assert.deepEqual(calls, [{ cmd: "nm_validate_key", args: undefined }]);
    // The masked password is a mask, and no field carries a secret.
    assert.ok(!JSON.stringify(account).includes(SECRET));
    assert.ok(!account.proxyPasswordMasked.includes("real-password"));
});

test("a rejection crosses the seam untouched, for the error mapper to type", async () => {
    const rejection = { kind: "invalid_key", status: 403, code: "invalid_api_key", message: BAD_KEY, retryable: false, retryAfter: null };
    const api = createNmApi(async () => {
        throw rejection;
    });
    await assert.rejects(api.validateKey(), (e: unknown) => e === rejection);
});

test("request crosses the generic nm_request seam without the key", async () => {
    const { inv, calls } = stubInvoke({ nm_request: { traffic_remaining: 42 } });
    const api = createNmApi(inv);
    const out = await api.request<{ traffic_remaining: number }>({
        method: "GET",
        path: "/account/balance/",
        query: { limit: 50, ipv4_only: true },
    });
    assert.deepEqual(out, { traffic_remaining: 42 });
    assert.deepEqual(calls, [{
        cmd: "nm_request",
        args: {
            method: "GET",
            path: "/account/balance/",
            query: { limit: 50, ipv4_only: true },
            body: null,
        },
    }]);
    assert.ok(!JSON.stringify(calls).includes(SECRET));
});
