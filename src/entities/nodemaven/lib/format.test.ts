import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildProxyString,
    buildProxyUsername,
    bytesToGb,
    completeWebhookUpdate,
    formatBytes,
    formatNmDate,
    formatTtl,
    gbToBytes,
    generateSessionId,
    splitQuestions,
    validateGeneratorConfig,
} from "./format.ts";
import type { NmWebhook } from "../model/operations.ts";

test("traffic limits convert between GB and bytes explicitly", () => {
    assert.equal(gbToBytes(1), 1073741824);
    assert.equal(gbToBytes(10), 10737418240);
    assert.equal(bytesToGb(5368709120), 5);
    assert.equal(formatBytes(1073741824), "1 GB");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.throws(() => gbToBytes(-1));
});

test("statistics dates are dd-mm-yyyy", () => {
    assert.equal(formatNmDate("2026-12-05"), "05-12-2026");
    assert.equal(formatNmDate("05-12-2026"), "05-12-2026");
    assert.equal(formatNmDate(new Date(2026, 0, 3)), "03-01-2026");
});

test("the proxy username follows the documented parameter order", () => {
    const name = buildProxyUsername("owner_example_com", {
        country: "us",
        region: "california",
        city: "Los Angeles",
        isp: "verizon",
        connectionType: "mobile",
        ipv4Only: true,
        sessionMode: "sticky",
        sessionId: "abc123def4567",
        ttlSeconds: 500,
        filter: "medium",
        protocol: "http",
    });
    assert.equal(
        name,
        "owner_example_com-country-us-region-california-city-los_angeles-isp-verizon-type-mobile-ipv4-true-sid-abc123def4567-ttl-8m20s-filter-medium",
    );
    assert.equal(formatTtl(3600), "1h");
    assert.equal(
        buildProxyString(name, "pw", "socks5"),
        `socks5://${name}:pw@gate.nodemaven.com:1080`,
    );
});

test("ZIP targeting replaces region and city in the username", () => {
    const name = buildProxyUsername("owner", {
        country: "us",
        zip: "90039",
        connectionType: "residential",
        sessionMode: "rotating",
        filter: "medium",
        protocol: "http",
    });
    assert.equal(name, "owner-country-us-zip-90039-filter-medium");
});

test("generator validation names what a check still needs", () => {
    assert.deepEqual(
        validateGeneratorConfig({
            username: "",
            password: "",
            connectionType: "residential",
            sessionMode: "sticky",
            protocol: "http",
        }),
        ["username", "password", "country", "session_id", "ttl_seconds"],
    );
    assert.deepEqual(
        validateGeneratorConfig({
            username: "owner-country-us",
            password: "pw",
            country: "us",
            zip: "90039",
            city: "chicago",
            connectionType: "residential",
            sessionMode: "rotating",
            protocol: "http",
        }),
        ["zip_scope"],
    );
});

test("session ids are thirteen characters from the injected source", () => {
    assert.equal(generateSessionId(() => 0), "aaaaaaaaaaaaa");
    assert.equal(generateSessionId(() => 0.999).length, 13);
});

test("a webhook update always sends the complete object", () => {
    const existing: NmWebhook = {
        id: "hook-1",
        url: "https://example.com/hook",
        events: ["balance.low"],
        description: "alerts",
        enabled: true,
        config: { balance: { thresholds_bytes: [1024] } },
        last_delivery: null,
        created_at: "2026-12-01T00:00:00Z",
    };
    assert.deepEqual(completeWebhookUpdate(existing, { enabled: false }), {
        url: "https://example.com/hook",
        events: ["balance.low"],
        description: "alerts",
        enabled: false,
        config: { balance: { thresholds_bytes: [1024] } },
    });
});

test("LLM questions split on lines and drop blanks", () => {
    assert.deepEqual(splitQuestions(" One \n\nTwo\n"), ["One", "Two"]);
});
