import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCatalogSnapshot, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogRead } from "../../catalog/model/catalogRead.ts";
import { catalogEngineVersion } from "./catalogEngine.ts";
import { desktopCatalogOptions } from "./catalogPicker.ts";
import { generateBrowserUa } from "./uaGenerator.ts";
import type { UaSelection } from "../model/types.ts";

/** Unified routing in generateBrowserUa (v2.3.0 Stage 2B). The
 *  bundled snapshot (a genuinely legacy-only release) is grafted
 *  with a synthetic unified dataset in the published dataset's
 *  real shapes, so the SAME generator entry point can be observed
 *  on both kinds of snapshot: with a unified dataset the desktop
 *  path is the unified engine's, authoritatively; without one the
 *  legacy construction is untouched. Byte-exact generation against
 *  the published dataset itself is the real-artifact suite's job. */

const readBundled = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../../../../public/catalog/${name}`, import.meta.url)));

async function loadBundledSnapshot(): Promise<CatalogSnapshot> {
  const res = await loadCatalogSnapshot({
    manifest: readBundled("catalog-manifest.json"),
    desktop: readBundled("desktop-catalog.json"),
    devices: readBundled("devices.json"),
    uaTemplates: readBundled("ua_templates.json"),
  });
  if (!res.ok) throw new Error(res.error);
  return res.snapshot;
}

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
const tok = (segment_id: string, token_name: string, version_source: string, extra: Record<string, any> = {}) =>
  seg({ segment_id, kind: "token", token_name, joiner: "/", version_source, ...extra });
const frozen = (segment_id: string, token_name: string, value: string) =>
  tok(segment_id, token_name, "frozen_literal", { roles: ["compatibility"], version_format: "frozen-literal", frozen_value: value });

function syntheticUnifiedDataset(): any {
  const winPlat = plat("s02", "pt.windows.win64-x64", "nt-version");
  const chromeSeq = [
    lit("s01", "Mozilla/5.0 ("),
    winPlat,
    lit("s03", ") "),
    frozen("s04", "AppleWebKit", "537.36"),
    lit("s05", " (KHTML, like Gecko) "),
    tok("s06", "Chrome", "browser_version", { roles: ["browser-version", "engine-version"], version_format: "reduced-major" }),
    lit("s07", " "),
    frozen("s08", "Safari", "537.36"),
  ];
  const firefoxSeq = [
    lit("s01", "Mozilla/5.0 ("),
    winPlat,
    lit("s03", "; "),
    seg({ segment_id: "s04", kind: "token", token_name: "rv", joiner: ":", roles: ["auxiliary", "browser-version"], version_source: "shared_version_group", version_group_id: "vg.browser", version_format: "major-minor" }),
    lit("s05", ") "),
    frozen("s06", "Gecko", "20100101"),
    lit("s07", " "),
    tok("s08", "Firefox", "shared_version_group", { roles: ["browser-version"], version_group_id: "vg.browser", version_format: "major-minor" }),
  ];
  const operaSeq = [
    lit("s01", "Mozilla/5.0 ("),
    winPlat,
    lit("s03", ") "),
    frozen("s04", "AppleWebKit", "537.36"),
    lit("s05", " (KHTML, like Gecko) "),
    tok("s06", "Chrome", "engine_version", { roles: ["engine-version"], version_format: "reduced-major" }),
    lit("s07", " "),
    frozen("s08", "Safari", "537.36"),
    lit("s09", " "),
    tok("s10", "OPR", "browser_version", { roles: ["browser-version"], version_format: "reduced-major" }),
  ];
  const yandexSeq = [
    lit("s01", "Mozilla/5.0 ("),
    winPlat,
    lit("s03", ") "),
    frozen("s04", "AppleWebKit", "537.36"),
    lit("s05", " (KHTML, like Gecko) "),
    tok("s06", "Chrome", "engine_version", { roles: ["engine-version"], version_format: "reduced-major" }),
    lit("s07", " "),
    frozen("s08", "Safari", "537.36"),
    lit("s09", " "),
    tok("s10", "YaBrowser", "browser_version", { roles: ["browser-version"], version_format: "full" }),
  ];
  const androidChromeSeq = [
    lit("s01", "Mozilla/5.0 ("),
    plat("s02", "pt.android.chrome", "plain"),
    lit("s03", "; K"),
    lit("s04", ") "),
    frozen("s05", "AppleWebKit", "537.36"),
    lit("s06", " (KHTML, like Gecko) "),
    tok("s07", "Chrome", "browser_version", { roles: ["browser-version", "engine-version"], version_format: "reduced-major" }),
    lit("s08", " Mobile "),
    frozen("s09", "Safari", "537.36"),
  ];
  const androidFirefoxSeq = [
    lit("s01", "Mozilla/5.0 ("),
    plat("s02", "pt.android.firefox", "plain"),
    lit("s03", "; "),
    seg({ segment_id: "s04", kind: "token", token_name: "rv", joiner: ":", roles: ["auxiliary", "browser-version"], version_source: "shared_version_group", version_group_id: "vg.browser", version_format: "major-minor" }),
    lit("s05", ") "),
    tok("s06", "Gecko", "shared_version_group", { roles: ["browser-version"], version_group_id: "vg.browser", version_format: "major-minor" }),
    lit("s07", " "),
    tok("s08", "Firefox", "shared_version_group", { roles: ["browser-version"], version_group_id: "vg.browser", version_format: "major-minor" }),
  ];
  const safariSeq = [
    lit("s01", "Mozilla/5.0 ("),
    plat("s02", "pt.macos.intel", "underscore"),
    lit("s03", ") "),
    frozen("s04", "AppleWebKit", "605.1.15"),
    lit("s05", " (KHTML, like Gecko) "),
    tok("s06", "Version", "browser_version", { roles: ["browser-version"], version_format: "major-minor" }),
    lit("s07", " "),
    frozen("s08", "Safari", "605.1.15"),
  ];
  const tpl = (overrides: Record<string, any>): any => ({
    variant: null,
    scope_status: "active",
    actual_os_version: "10",
    ua_os_version_token: "10.0",
    fixture: null,
    provenance: {},
    ...overrides,
  });
  return {
    dataset: {
      catalog_version: "2026.11.28.3",
      schema_version: 1,
      verified_template_count: 7,
      candidate_count: 3,
      deferred_template_count: 0,
      total_known_combinations: 10,
    },
    sections: {
      operating_systems: [{ id: "windows" }, { id: "macos" }, { id: "android" }],
      browsers: [{ id: "chrome" }, { id: "firefox" }, { id: "opera" }, { id: "safari" }, { id: "edge" }, { id: "yandex" }],
      platform_tokens: [
        { id: "pt.windows.win64-x64", os_id: "windows", token_text: "Windows NT {os_version_token}; Win64; x64", os_version_token_format: "nt-version" },
        { id: "pt.macos.intel", os_id: "macos", token_text: "Macintosh; Intel Mac OS X {os_version_token}", os_version_token_format: "underscore" },
        { id: "pt.android.chrome", os_id: "android", token_text: "Linux; Android {os_version_token}", os_version_token_format: "plain" },
        { id: "pt.android.firefox", os_id: "android", token_text: "Android {os_version_token}; Mobile", os_version_token_format: "plain" },
      ],
      ua_templates: [
        tpl({ id: "tpl.windows.chrome", os_id: "windows", browser_id: "chrome", platform_token_id: "pt.windows.win64-x64", engine_family: "blink", token_sequence: chromeSeq }),
        tpl({ id: "tpl.windows.firefox", os_id: "windows", browser_id: "firefox", platform_token_id: "pt.windows.win64-x64", engine_family: "gecko", token_sequence: firefoxSeq }),
        tpl({
          id: "tpl.windows.opera", os_id: "windows", browser_id: "opera", platform_token_id: "pt.windows.win64-x64", engine_family: "blink", token_sequence: operaSeq,
          fixture: { ua_string: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0", browser_version: "140.0.0.0", engine_version: "157.0.0.0", os_version_token: "10.0" },
        }),
        tpl({
          id: "tpl.windows.yandex", os_id: "windows", browser_id: "yandex", platform_token_id: "pt.windows.win64-x64", engine_family: "blink", token_sequence: yandexSeq,
          fixture: { ua_string: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 YaBrowser/26.10.0.0", browser_version: "26.10.0.0", engine_version: "152.0.0.0", os_version_token: "10.0" },
        }),
        tpl({ id: "tpl.android.chrome", os_id: "android", browser_id: "chrome", platform_token_id: "pt.android.chrome", engine_family: "blink", ua_os_version_token: "10", token_sequence: androidChromeSeq }),
        tpl({ id: "tpl.android.firefox", os_id: "android", browser_id: "firefox", platform_token_id: "pt.android.firefox", engine_family: "gecko", actual_os_version: "13", ua_os_version_token: "13", token_sequence: androidFirefoxSeq }),
        tpl({
          id: "tpl.macos.safari",
          os_id: "macos",
          browser_id: "safari",
          platform_token_id: "pt.macos.intel",
          engine_family: "webkit",
          actual_os_version: "10.15",
          ua_os_version_token: "10_15_7",
          token_sequence: safariSeq,
        }),
      ],
      version_mappings: [
        { template_id: "tpl.windows.chrome", coupling: ["same-value-two-tokens"], version_groups: [] },
        {
          template_id: "tpl.windows.firefox",
          coupling: ["shared-version-source", "frozen-engine"],
          version_groups: [{ group_id: "vg.browser", source: "browser_version", member_segment_ids: ["s04", "s08"] }],
        },
        { template_id: "tpl.windows.opera", coupling: ["independent"], version_groups: [] },
        { template_id: "tpl.windows.yandex", coupling: ["independent"], version_groups: [] },
        { template_id: "tpl.macos.safari", coupling: ["frozen-engine"], version_groups: [] },
        { template_id: "tpl.android.chrome", coupling: ["same-value-two-tokens"], version_groups: [] },
        {
          template_id: "tpl.android.firefox",
          coupling: ["shared-version-source"],
          version_groups: [{ group_id: "vg.browser", source: "browser_version", member_segment_ids: ["s04", "s06", "s08"] }],
        },
      ],
      webgl_references: [],
      screen_references: [],
      hardware_references: [],
      exclusions: [
        { id: "excl.combo.windows.safari", exclusion_kind: "combination", os_id: "windows", browser_slug: "safari", materialization_prohibited: true },
        { id: "excl.combo.macos.edge", exclusion_kind: "combination", os_id: "macos", browser_slug: "edge", materialization_prohibited: true },
      ],
      version_sources: [],
      candidate_examples: [
        { id: "cand.android.edge", os_id: "android", browser_id: "edge" },
        { id: "cand.android.opera", os_id: "android", browser_id: "opera" },
        { id: "cand.android.yandex", os_id: "android", browser_id: "yandex" },
      ],
    },
  };
}

async function unifiedSnapshot(): Promise<CatalogSnapshot> {
  const snapshot = await loadBundledSnapshot();
  snapshot.unifiedCatalog = syntheticUnifiedDataset();
  return snapshot;
}

const selection = (overrides: Partial<UaSelection>): UaSelection => ({
  catalog_release_id: "2026.11.28.3",
  platform: "windows",
  device_id: null,
  browser_id: "chrome",
  browser_version: "158.0.0.0",
  template_id: null,
  ...overrides,
});

test("unified desktop: a Chrome selection is assembled from the unified template, not the legacy record", async () => {
  const snapshot = await unifiedSnapshot();
  // 150.0.7871.100 exists in no legacy desktop record: the legacy
  // path would reject it outright. The unified engine takes the
  // selection's version as the binding's input and renders it in
  // the segment's reduced-major format.
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_version: "150.0.7871.100" }),
    { engineVersion: "150.0.0.0" },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
  );
  assert.equal(res.application, "eligible");
});

test("unified desktop: a Firefox selection generates through the shared group and is not-applicable (gecko)", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_id: "firefox", browser_version: "144.0" }),
    { engineVersion: null },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(res.ua, "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:144.0) Gecko/20100101 Firefox/144.0");
  assert.equal(res.application, "not-applicable");
});

test("unified desktop: an Opera selection resolves its engine version from the catalog's recorded pairing (Stage 2C)", async () => {
  const snapshot = await unifiedSnapshot();
  // The template record pairs Opera 140.0.0.0 with engine 157.0.0.0;
  // the two are resolved independently and neither rewrites the
  // other — the UA carries Chrome/157 and OPR/140.
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_id: "opera", browser_version: "140.0.0.0" }),
    { engineVersion: "157.0.0.0" },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0",
  );
  assert.equal(res.application, "eligible");
});

test("unified desktop: an Opera selection at a browser version with no recorded pairing fails closed", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_id: "opera", browser_version: "141.0.0.0" }),
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /never inferred from the browser version/);
});

test("unified desktop: a template whose record carries no pairing fails closed", async () => {
  const snapshot = await unifiedSnapshot();
  const dataset = JSON.parse(JSON.stringify(snapshot.unifiedCatalog));
  const opera = dataset.sections.ua_templates.find((t: any) => t.id === "tpl.windows.opera");
  opera.fixture = null;
  const mutated = { ...snapshot, unifiedCatalog: dataset };
  const res = generateBrowserUa(
    catalogRead(mutated),
    selection({ browser_id: "opera", browser_version: "140.0.0.0" }),
    { engineVersion: "157.0.0.0" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /records no browser\/engine version pairing/);
});

test("unified desktop: a Yandex selection resolves through its recorded pairing (Stage 2C)", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_id: "yandex", browser_version: "26.10.0.0" }),
    { engineVersion: "152.0.0.0" },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 YaBrowser/26.10.0.0",
  );
  assert.equal(res.application, "eligible");
});

test("unified desktop: an excluded combination (Windows + Safari) is refused as excluded", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_id: "safari", browser_version: "27.2" }),
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /excluded/);
});

test("unified desktop: a pair with no verified template (macOS + Edge) fails closed, never legacy", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ platform: "macos", browser_id: "edge", browser_version: "158.0.0.0" }),
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /excluded/);
});

test("unified desktop: macOS Safari generates from its template and is not-applicable (webkit)", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ platform: "macos", browser_id: "safari", browser_version: "27.2" }),
    { engineVersion: null },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15",
  );
  assert.equal(res.application, "not-applicable");
});

test("unified picker: the unified-only Yandex pair is offered once, at its recorded version (Stage 2C)", async () => {
  const snapshot = await unifiedSnapshot();
  const res = desktopCatalogOptions(
    catalogRead(snapshot),
    catalogEngineVersion({ engine_version: "152.0.0.0" }),
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  const yandex = res.options.filter((o) => o.browserId === "yandex");
  assert.equal(yandex.length, 1);
  assert.equal(yandex[0].platform, "windows");
  assert.equal(yandex[0].browserVersion, "26.10.0.0");
  assert.equal(yandex[0].status, "eligible");
  assert.equal(
    yandex[0].ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 YaBrowser/26.10.0.0",
  );
  // No legacy-covered pair is duplicated by the unified pass.
  const keys = res.options.map((o) => `${o.platform}:${o.browserId}:${o.browserVersion}`);
  assert.equal(new Set(keys).size, keys.length);
});

test("unified snapshot: the Chromium H2 rule still applies to unified output", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_version: "150.0.7871.100" }),
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /engine major mismatch/);
});

test("unified snapshot: Android Chrome applies the unified template's declared reduced-major transformation (Stage 2D.4 correction)", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ platform: "android", device_id: "galaxy-s24", browser_id: "chrome", browser_version: "159.0.8154.33" }),
    { engineVersion: "159.0.8154.33" },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  // Device model, OS version and the recorded build come from the
  // device record; only the Chrome token follows tpl.android.chrome's
  // declared reduced-major binding — the catalog version is NOT
  // rendered verbatim on a unified snapshot.
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Linux; Android 17; SM-S921B Build/S921BXXSIEZJ1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36",
  );
});

test("unified snapshot: Android Firefox device generation is byte-identical to the legacy form", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ platform: "android", device_id: "galaxy-s24", browser_id: "firefox", browser_version: "161.0" }),
    { engineVersion: null },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(res.ua, "Mozilla/5.0 (Android 17; Mobile; rv:161.0) Gecko/161.0 Firefox/161.0");
});

test("unified snapshot: the Android candidates (Edge, Opera, Yandex) are rejected at generation — no legacy EdgA/OPR form (Stage 2D.4 correction)", async () => {
  const snapshot = await unifiedSnapshot();
  for (const [browser_id, browser_version] of [
    ["edge", "158.0.4370.33"],
    ["opera", "104.1.5262.91393"],
    ["yandex", "26.6.3.115"],
  ] as const) {
    const res = generateBrowserUa(
      catalogRead(snapshot),
      selection({ platform: "android", device_id: "galaxy-s24", browser_id, browser_version }),
      { engineVersion: "158.0.4370.33" },
    );
    assert.equal(res.ok, false, `${browser_id} must be rejected on a unified snapshot`);
    if (!res.ok) {
      assert.match(res.error, /records no verified template for android/, `${browser_id}: ${res.error}`);
    }
  }
});

test("unified snapshot: a missing Android build still fails closed — never fabricated, never replaced by a unified UA", async () => {
  const snapshot = await unifiedSnapshot();
  const devices = JSON.parse(JSON.stringify(snapshot.devices));
  const s24 = devices.android.find((d: any) => d.id === "galaxy-s24");
  delete s24.builds["17"];
  s24.buildsRecent = (s24.buildsRecent ?? []).filter((x: any) => String(x.version) !== "17");
  const mutated = { ...snapshot, devices };
  const res = generateBrowserUa(
    catalogRead(mutated),
    selection({ platform: "android", device_id: "galaxy-s24", browser_id: "chrome", browser_version: "159.0.8154.33" }),
    { engineVersion: "159.0.8154.33" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no build/);
});

test("unified snapshot: the iOS deferral is unchanged", async () => {
  const snapshot = await unifiedSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    selection({ platform: "ios", browser_id: "safari", browser_version: "27.2" }),
    { engineVersion: null },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /deferred to Phase 5\.4\.2\.2/);
});

test("legacy-only snapshot: the same selections keep the legacy construction", async () => {
  const snapshot = await loadBundledSnapshot();
  const res = generateBrowserUa(catalogRead(snapshot), selection({}), { engineVersion: "158.0.0.0" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(
    res.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  );
  // And a version the legacy record does not carry is still
  // rejected on the legacy-only snapshot (contrast with the
  // unified path above).
  const rejected = generateBrowserUa(
    catalogRead(snapshot),
    selection({ browser_version: "150.0.7871.100" }),
    { engineVersion: "150.0.0.0" },
  );
  assert.equal(rejected.ok, false);
});
