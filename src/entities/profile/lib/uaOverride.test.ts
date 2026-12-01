import { test } from "node:test";
import assert from "node:assert/strict";
import { uaEditConfig, uaClearOverride, uaRestoredBaseline, uaMaterializedConfig } from "./uaOverride.ts";
import { parseUaConfig, cloneUaConfig, classifyUa } from "../model/uaConfig.ts";
import { validateUaConsistency } from "./uaConsistency.ts";
import type { UaConfig } from "../model/types.ts";

const UA158 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const UA159 = UA158.replace("158.0.0.0", "159.0.0.0");
const SELECTION = {
  catalog_release_id: "2026.11.28.3",
  platform: "windows",
  device_id: null,
  browser_id: "chrome",
  browser_version: "158.0.8127.88",
  template_id: null,
};
const base = (over: Partial<UaConfig> = {}): UaConfig => ({
  schema_version: 1,
  mode: "browser",
  selected: null,
  custom_override: false,
  ...over,
});

test("first manual edit captures the baseline in effect before it", () => {
  const cfg = uaEditConfig(null, UA158, "stored", false);
  assert.equal(cfg?.custom_override, true);
  assert.deepEqual(cfg?.override_base, { user_agent: UA158, source: "stored" });
});

test("second manual edit preserves the original baseline", () => {
  const first = uaEditConfig(null, UA158, "donor", false);
  const second = uaEditConfig(first, UA159, "donor", false);
  assert.equal(second, first);
  assert.equal(second?.override_base?.user_agent, UA158);
});

test("restart and reload: the baseline survives a serialize/parse round trip", () => {
  const cfg = uaEditConfig(base({ selected: SELECTION }), UA158, "catalog", false);
  const reloaded = parseUaConfig(JSON.parse(JSON.stringify(cloneUaConfig(cfg!))));
  assert.equal(reloaded?.custom_override, true);
  assert.deepEqual(reloaded?.override_base, { user_agent: UA158, source: "catalog" });
});

test("clear override restores the original baseline and keeps the selection", () => {
  const cfg = uaEditConfig(base({ selected: SELECTION }), UA158, "catalog", false);
  const cleared = uaClearOverride(cfg, 158);
  assert.equal(cleared?.user_agent, UA158);
  assert.equal(cleared?.ua_config.custom_override, false);
  assert.equal(cleared?.ua_config.override_base, undefined);
  assert.deepEqual(cleared?.ua_config.selected, SELECTION);
});

test("clear after an engine update restores a current-compatible baseline", () => {
  const cfg = uaEditConfig(null, UA158, "engine-default", false);
  assert.equal(uaClearOverride(cfg, 159)?.user_agent, UA159);
  // Same engine: verbatim.
  assert.equal(uaRestoredBaseline(cfg, 158), UA158);
  // Unknown engine: verbatim, never fabricated.
  assert.equal(uaRestoredBaseline(cfg, null), UA158);
});

test("missing or malformed baseline: no unsafe clearing", () => {
  assert.equal(uaClearOverride(base({ custom_override: true }), 158), null);
  assert.equal(uaClearOverride(base({ custom_override: true, override_base: { user_agent: "", source: "stored" } }), 158), null);
  assert.equal(uaClearOverride(null, 158), null);
  assert.equal(uaClearOverride(base(), 158), null);
});

test("malformed stored config: edits create nothing, the block is left alone", () => {
  assert.equal(uaEditConfig(null, UA158, "stored", true), null);
  const cfg = base();
  assert.equal(uaEditConfig(cfg, UA158, "stored", true), cfg);
});

test("a non-Chromium baseline restores verbatim even across engines", () => {
  const ff = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
  const cfg = uaEditConfig(null, ff, "stored", false);
  assert.equal(uaClearOverride(cfg, 159)?.user_agent, ff);
});

test("materialization strips the override privilege and keeps the selection", () => {
  const donor = uaEditConfig(base({ selected: SELECTION, origin: "donor" }), UA158, "donor", false);
  const snapshot = JSON.parse(JSON.stringify(donor));
  const materialized = uaMaterializedConfig(donor);
  assert.equal(materialized?.custom_override, false);
  assert.equal(materialized?.override_base, undefined);
  assert.deepEqual(materialized?.selected, SELECTION);
  assert.equal(materialized?.origin, "donor");
  // The donor payload itself is byte-identical.
  assert.deepEqual(donor, snapshot);
  assert.equal(uaMaterializedConfig(null), null);
});

test("materialization of a legacy-origin donor yields a normal donor profile", () => {
  // GPT's edge case: legacy origin + override + null selection must not
  // classify as legacy after materialization (that would mean H1-only).
  const donor = uaEditConfig(base({ origin: "legacy" }), UA158, "stored", false);
  const snapshot = JSON.parse(JSON.stringify(donor));
  const materialized = uaMaterializedConfig(donor);
  assert.equal(materialized?.origin, "donor");
  assert.equal(materialized?.custom_override, false);
  assert.equal(materialized?.override_base, undefined);
  assert.equal(materialized?.selected, null);
  assert.equal(classifyUa(JSON.parse(JSON.stringify(materialized))), "normal");
  // Chrome 159 donor against engine 158: H2 blocks.
  const blocked = validateUaConsistency({ userAgent: UA159, uaConfig: materialized, engineMajor: 158 });
  assert.ok(blocked.some((f) => f.code === "H2" && f.severity === "error"));
  // A manual override created afterward, in the live profile, exempts.
  const liveOverride = uaEditConfig(materialized, UA159, "donor", false);
  const exempt = validateUaConsistency({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/160.0.0.0 Safari/537.36",
    uaConfig: liveOverride,
    engineMajor: 158,
  });
  assert.ok(!exempt.some((f) => f.code === "H2"));
  // The original donor is byte-identical.
  assert.deepEqual(donor, snapshot);
});

test("an incompatible donor cannot smuggle an H2 exemption through materialization", () => {
  // Donor carries Chrome 159 + an override recorded in a template session;
  // the installed engine is 158.
  const donorCfg = uaEditConfig(base({ origin: "donor" }), UA158, "donor", false);
  const materialized = uaMaterializedConfig(donorCfg);
  assert.equal(classifyUa(JSON.parse(JSON.stringify(materialized))), "normal");
  const blocked = validateUaConsistency({
    userAgent: UA159,
    uaConfig: materialized,
    engineMajor: 158,
  });
  assert.ok(blocked.some((f) => f.code === "H2" && f.severity === "error"));
  // A manual override made directly in the live profile earns the exemption.
  const liveOverride = uaEditConfig(materialized, UA159, "donor", false);
  const exempt = validateUaConsistency({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/160.0.0.0 Safari/537.36",
    uaConfig: liveOverride,
    engineMajor: 158,
  });
  assert.ok(!exempt.some((f) => f.code === "H2"));
});

import { uaBaseSource } from "./uaOverride.ts";

test("base source priority: catalog outranks a bound donor", () => {
  assert.equal(uaBaseSource({ catalogDerived: true, donorBound: true, existingProfile: true }), "catalog");
  assert.equal(uaBaseSource({ catalogDerived: true, donorBound: false, existingProfile: false }), "catalog");
});

test("base source priority: donor, then stored, then engine-default", () => {
  assert.equal(uaBaseSource({ catalogDerived: false, donorBound: true, existingProfile: true }), "donor");
  assert.equal(uaBaseSource({ catalogDerived: false, donorBound: false, existingProfile: true }), "stored");
  assert.equal(uaBaseSource({ catalogDerived: false, donorBound: false, existingProfile: false }), "engine-default");
});
