import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUaConfig, cloneUaConfig } from "./uaConfig.ts";

const CFG = {
  schema_version: 1,
  mode: "browser",
  selected: {
    catalog_release_id: "2026.11.28.3",
    platform: "windows",
    device_id: null,
    browser_id: "chrome",
    browser_version: "158.0.0.0",
    template_id: null,
  },
  custom_override: false,
};

test("a well-formed ua_config parses exactly", () => {
  assert.deepEqual(parseUaConfig(CFG), CFG);
  assert.deepEqual(parseUaConfig({ ...CFG, selected: null, origin: "legacy", custom_override: true }), {
    schema_version: 1,
    mode: "browser",
    selected: null,
    custom_override: true,
    origin: "legacy",
  });
});

test("malformed shapes read as legacy (null), never fabricated", () => {
  assert.equal(parseUaConfig(null), null);
  assert.equal(parseUaConfig("x"), null);
  assert.equal(parseUaConfig({ schema_version: 9, mode: "browser" }), null);
  assert.equal(parseUaConfig({ schema_version: 1, mode: "weird" }), null);
  assert.equal(parseUaConfig({ schema_version: 1, mode: "browser", selected: "x" }), null);
});

test("non-string selection fields coerce to null, not guesses", () => {
  const got = parseUaConfig({ schema_version: 1, mode: "application", selected: { browser_id: 5, platform: "android" } });
  assert.equal(got?.selected?.browser_id, null);
  assert.equal(got?.selected?.platform, "android");
  assert.equal(got?.custom_override, false);
});

test("clone is a deep copy", () => {
  const c = parseUaConfig(CFG)!;
  const copy = cloneUaConfig(c);
  copy.selected!.browser_id = "edge";
  assert.equal(c.selected?.browser_id, "chrome");
});
