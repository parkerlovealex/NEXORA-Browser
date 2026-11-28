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

test("4.3c.1a: parsed config wins over a malformed stored block", () => {
  assert.deepEqual(uaConfigForStored(parseUaConfig(CFG), { ua_config: { schema_version: 9 } }), CFG);
});

test("4.3c.6 commit 3: an existing legacy profile's first save writes the legacy marker", () => {
  const got = uaConfigForStored(null, { navigator: {} }) as any;
  assert.deepEqual(got, { schema_version: 1, mode: "browser", selected: null, custom_override: false, origin: "legacy" });
  // It stays legacy-classified, and an ordinary edit does not change that.
  assert.equal(classifyUa(got), "legacy");
});

test("4.3c.6 commit 3: a legacy profile's second save keeps the marker", () => {
  const first = uaConfigForStored(null, { navigator: {} });
  const second = uaConfigForStored(parseUaConfig(first), { ua_config: first });
  assert.deepEqual(second, first);
  assert.equal(classifyUa(second), "legacy");
});

test("4.3c.6 commit 3: new profiles get engine-default / donor markers, never a selection", () => {
  const engine = uaConfigForStored(null, undefined, { isNew: true, fromDonor: false }) as any;
  assert.equal(engine.origin, "engine-default");
  assert.equal(engine.selected, null);
  assert.equal(classifyUa(engine), "normal");
  const donor = uaConfigForStored(null, undefined, { isNew: true, fromDonor: true }) as any;
  assert.equal(donor.origin, "donor");
  assert.equal(donor.selected, null);
});

test("4.3c.6 commit 3: a new donor profile with a catalog selection keeps it", () => {
  const cfg = parseUaConfig({ ...CFG, origin: "donor" });
  const got = uaConfigForStored(cfg, undefined, { isNew: true, fromDonor: true }) as any;
  assert.deepEqual(got.selected, CFG.selected);
  assert.equal(got.origin, "donor");
});

test("4.3c.6 commit 3: manual override + baseline survive serialization", () => {
  const cfg = parseUaConfig({
    schema_version: 1, mode: "browser", selected: null, custom_override: true,
    origin: "legacy",
    override_base: { user_agent: "Mozilla/5.0 Chrome/158.0.0.0", source: "stored" },
  });
  const got = uaConfigForStored(cfg, { navigator: {} }) as any;
  assert.equal(got.custom_override, true);
  assert.deepEqual(got.override_base, { user_agent: "Mozilla/5.0 Chrome/158.0.0.0", source: "stored" });
  assert.equal(classifyUa(got), "manual-override");
});

test("4.3c.6 commit 3: malformed preservation outranks the provenance markers", () => {
  const malformed = { schema_version: 9, mode: "browser", extra: [1, 2] };
  assert.deepEqual(uaConfigForStored(null, { ua_config: malformed }, { isNew: true, fromDonor: true }), malformed);
  assert.deepEqual(uaConfigForStored(null, { ua_config: malformed }, { isNew: false }), malformed);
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

test("4.3c.6 commit 3 correction: a legacy profile's manual override keeps origin legacy", () => {
  // The exact required serialization: an edit-time override config (no
  // origin yet) saved for an existing profile that had no ua_config.
  const formCfg = parseUaConfig({
    schema_version: 1, mode: "browser", selected: null, custom_override: true,
    override_base: { user_agent: "Mozilla/5.0 Chrome/158.0.0.0", source: "stored" },
  });
  const got = uaConfigForStored(formCfg, { navigator: {} }, { isNew: false }) as any;
  assert.equal(got.origin, "legacy");
  assert.equal(got.custom_override, true);
  assert.deepEqual(got.override_base, { user_agent: "Mozilla/5.0 Chrome/158.0.0.0", source: "stored" });
  assert.equal(got.selected, null);
  // The classifier's precedence: the override outranks the legacy origin.
  assert.equal(classifyUa(got), "manual-override");
});

test("4.3c.6 commit 3 correction: stamping never rewrites an existing config's origin", () => {
  // prev HAS a (valid, origin-less) key: the form config came from it.
  const storedCfg = { schema_version: 1, mode: "browser", selected: null, custom_override: false };
  const got = uaConfigForStored(parseUaConfig(storedCfg), { ua_config: storedCfg }, { isNew: false }) as any;
  assert.equal(got.origin, undefined);
  // prev has a MALFORMED key and the form somehow carries a config: the
  // form wins (4.3c.1a) but no origin is stamped over the malformed past.
  const malformed = { schema_version: 9 };
  const got2 = uaConfigForStored(parseUaConfig(CFG), { ua_config: malformed }, { isNew: false }) as any;
  assert.equal(got2.origin, undefined);
});

test("4.3c.6 commit 3 correction: a new profile's override config is stamped with its creation origin", () => {
  const formCfg = parseUaConfig({
    schema_version: 1, mode: "browser", selected: null, custom_override: true,
    override_base: { user_agent: "Mozilla/5.0 Chrome/158.0.0.0", source: "engine-default" },
  });
  const got = uaConfigForStored(formCfg, undefined, { isNew: true, fromDonor: false }) as any;
  assert.equal(got.origin, "engine-default");
  const gotDonor = uaConfigForStored(formCfg, undefined, { isNew: true, fromDonor: true }) as any;
  assert.equal(gotDonor.origin, "donor");
});
