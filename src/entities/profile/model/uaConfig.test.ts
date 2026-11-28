import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseUaConfig, cloneUaConfig, uaConfigForStored, classifyUa } from "./uaConfig.ts";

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

// The shared classifier fixtures are the parity contract with the Rust
// classifier (Phase 4.3c.6): same raw blocks, same classes.
const classifierFixtures = JSON.parse(
  readFileSync(new URL("../lib/ua-classifier-fixtures.json", import.meta.url), "utf8"),
) as { cases: { name: string; present: boolean; ua_config: unknown; expect: string }[] };

for (const c of classifierFixtures.cases) {
  test(`classifier fixture: ${c.name}`, () => {
    assert.equal(classifyUa(c.present ? c.ua_config : undefined), c.expect);
  });
}

test("parse: override_base and the new origins round-trip", () => {
  const parsed = parseUaConfig({
    schema_version: 1,
    mode: "browser",
    selected: null,
    custom_override: true,
    origin: "donor",
    override_base: { user_agent: "Mozilla/5.0 Chrome/158.0.0.0", source: "donor" },
  });
  assert.equal(parsed?.origin, "donor");
  assert.deepEqual(parsed?.override_base, { user_agent: "Mozilla/5.0 Chrome/158.0.0.0", source: "donor" });
  const bad = parseUaConfig({
    schema_version: 1, mode: "browser", selected: null, custom_override: true,
    override_base: { user_agent: "x", source: "guessed" },
  });
  assert.equal(bad, null);
});
