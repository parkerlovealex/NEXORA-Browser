import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmPanelModel, saveWebhook, statisticsQuery, subUserCreateFromGb, subUserLimitUpdate } from "./panelActions.ts";
import type { NmOperations, NmWebhook } from "../../../entities/nodemaven/model/operations.ts";

/** The panels' action layer over a mocked operations client:
 *  byte conversions, date conversion, the webhook save flow, and
 *  the LLM panel's explicit-submit rule. */

function fakeOps(over: Partial<NmOperations> = {}) {
    const calls: { name: string; args: unknown[] }[] = [];
    const record = (name: string, result: unknown) => async (...args: unknown[]) => {
        calls.push({ name, args });
        return result;
    };
    const ops = {
        createSubUser: record("createSubUser", { success: true, payload: [], errors: {}, description: "" }),
        updateSubUser: record("updateSubUser", { success: true, payload: [], errors: {}, description: "" }),
        createWebhook: record("createWebhook", {
            id: "hook-1", url: "https://example.com/h", events: ["balance.low"], description: "", enabled: true,
            config: undefined, last_delivery: null, created_at: "2026-12-01T00:00:00Z", secret: "whsec_once",
        }),
        updateWebhook: record("updateWebhook", {
            id: "hook-1", url: "https://example.com/h", events: ["balance.low"], description: "alerts", enabled: false,
            config: undefined, last_delivery: null, created_at: "2026-12-01T00:00:00Z",
        }),
        getLlmBalance: record("getLlmBalance", { balance: 12 }),
        submitLlm: record("submitLlm", { request_id: "req-1", results: [] }),
        getLlmResults: record("getLlmResults", { request_id: "req-1", results: [] }),
        ...over,
    } as unknown as NmOperations;
    return { ops, calls };
}

test("sub-user creation converts the GB limit to bytes", () => {
    assert.deepEqual(subUserCreateFromGb({ username: " worker_one ", password: "password_1", limitGb: 5 }), {
        proxy_username: "worker_one",
        proxy_password: "password_1",
        is_traffic_limited: true,
        traffic_limit: 5368709120,
    });
    assert.deepEqual(subUserLimitUpdate("sub-1", null), { id: "sub-1", is_traffic_limited: false, traffic_limit: null });
    assert.deepEqual(subUserLimitUpdate("sub-1", 1), { id: "sub-1", is_traffic_limited: true, traffic_limit: 1073741824 });
});

test("statistics queries carry dd-mm-yyyy dates", () => {
    assert.deepEqual(statisticsQuery({ username: " owner ", start: "2026-12-01", end: "2026-12-05", source: "proxy" }), {
        proxy_username: "owner",
        start: "01-12-2026",
        end: "05-12-2026",
        request_source: "proxy",
    });
});

test("webhook create returns the one-time secret; update sends the complete object and returns none", async () => {
    const { ops, calls } = fakeOps();
    const created = await saveWebhook(ops, null, { url: "https://example.com/h", events: ["balance.low"] });
    assert.equal(created.secret, "whsec_once");

    const existing: NmWebhook = {
        id: "hook-1", url: "https://example.com/h", events: ["balance.low"], description: "alerts",
        enabled: true, config: { balance: { thresholds_bytes: [2048] } }, last_delivery: null,
        created_at: "2026-12-01T00:00:00Z",
    };
    const updated = await saveWebhook(ops, existing, { url: "https://example.com/h", events: ["balance.low"], enabled: false });
    assert.equal(updated.secret, null);
    const updateCall = calls.find((c) => c.name === "updateWebhook");
    assert.deepEqual(updateCall?.args[1], {
        url: "https://example.com/h",
        events: ["balance.low"],
        description: "alerts",
        enabled: false,
        config: { balance: { thresholds_bytes: [2048] } },
    });
});

test("the LLM model never submits on construction or balance refresh", async () => {
    const { ops, calls } = fakeOps();
    const model = new LlmPanelModel(ops);
    assert.equal(calls.length, 0);
    await model.refreshBalance();
    assert.equal(model.llmBalance, 12);
    assert.deepEqual(calls.map((c) => c.name), ["getLlmBalance"]);
    await model.submit({ questions: ["Best tools?"], platforms: ["chatgpt"], country: "US" });
    assert.deepEqual(calls.map((c) => c.name), ["getLlmBalance", "submitLlm"]);
    await model.refreshResults();
    assert.deepEqual(calls.map((c) => c.name), ["getLlmBalance", "submitLlm", "getLlmResults"]);
});

test("the LLM model refuses an empty submission before the transport", async () => {
    const { ops, calls } = fakeOps();
    const model = new LlmPanelModel(ops);
    await assert.rejects(model.submit({ questions: [], platforms: ["chatgpt"], country: "US" }));
    assert.equal(calls.length, 0);
});
