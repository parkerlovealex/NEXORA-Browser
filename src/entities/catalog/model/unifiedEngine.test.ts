import { test } from "node:test";
import assert from "node:assert/strict";
import type { CatalogSnapshot } from "./catalogLoader.ts";
import { catalogRead, type CatalogRead } from "./catalogRead.ts";
import { generateUnifiedUa, resolveUnifiedTemplate } from "./unifiedEngine.ts";

/** Unified generation engine (v2.3.0 Stage 2B). Synthetic-dataset
 *  suite: the mechanics (token-driven reconstruction, independent
 *  version resolution, shared groups, frozen literals, template
 *  formats) and the enforcement (verified-only inside the engine,
 *  exclusions, fail-closed mappings) are proven here against
 *  hand-built records in the dataset's real shapes. Byte-exact
 *  reconstruction against the ORIGINAL approved fixtures of the
 *  published dataset is the env-gated real-artifact suite's job. */

function seg(overrides: Record<string, any>): any {
  return {
    segment_id: "s00",
    kind: "literal",
    text: null,
    token_name: null,
    roles: [],
    version_source: "none",
    version_group_id: null,
    version_format: null,
    frozen_value: null,
    platform_token_id: null,
    joiner: null,
    ...overrides,
  };
}
const lit = (segment_id: string, text: string) => seg({ segment_id, kind: "literal", text });
const plat = (segment_id: string, platform_token_id: string, version_format: string) =>
  seg({ segment_id, kind: "platform", roles: ["platform"], version_source: "os_version_token", version_format, platform_token_id });
const tok = (segment_id: string, token_name: string, joiner: string, version_source: string, extra: Record<string, any> = {}) =>
  seg({ segment_id, kind: "token", token_name, joiner, version_source, ...extra });
const frozen = (segment_id: string, token_name: string, value: string) =>
  tok(segment_id, token_name, "/", "frozen_literal", { roles: ["compatibility"], version_format: "frozen-literal", frozen_value: value });

function template(overrides: Record<string, any>): any {
  return {
    id: "tpl.test.chrome",
    os_id: "windows",
    browser_id: "chrome",
    variant: null,
    scope_status: "active",
    platform_token_id: "pt.test.win",
    actual_os_version: "10",
    ua_os_version_token: "10.0",
    engine_family: "blink",
    token_sequence: [],
    fixture: null,
    provenance: {},
    ...overrides,
  };
}

const CHROME_SEQUENCE = [
  lit("s01", "Mozilla/5.0 ("),
  plat("s02", "pt.test.win", "nt-version"),
  lit("s03", ") "),
  frozen("s04", "AppleWebKit", "537.36"),
  lit("s05", " (KHTML, like Gecko) "),
  tok("s06", "Chrome", "/", "browser_version", { roles: ["browser-version", "engine-version"], version_format: "reduced-major" }),
  lit("s07", " "),
  frozen("s08", "Safari", "537.36"),
];

const FIREFOX_SEQUENCE = [
  lit("s01", "Mozilla/5.0 ("),
  plat("s02", "pt.test.win", "nt-version"),
  lit("s03", "; "),
  tok("s04", "rv", ":", "shared_version_group", { roles: ["auxiliary", "browser-version"], version_group_id: "vg.browser", version_format: "major-minor" }),
  lit("s05", ") "),
  frozen("s06", "Gecko", "20100101"),
  lit("s07", " "),
  tok("s08", "Firefox", "/", "shared_version_group", { roles: ["browser-version"], version_group_id: "vg.browser", version_format: "major-minor" }),
];

const OPERA_SEQUENCE = [
  lit("s01", "Mozilla/5.0 ("),
  plat("s02", "pt.test.win", "nt-version"),
  lit("s03", ") "),
  frozen("s04", "AppleWebKit", "537.36"),
  lit("s05", " (KHTML, like Gecko) "),
  tok("s06", "Chrome", "/", "engine_version", { roles: ["engine-version"], version_format: "reduced-major" }),
  lit("s07", " "),
  frozen("s08", "Safari", "537.36"),
  lit("s09", " "),
  tok("s10", "OPR", "/", "browser_version", { roles: ["browser-version"], version_format: "reduced-major" }),
];

const YANDEX_SEQUENCE = [
  lit("s01", "Mozilla/5.0 ("),
  plat("s02", "pt.test.win", "nt-version"),
  lit("s03", ") "),
  frozen("s04", "AppleWebKit", "537.36"),
  lit("s05", " (KHTML, like Gecko) "),
  tok("s06", "Chrome", "/", "engine_version", { roles: ["engine-version"], version_format: "reduced-major" }),
  lit("s07", " "),
  tok("s08", "YaBrowser", "/", "browser_version", { roles: ["browser-version"], version_format: "full" }),
  lit("s09", " "),
  frozen("s10", "Yowser", "2.5"),
  lit("s11", " "),
  frozen("s12", "Safari", "537.36"),
];

const IPHONE_SEQUENCE = [
  lit("s01", "Mozilla/5.0 ("),
  plat("s02", "pt.test.iphone", "underscore"),
  lit("s03", ") "),
  frozen("s04", "AppleWebKit", "605.1.15"),
  lit("s05", " (KHTML, like Gecko) "),
  tok("s06", "Version", "/", "browser_version", { roles: ["browser-version"], version_format: "full" }),
  lit("s07", " "),
  tok("s08", "Mobile", "/", "frozen_literal", { roles: ["auxiliary"], version_format: "frozen-literal", frozen_value: "15E148" }),
  lit("s09", " "),
  frozen("s10", "Safari", "604.1"),
];

function dataset(overrides: { templates?: any[]; mappings?: any[]; candidates?: any[]; exclusions?: any[]; frozenWebkit?: string } = {}): any {
  const webkit = overrides.frozenWebkit ?? "537.36";
  const chromeSeq = CHROME_SEQUENCE.map((s) =>
    s.segment_id === "s04" || s.segment_id === "s08" ? { ...s, frozen_value: webkit } : s,
  );
  return {
    dataset: {
      catalog_version: "2099.01.01.9",
      schema_version: 1,
      verified_template_count: 0,
      candidate_count: 0,
      deferred_template_count: 0,
      total_known_combinations: 0,
    },
    sections: {
      operating_systems: [{ id: "windows" }, { id: "ios-iphone" }, { id: "android" }],
      browsers: [{ id: "chrome" }, { id: "firefox" }, { id: "opera" }, { id: "yandex" }, { id: "safari" }],
      platform_tokens: [
        { id: "pt.test.win", os_id: "windows", token_text: "Windows NT {os_version_token}; Win64; x64", os_version_token_format: "nt-version" },
        { id: "pt.test.iphone", os_id: "ios-iphone", token_text: "iPhone; CPU iPhone OS {os_version_token} like Mac OS X", os_version_token_format: "underscore" },
        { id: "pt.test.android", os_id: "android", token_text: "Linux; Android {os_version_token}", os_version_token_format: "plain" },
      ],
      ua_templates: overrides.templates ?? [
        template({ id: "tpl.test.chrome", token_sequence: chromeSeq }),
        template({ id: "tpl.test.firefox", browser_id: "firefox", engine_family: "gecko", token_sequence: FIREFOX_SEQUENCE }),
        template({ id: "tpl.test.opera", browser_id: "opera", token_sequence: OPERA_SEQUENCE }),
        template({ id: "tpl.test.yandex", browser_id: "yandex", token_sequence: YANDEX_SEQUENCE }),
        template({
          id: "tpl.test.iphone",
          os_id: "ios-iphone",
          browser_id: "safari",
          platform_token_id: "pt.test.iphone",
          actual_os_version: "18.7",
          ua_os_version_token: "18_7",
          engine_family: "webkit",
          token_sequence: IPHONE_SEQUENCE,
        }),
        template({ id: "tpl.test.deferred", os_id: "ios-ipad", browser_id: "safari", scope_status: "deferred", token_sequence: IPHONE_SEQUENCE }),
        template({ id: "tpl.test.nomapping", browser_id: "chrome", token_sequence: CHROME_SEQUENCE }),
      ],
      version_mappings: overrides.mappings ?? [
        { template_id: "tpl.test.chrome", coupling: ["same-value-two-tokens"], version_groups: [] },
        {
          template_id: "tpl.test.firefox",
          coupling: ["shared-version-source", "frozen-engine"],
          version_groups: [{ group_id: "vg.browser", source: "browser_version", member_segment_ids: ["s04", "s08"] }],
        },
        { template_id: "tpl.test.opera", coupling: ["independent"], version_groups: [] },
        { template_id: "tpl.test.yandex", coupling: ["independent"], version_groups: [] },
        { template_id: "tpl.test.iphone", coupling: ["frozen-engine"], version_groups: [] },
        { template_id: "tpl.test.deferred", coupling: ["frozen-engine"], version_groups: [] },
      ],
      webgl_references: [],
      screen_references: [],
      hardware_references: [],
      exclusions: overrides.exclusions ?? [
        { id: "excl.test.record", exclusion_kind: "record", os_id: null, browser_slug: null, materialization_prohibited: true },
        { id: "excl.combo.windows.safari", exclusion_kind: "combination", os_id: "windows", browser_slug: "safari", materialization_prohibited: true },
      ],
      version_sources: [],
      candidate_examples: overrides.candidates ?? [
        { id: "cand.test.edge", os_id: "android", browser_id: "edge", observation_status: "candidate" },
      ],
    },
  };
}

function readWith(unified: any, releaseId = "2099.01.01.9"): CatalogRead {
  const snapshot = {
    releaseId,
    releaseSequence: 9,
    signingStatus: "signed",
    artifacts: {
      desktop: { dataVersion: "x", schemaVersion: 1 },
      devices: { dataVersion: "x", schemaVersion: 2 },
      uaTemplates: { dataVersion: "x", schemaVersion: 1 },
    },
    counts: { androidDevices: 0, iosDevices: 0, templates: 0, verifiedTemplates: 0, candidateTemplates: 0 },
    desktop: null,
    devices: null,
    uaTemplates: null,
    unifiedCatalog: unified,
  } as unknown as CatalogSnapshot;
  return catalogRead(snapshot);
}

test("token-driven reconstruction: literals, platform token, frozen literals, reduced-major from a full version", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.chrome", { browserVersion: "150.0.7871.100" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
  );
  // The iOS compatibility literal exists only where a template declares it.
  assert.ok(!res.ua.includes("15E148"));
});

test("shared version group: one browser version feeds rv: and Firefox/, the frozen Gecko value stays frozen", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.firefox", { browserVersion: "144.0.1" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(res.ua, "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:144.0) Gecko/20100101 Firefox/144.0");
});

test("shared version group: a missing group source value fails closed", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.firefox", {});
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /browser version/);
});

test("shared version group: a mapping that does not declare the group fails closed", () => {
  const mappings = [
    { template_id: "tpl.test.firefox", coupling: ["shared-version-source"], version_groups: [] },
  ];
  const read = readWith(dataset({ mappings }));
  const res = generateUnifiedUa(read, "tpl.test.firefox", { browserVersion: "144.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /does not declare/);
});

test("browser and engine versions are independent: Opera's engine token takes the engine input, never the Opera version", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.opera", { browserVersion: "140.0.0.0", engineVersion: "157.0.0.0" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0",
  );
});

test("a missing engine version fails closed and is never inferred from the browser version", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.opera", { browserVersion: "140.0.0.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /never inferred from the browser version/);
});

test("template-specific version formatting: the Yandex browser version is rendered full, not reduced", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.yandex", { browserVersion: "26.10.0.0", engineVersion: "152.0.0.0" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 YaBrowser/26.10.0.0 Yowser/2.5 Safari/537.36",
  );
});

test("iOS compatibility token: 15E148 is emitted only from the template that declares the literal", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.iphone", { browserVersion: "27.0.1" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0.1 Mobile/15E148 Safari/604.1",
  );
});

test("explicit OS-version availability: a template with no recorded OS token fails until one is supplied", () => {
  const androidTemplate = template({
    id: "tpl.test.android",
    os_id: "android",
    browser_id: "chrome",
    platform_token_id: "pt.test.android",
    actual_os_version: null,
    ua_os_version_token: null,
    token_sequence: [
      lit("s01", "Mozilla/5.0 ("),
      plat("s02", "pt.test.android", "plain"),
      lit("s03", "; K)"),
    ],
  });
  const read = readWith(
    dataset({
      templates: [androidTemplate],
      mappings: [{ template_id: "tpl.test.android", coupling: [], version_groups: [] }],
    }),
  );
  const missing = generateUnifiedUa(read, "tpl.test.android", {});
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.error, /OS version token/);
  const supplied = generateUnifiedUa(read, "tpl.test.android", { osVersionToken: "13" });
  assert.equal(supplied.ok, true, JSON.stringify(supplied));
  if (supplied.ok) assert.equal(supplied.ua, "Mozilla/5.0 (Linux; Android 13; K)");
});

test("verified-only enforcement: candidate examples can never become generation templates", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "cand.test.edge", { browserVersion: "1.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /candidate example/);
});

test("verified-only enforcement: deferred records are inaccessible", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.deferred", { browserVersion: "1.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /deferred/);
});

test("exclusion enforcement: an excluded record id is prohibited", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "excl.test.record", {});
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /excluded record/);
});

test("exclusion enforcement: an excluded combination resolves to a failure, never a template", () => {
  const read = readWith(dataset());
  const res = resolveUnifiedTemplate(read, "windows", "safari");
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /excluded/);
});

test("an unknown template id fails closed", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.nope", {});
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no unified template/);
});

test("a template with no version mapping fails closed rather than guessing", () => {
  const read = readWith(dataset());
  const res = generateUnifiedUa(read, "tpl.test.nomapping", { browserVersion: "1.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no version mapping/);
});

test("a legacy-only snapshot has no unified generation: the engine never falls back to legacy data", () => {
  const snapshot = {
    releaseId: "2099.01.01.3",
    releaseSequence: 3,
    signingStatus: "unsigned",
    artifacts: {
      desktop: { dataVersion: "x", schemaVersion: 1 },
      devices: { dataVersion: "x", schemaVersion: 2 },
      uaTemplates: { dataVersion: "x", schemaVersion: 1 },
    },
    counts: { androidDevices: 0, iosDevices: 0, templates: 0, verifiedTemplates: 0, candidateTemplates: 0 },
    desktop: null,
    devices: null,
    uaTemplates: null,
  } as unknown as CatalogSnapshot;
  const read = catalogRead(snapshot);
  const res = generateUnifiedUa(read, "tpl.test.chrome", { browserVersion: "1.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no unified dataset/);
});

test("cross-sequence access is impossible: a facade serves only its own release's data", () => {
  const readA = readWith(dataset({ frozenWebkit: "537.36" }), "2099.01.01.9");
  const readB = readWith(dataset({ frozenWebkit: "999.99" }), "2099.01.02.1");
  const a = generateUnifiedUa(readA, "tpl.test.chrome", { browserVersion: "150.0.0.0" });
  const b = generateUnifiedUa(readB, "tpl.test.chrome", { browserVersion: "150.0.0.0" });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  if (a.ok) assert.ok(a.ua.includes("AppleWebKit/537.36") && !a.ua.includes("999.99"));
  if (b.ok) assert.ok(b.ua.includes("AppleWebKit/999.99") && !b.ua.includes("537.36"));
});

test("generation is pure: neither the snapshot nor the inputs are mutated", () => {
  const unified = dataset();
  const read = readWith(unified);
  const inputs = { browserVersion: "150.0.7871.100", engineVersion: null, osVersionToken: null };
  const before = JSON.stringify(unified);
  const res = generateUnifiedUa(read, "tpl.test.chrome", inputs);
  assert.equal(res.ok, true);
  assert.equal(JSON.stringify(unified), before);
  assert.deepEqual(inputs, { browserVersion: "150.0.7871.100", engineVersion: null, osVersionToken: null });
});

test("resolveUnifiedTemplate finds the one verified template for a pair", () => {
  const read = readWith(dataset());
  const res = resolveUnifiedTemplate(read, "windows", "opera");
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.template.id, "tpl.test.opera");
  const none = resolveUnifiedTemplate(read, "windows", "edge");
  assert.equal(none.ok, false);
  if (!none.ok) assert.match(none.error, /fails closed/);
});
