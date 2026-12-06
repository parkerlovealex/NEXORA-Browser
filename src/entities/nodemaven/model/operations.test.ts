import { test } from "node:test";
import assert from "node:assert/strict";
import type { NmApi, NmRequest } from "./api.ts";
import { createNmOperations } from "./operations.ts";

/** Every one of the 44 in-scope operations, driven through a
 *  recording fake transport: method, path, query and body are
 *  asserted from the OpenAPI contract. No network is involved. */

type Call = NmRequest;

function fakeApi() {
    const calls: Call[] = [];
    const api: NmApi = {
        setKey: async () => {},
        keyStatus: async () => ({ present: true, hint: "••••1234" }),
        deleteKey: async () => {},
        validateKey: async () => {
            throw new Error("not used here");
        },
        request: async <T>(req: NmRequest): Promise<T> => {
            calls.push(req);
            if (req.path === "/sub-users/") return { success: true, payload: [], errors: {}, description: "" } as T;
            if (req.path.startsWith("/locations/isps/")) return { country: "us", region: "", city: "", isps: [], regions: [], cities: [] } as T;
            if (req.path.startsWith("/locations/zipcodes/")) return { country: "us", region: "", cities: [], regions: [], results: [] } as T;
            if (req.path.startsWith("/locations/")) return { results: [] } as T;
            if (req.path === "/notifications/") return [] as T;
            if (req.path === "/llm/balance/") return { balance: 7 } as T;
            return { results: [] } as T;
        },
    };
    return { api, calls };
}

test("all 44 operations issue their documented method and path", async () => {
    const { api, calls } = fakeApi();
    const ops = createNmOperations(api);

    await ops.getAccount();
    await ops.getAccountBalance();
    await ops.getUsersMe();
    await ops.listApiKeys();
    await ops.createApiKey({ name: "Worker" });
    await ops.revokeAllApiKeys();
    await ops.getApiKey("key-1");
    await ops.revokeApiKey("key-1");
    await ops.locationsAllDoc();
    await ops.locationCountries();
    await ops.locationRegions({ country__code: "us" });
    await ops.locationCities({ country__code: "us", region__code: "california" });
    await ops.locationIsps({ country__code: "us", limit: 50, offset: 0 });
    await ops.locationIspsByRegion({ country__code: "us" });
    await ops.locationIspsByCity({ country__code: "us" });
    await ops.locationZipcodes({ country__code: "us" });
    await ops.locationZipcodesByRegion({ country__code: "us" });
    await ops.locationZipcodesByCity({ country__code: "us" });
    await ops.statisticsData({ proxy_username: "owner", start: "01-12-2026", end: "05-12-2026" });
    await ops.statisticsRequests({ proxy_username: "owner", period: "today" });
    await ops.statisticsDomains({ proxy_username: "owner", limit: 10 });
    await ops.listSubUsers();
    await ops.createSubUser({ proxy_username: "worker_one", proxy_password: "password_1" });
    await ops.updateSubUser({ id: "sub-1", traffic_limit: 1073741824 });
    await ops.deleteSubUser("sub-1");
    await ops.resetSubUsersUsage(["sub-1"]);
    await ops.listWhitelist();
    await ops.upsertWhitelist({ ip: "203.0.113.10", ports_count: 2, protocol: "HTTP", type: "residential" });
    await ops.getWhitelist("white-1");
    await ops.deleteWhitelist("white-1");
    await ops.webhookEventTypes();
    await ops.createWebhook({ url: "https://example.com/hook", events: ["balance.low"] });
    await ops.listWebhooks();
    await ops.getWebhook("hook-1");
    await ops.updateWebhook("hook-1", { url: "https://example.com/hook", events: ["balance.low"], description: "", enabled: true });
    await ops.rotateWebhookSecret("hook-1");
    await ops.deleteWebhook("hook-1");
    await ops.proxyCapabilities("residential");
    await ops.checkProxyLocation({
        credentials: { username: "owner-country-us", password: "proxy-password" },
        config: { proxy_type: "residential", protocol: "http", session_mode: "sticky", ttl_seconds: 600, targeting: { country: "us" } },
    });
    await ops.listNotifications();
    await ops.markNotificationRead("note-1");
    await ops.submitLlm({ questions: ["Best proxy tools?"], platforms: ["chatgpt"], locations: [{ country: "US" }] });
    await ops.getLlmResults("req-1");
    await ops.getLlmBalance();

    assert.equal(calls.length, 44);
    const seen = calls.map((c) => `${c.method} ${c.path}`);
    assert.deepEqual(seen, [
        "GET /account/",
        "GET /account/balance/",
        "GET /users/me",
        "GET /api-keys",
        "POST /api-keys",
        "POST /api-keys/revoke-all",
        "GET /api-keys/key-1",
        "DELETE /api-keys/key-1",
        "GET /locations/all-doc/",
        "GET /locations/countries/",
        "GET /locations/regions/",
        "GET /locations/cities/",
        "GET /locations/isps/",
        "GET /locations/isps/regions/",
        "GET /locations/isps/cities/",
        "GET /locations/zipcodes/",
        "GET /locations/zipcodes/regions/",
        "GET /locations/zipcodes/cities/",
        "GET /statistics/data/",
        "GET /statistics/requests/",
        "GET /statistics/domains/",
        "GET /sub-users/",
        "POST /sub-users/",
        "PUT /sub-users/",
        "DELETE /sub-users/",
        "POST /sub-users/reset/usage",
        "GET /whitelist/ips",
        "POST /whitelist/ip/upsert",
        "GET /whitelist/ip/white-1",
        "DELETE /whitelist/ip/white-1",
        "GET /webhooks/event-types",
        "POST /webhooks",
        "GET /webhooks",
        "GET /webhooks/hook-1",
        "PUT /webhooks/hook-1",
        "POST /webhooks/hook-1/rotate-secret",
        "DELETE /webhooks/hook-1",
        "GET /proxy-capabilities/",
        "POST /proxy-checks/location",
        "GET /notifications/",
        "DELETE /notifications/note-1",
        "POST /llm/submit/",
        "GET /llm/results/req-1/",
        "GET /llm/balance/",
    ]);
    // No checkout surface exists in the client.
    assert.ok(!seen.some((x) => x.includes("checkout") || x.includes("/products")));
});

test("location calls always carry pagination and the drill-down codes", async () => {
    const { api, calls } = fakeApi();
    const ops = createNmOperations(api);
    await ops.locationRegions({ country__code: "us" });
    assert.deepEqual(calls[0].query, { limit: 50, offset: 0, country__code: "us" });
});

test("sub-user delete uses the id query parameter, and reset sends the ids array", async () => {
    const { api, calls } = fakeApi();
    const ops = createNmOperations(api);
    await ops.deleteSubUser("sub-9");
    await ops.resetSubUsersUsage(["sub-9", "sub-10"]);
    assert.deepEqual(calls[0].query, { id: "sub-9" });
    assert.equal(calls[0].body, undefined);
    assert.deepEqual(calls[1].body, { ids: ["sub-9", "sub-10"] });
});

test("empty query values are dropped before the seam", async () => {
    const { api, calls } = fakeApi();
    const ops = createNmOperations(api);
    await ops.statisticsData({ proxy_username: "owner", timezone: "", period: undefined });
    assert.deepEqual(calls[0].query, { proxy_username: "owner" });
});

/** The notifications answer, shape by shape. The first case is
 *  the one a real account sends (captured on the owner's machine):
 *  the { success, payload, errors, description } envelope the
 *  client once read as a bare array — the mismatch that unmounted
 *  the whole app on section entry. Every shape must land as a
 *  plain item array; a shape nobody expected lands as an empty
 *  list, never as a non-array a render can trip on. */
test("listNotifications normalises every answer shape the provider can send", async () => {
    const one = { id: "nt-1" };
    const two = { id: "nt-2" };
    const shapes: Array<[unknown, unknown[]]> = [
        [{ success: true, payload: [one, two], errors: {}, description: "" }, [one, two]],
        [[one], [one]],
        [{ results: [two] }, [two]],
        [null, []],
        [{ unexpected: "shape" }, []],
        [{ success: true, payload: null, errors: {}, description: "" }, []],
        [{ success: true, payload: [one, null, "junk", 42, [1]], errors: {}, description: "" }, [one]],
    ];
    for (const [raw, expected] of shapes) {
        const api: NmApi = {
            setKey: async () => {},
            keyStatus: async () => ({ present: true, hint: "••••1234" }),
            deleteKey: async () => {},
            validateKey: async () => {
                throw new Error("not used here");
            },
            request: async <T>(): Promise<T> => raw as T,
        };
        const ops = createNmOperations(api);
        assert.deepEqual(await ops.listNotifications(), expected);
    }
});
