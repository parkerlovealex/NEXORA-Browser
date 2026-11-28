import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUaConfig, cloneUaConfig, uaConfigForStored } from "./uaConfig.ts";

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

test("4.3c.1a: a malformed stored ua_config is preserved verbatim on save", () => {
  const malformed = { schema_version: 9, mode: "browser", extra: [1, 2] };
  const got = uaConfigForStored(null, { ua_config: malformed });
  assert.deepEqual(got, malformed);
  // And it is a copy, not the live object.
  (got as any).extra.push(3);
  assert.deepEqual(malformed.extra, [1, 2]);
});

test("4.3c.1a: genuine legacy (no key) writes nothing; parsed config wins", () => {
  assert.equal(uaConfigForStored(null, { navigator: {} }), undefined);
  assert.equal(uaConfigForStored(null, undefined), undefined);
  assert.deepEqual(uaConfigForStored(parseUaConfig(CFG), { ua_config: { schema_version: 9 } }), CFG);
});
