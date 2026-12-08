import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseManifestTable,
  validateCatalogSnapshot,
  type CatalogFiles,
  type CatalogSnapshot,
  type GroupedIndexAttestation,
} from "../../../entities/catalog/model/catalogLoader.ts";
import { catalogRead, type CatalogRead } from "../../../entities/catalog/model/catalogRead.ts";
import {
  generateUnifiedUa,
  resolveUnifiedTemplate,
} from "../../../entities/catalog/model/unifiedEngine.ts";
import { constructAndroidDeviceUa } from "../../../entities/catalog/model/androidDeviceUa.ts";

// The Studio model's graph uses the app's extensionless and
// directory import specifiers (shared/i18n, shared/model/toast),
// which Vite resolves but `node --test` cannot, and shared/i18n
// imports its locale JSON without the import attribute node ESM
// requires. Same test-file plumbing as
// catalogMaterialization.test.ts; no app file changes.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z]+$/.test(specifier)) {
        for (const cand of [`${specifier}.ts`, `${specifier}/index.ts`, `${specifier}.tsx`, `${specifier}/index.tsx`]) {
          try {
            return nextResolve(cand, context);
          } catch { /* try the next shape */ }
        }
      }
      throw e;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".json")) {
      return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  studioAndroidDevices,
  studioDeviceBrowserVersions,
  studioDeviceFacts,
  studioEntries,
  studioPlatforms,
  studioTemplateInputs,
  studioVerifiedEntryForPair,
  useUaStudio,
} = await import("./uaStudio.ts");
const { useToastStore } = await import("../../../shared/model/toast.ts");

/** User-Agent Studio model (v2.3.0 Stage 3B). Two layers:
 *
 *  Plain tests over a hand-built synthetic snapshot in the
 *  dataset's real shapes — store semantics: selection and
 *  fixture prefill, candidate/deferred refusal, the Q1 custom
 *  version policy, results accumulation (Q6), the device flow
 *  (Q2), and copy through the existing clipboard API with the
 *  existing failure toast (Q6).
 *
 *  Real-artifact tests (env-gated like every real suite in this
 *  repo, NEXORA_REAL_CATALOG_DIR) — the mandatory Stage 3B
 *  acceptance blocks: A, the §4.2 inventory on both published
 *  snapshots; B, the shared golden corpus driven through the
 *  ACTUAL Studio model path (the store's own generate /
 *  generateDevice actions, never the engine called directly
 *  where the store can drive); C, eligibility enforcement.
 *  Where a corpus vector names an entry the Studio cannot select
 *  by design (a candidate, a deferred entry, an excluded or
 *  unknown id), the vector is proven at the two layers the
 *  Studio itself enforces: selectTemplate refuses the id, and
 *  the engine call the store makes behind a selection rejects
 *  it with the corpus's expected code.
 *
 *  The engine-pair-materialized vectors are the one deliberate
 *  exception: they pin the PROFILE materialization policy
 *  (recorded pairs only), which ruling Q1 explicitly does not
 *  apply to the Studio. Their ok vectors are driven through the
 *  Studio at the recorded pair (byte-exact); their unpaired
 *  vectors are asserted as Q1 cases — mechanically generated
 *  from the explicitly entered pair, flagged customVersions —
 *  in the dedicated Q1 tests below, not against the corpus's
 *  materialization expectation. */

/* ============================ synthetic ============================ */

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

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const OPERA_UA =
  "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0";
const ANDROID_LAYER2_UA =
  "Mozilla/5.0 (Linux; Android 14; T1X Build/BUILD14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36";

function template(overrides: Record<string, any>): any {
  return {
    id: "tpl.test.chrome",
    os_id: "windows",
    browser_id: "chrome",
    variant: null,
    scope_status: "active",
    platform_token_id: "pt.test.win",
    actual_os_version: "10",
    ua_os_version_token: "10",
    engine_family: "blink",
    token_sequence: [],
    fixture: null,
    provenance: {},
    ...overrides,
  };
}

function syntheticSnapshot(withUnified = true): CatalogSnapshot {
  const unifiedCatalog = withUnified
    ? {
        dataset: {
          catalog_version: "2099.01.01.9",
          verified_template_count: 3,
          candidate_count: 1,
          deferred_template_count: 1,
          total_known_combinations: 5,
        },
        sections: {
          operating_systems: [
            { id: "windows", display_name: "Windows" },
            { id: "android", display_name: "Android" },
            { id: "ios-ipad", display_name: "iPad" },
          ],
          browsers: [
            { id: "chrome", display_name: "Chrome" },
            { id: "opera", display_name: "Opera" },
            { id: "edge", display_name: "Edge" },
            { id: "safari", display_name: "Safari" },
          ],
          platform_tokens: [
            { id: "pt.test.win", token_text: "Windows NT {os_version_token}", os_version_token_format: "nt-version" },
            { id: "pt.test.droid", token_text: "Linux; Android 14", os_version_token_format: "none" },
          ],
          ua_templates: [
            template({
              id: "tpl.test.chrome",
              token_sequence: [
                lit("s01", "Mozilla/5.0 ("),
                plat("s02", "pt.test.win", "nt-version"),
                lit("s03", ") "),
                frozen("s04", "AppleWebKit", "537.36"),
                lit("s05", " (KHTML, like Gecko) "),
                tok("s06", "Chrome", "/", "browser_version", { version_format: "reduced-major" }),
                lit("s07", " "),
                frozen("s08", "Safari", "537.36"),
              ],
              fixture: { browser_version: "158.0.8127.93", engine_version: "158.0.8127.93", ua_string: CHROME_UA },
            }),
            template({
              id: "tpl.test.opera",
              browser_id: "opera",
              token_sequence: [
                lit("s01", "Mozilla/5.0 ("),
                plat("s02", "pt.test.win", "nt-version"),
                lit("s03", ") "),
                frozen("s04", "AppleWebKit", "537.36"),
                lit("s05", " (KHTML, like Gecko) "),
                tok("s06", "Chrome", "/", "engine_version", { version_format: "reduced-major" }),
                lit("s07", " "),
                frozen("s08", "Safari", "537.36"),
                lit("s09", " "),
                tok("s10", "OPR", "/", "browser_version", { version_format: "full" }),
              ],
              fixture: { browser_version: "140.0.0.0", engine_version: "157.0.0.0", ua_string: OPERA_UA },
            }),
            template({
              id: "tpl.test.android.chrome",
              os_id: "android",
              platform_token_id: "pt.test.droid",
              ua_os_version_token: null,
              token_sequence: [
                lit("s01", "Mozilla/5.0 ("),
                plat("s02", "pt.test.droid", "none"),
                lit("s03", ") "),
                tok("s04", "Chrome", "/", "browser_version", { version_format: "reduced-major" }),
                lit("s05", " Mobile Safari/537.36"),
              ],
              fixture: { browser_version: "158.0.8127.93", ua_string: "Mozilla/5.0 (Linux; Android 14) Chrome/158.0.0.0 Mobile Safari/537.36" },
            }),
            template({
              id: "tpl.test.ipad.safari",
              os_id: "ios-ipad",
              browser_id: "safari",
              scope_status: "deferred",
            }),
          ],
          candidate_examples: [
            { id: "cand.test.edge", os_id: "windows", browser_id: "edge", scope_status: "candidate" },
          ],
          version_mappings: [
            { template_id: "tpl.test.chrome", version_groups: [] },
            { template_id: "tpl.test.opera", version_groups: [] },
            { template_id: "tpl.test.android.chrome", version_groups: [] },
            { template_id: "tpl.test.ipad.safari", version_groups: [] },
          ],
          exclusions: [],
        },
      }
    : null;
  return {
    releaseId: "2099.01.01.9",
    releaseSequence: 99,
    signingStatus: "signed",
    artifacts: {},
    desktop: null,
    devices: {
      android: [
        { id: "dev-1", brand: "Test", model: "T1", uaModel: "T1X", osVersions: ["13", "14"], builds: { "14": "BUILD14" }, buildsRecent: [] },
      ],
      meta: {
        browserVersions: { chromeAndroid: ["158.0.8127.93"], firefoxAndroid: ["161.0"] },
        browserVersionCompatibility: {
          chromeAndroid: { "158.0.8127.93": { status: "known", family: "chromium", majors: [158] } },
          firefoxAndroid: { "161.0": { status: "known", family: "gecko", majors: [] } },
        },
      },
    },
    uaTemplates: null,
    unifiedCatalog,
  } as unknown as CatalogSnapshot;
}

function resetStudio() {
  useUaStudio.setState({
    platform: null,
    templateId: null,
    browserVersion: "",
    engineVersion: "",
    osVersionToken: "",
    deviceId: null,
    deviceBrowserVersion: "",
    lastError: null,
    results: [],
  });
}
const studio = () => useUaStudio.getState();

test("studio: selecting a verified entry prefills the recorded fixture set", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  studio().selectTemplate("tpl.test.opera", read);
  const s = studio();
  assert.equal(s.templateId, "tpl.test.opera");
  assert.equal(s.platform, "windows");
  assert.equal(s.browserVersion, "140.0.0.0");
  assert.equal(s.engineVersion, "157.0.0.0");
  assert.equal(s.osVersionToken, "10");
  assert.equal(s.lastError, null);
  const inputs = studioTemplateInputs(read, "tpl.test.opera");
  assert.equal(inputs?.needsEngineVersion, true);
  assert.equal(inputs?.fixtureBrowserVersion, "140.0.0.0");
  assert.equal(inputs?.fixtureEngineVersion, "157.0.0.0");
  assert.equal(studioTemplateInputs(read, "tpl.test.chrome")?.needsEngineVersion, false);
});

test("studio: candidates, deferred entries and unknown ids are never selectable", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  for (const id of ["cand.test.edge", "tpl.test.ipad.safari", "tpl.test.nope"]) {
    studio().selectTemplate(id, read);
    assert.equal(studio().templateId, null, `${id} must not become the selection`);
  }
  // The inventory still exposes them, faithfully classified (Q4).
  const entries = studioEntries(read);
  assert.equal(entries.find((e) => e.templateId === "cand.test.edge")?.classification, "candidate");
  assert.equal(entries.find((e) => e.templateId === "tpl.test.ipad.safari")?.classification, "deferred");
  assert.equal(studioPlatforms(read).length, 3);
  assert.equal(studioVerifiedEntryForPair(read, "windows", "chrome")?.templateId, "tpl.test.chrome");
  assert.equal(studioVerifiedEntryForPair(read, "windows", "edge"), null);
});

test("studio: fixture generation appends a non-custom result recording its release", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  studio().selectTemplate("tpl.test.chrome", read);
  studio().generate(read);
  const s = studio();
  assert.equal(s.lastError, null);
  assert.equal(s.results.length, 1);
  assert.equal(s.results[0].ua, CHROME_UA);
  assert.equal(s.results[0].templateId, "tpl.test.chrome");
  assert.equal(s.results[0].releaseId, "2099.01.01.9");
  assert.equal(s.results[0].flow, "template");
  assert.equal(s.results[0].customVersions, false);
});

test("studio: Q1 — custom versions generate mechanically and are flagged, never derived", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  studio().selectTemplate("tpl.test.opera", read);
  // Edit the browser version only; the engine version stays the
  // explicitly recorded one — it is NOT re-derived from 141.
  studio().setBrowserVersion("141.0.0.0");
  studio().generate(read);
  let s = studio();
  assert.equal(s.results.length, 1);
  assert.equal(
    s.results[0].ua,
    "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 OPR/141.0.0.0",
  );
  assert.equal(s.results[0].customVersions, true);
  // Edit the engine version independently.
  studio().setBrowserVersion("140.0.0.0");
  studio().setEngineVersion("160.0.0.0");
  studio().generate(read);
  s = studio();
  assert.equal(s.results.length, 2);
  assert.match(s.results[0].ua, /Chrome\/160\.0\.0\.0 /);
  assert.match(s.results[0].ua, /OPR\/140\.0\.0\.0$/);
  assert.equal(s.results[0].customVersions, true);
  // Clear the engine field: generation fails closed with the
  // engine's own never-inferred error; no result is appended.
  studio().setEngineVersion("");
  studio().generate(read);
  s = studio();
  assert.equal(s.results.length, 2);
  assert.match(s.lastError ?? "", /never inferred from the browser version/);
});

test("studio: Q1 — the OS version token is an explicit input, distinct from the recorded one", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  studio().selectTemplate("tpl.test.chrome", read);
  studio().setOsVersionToken("11");
  studio().generate(read);
  const s = studio();
  assert.equal(s.results.length, 1);
  assert.match(s.results[0].ua, /Windows NT 11\.0/);
  assert.equal(s.results[0].customVersions, true);
});

test("studio: no selection and no unified dataset fail honestly, with no legacy fallback", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  studio().generate(read);
  assert.equal(studio().lastError, "no catalog entry is selected");
  assert.equal(studio().results.length, 0);
  const legacy = catalogRead(syntheticSnapshot(false));
  studio().selectTemplate("tpl.test.chrome", legacy);
  assert.equal(studio().templateId, null, "a legacy-only snapshot offers no Studio entries");
  studio().generate(legacy);
  assert.match(studio().lastError ?? "", /no unified dataset/);
  studio().generateDevice(legacy);
  assert.match(studio().lastError ?? "", /no unified dataset/);
  assert.equal(studio().results.length, 0);
});

test("studio: Q6 — results accumulate newest-first with duplicates, clear only via Clear", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  studio().selectTemplate("tpl.test.chrome", read);
  studio().generate(read);
  studio().generate(read);
  studio().selectTemplate("tpl.test.opera", read);
  studio().generate(read);
  const s = studio();
  assert.equal(s.results.length, 3);
  assert.equal(s.results[0].ua, OPERA_UA);
  assert.equal(s.results[1].ua, CHROME_UA);
  assert.equal(s.results[2].ua, CHROME_UA);
  assert.notEqual(s.results[1].id, s.results[2].id);
  studio().clearResults();
  assert.equal(studio().results.length, 0);
});

test("studio: Q2 — the device flow uses the latest recorded OS version and its recorded build", () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  const facts = studioDeviceFacts(read, "dev-1");
  assert.equal(facts?.osVersion, "14");
  assert.equal(facts?.build, "BUILD14");
  assert.deepEqual(studioDeviceBrowserVersions(read, "chrome"), ["158.0.8127.93"]);
  assert.equal(studioAndroidDevices(read).length, 1);
  studio().selectTemplate("tpl.test.android.chrome", read);
  studio().selectDevice("dev-1");
  studio().setDeviceBrowserVersion("158.0.8127.93");
  studio().generateDevice(read);
  const s = studio();
  assert.equal(s.lastError, null);
  assert.equal(s.results.length, 1);
  assert.equal(s.results[0].ua, ANDROID_LAYER2_UA);
  assert.equal(s.results[0].flow, "android-device");
  assert.equal(s.results[0].customVersions, false);
  // No device chosen: the construction's own error, verbatim.
  studio().selectDevice(null);
  studio().generateDevice(read);
  assert.match(studio().lastError ?? "", /the catalog has no Android device/);
  assert.equal(studio().results.length, 1);
  // A non-Android selection cannot drive the device flow.
  studio().selectTemplate("tpl.test.chrome", read);
  studio().generateDevice(read);
  assert.match(studio().lastError ?? "", /not an Android entry/);
});

test("studio: Q6 — copy writes through the existing clipboard API; failure is the copy toast", async () => {
  resetStudio();
  const read = catalogRead(syntheticSnapshot());
  studio().selectTemplate("tpl.test.chrome", read);
  studio().generate(read);
  studio().selectTemplate("tpl.test.opera", read);
  studio().generate(read);
  const written: string[] = [];
  const write = async (text: string) => {
    written.push(text);
  };
  const [opera, chrome] = studio().results;
  assert.equal(await studio().copyResult(opera.id, { write }), true);
  assert.deepEqual(written, [OPERA_UA]);
  assert.equal(await studio().copyAll({ write }), true);
  assert.deepEqual(written, [OPERA_UA, `${OPERA_UA}\n${CHROME_UA}`]);
  assert.equal(await studio().copyResult(999999, { write }), false);
  // A failing clipboard: false, and the existing failure toast.
  const failing = async () => {
    throw new Error("clipboard unavailable");
  };
  assert.equal(await studio().copyResult(chrome.id, { write: failing }), false);
  const items = useToastStore.getState().items;
  assert.ok(items.some((i) => i.kind === "err"), "the copy failure raised the failure toast");
  for (const item of items) useToastStore.getState().dismiss(item.id);
  resetStudio();
  assert.equal(await studio().copyAll({ write }), false, "nothing to copy");
});

/* ========================= real artifacts ========================= */

const REAL_DIR = process.env.NEXORA_REAL_CATALOG_DIR;
const skipReason: string | false =
  REAL_DIR === undefined ? "NEXORA_REAL_CATALOG_DIR is not set" : false;

function realTest(name: string, fn: () => Promise<void>): void {
  test(`studio real: ${name}`, { skip: skipReason }, fn);
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

const SEQ5 = "2026.12.05.1";
const SEQ6 = "2026.12.05.2";
const MANIFEST_SHA256: Record<string, string> = {
  [SEQ5]: "993cc457c6791e3f1034bd388799f203086d54aac8182a2a76d89aea46722f9d",
  [SEQ6]: "0909f5254a04826e04c8c97fea9932203ac8483ba2ffc0bab5db12521ce90ad8",
};
const GROUPED_SIZE = 68_926_996;
const GROUPED_SHA256 = "96ad0529366e41681980131d673bbc77acabaa05ef0c47ea12a547bcc6774519";
const GROUPED_DEVICE_COUNT = 92_864;

function readReal(...parts: string[]): Uint8Array {
  if (REAL_DIR === undefined) throw new Error("unreachable: the suite is skipped");
  return new Uint8Array(readFileSync(join(REAL_DIR, ...parts)));
}

async function loadRealSnapshot(releaseId: string): Promise<CatalogSnapshot> {
  const manifestBytes = readReal(releaseId, "catalog-manifest.json");
  assert.equal(sha256(manifestBytes), MANIFEST_SHA256[releaseId], `${releaseId}: manifest pin`);
  const table = parseManifestTable(JSON.parse(new TextDecoder().decode(manifestBytes)));
  assert.ok(table !== null, `${releaseId}: the real manifest's table must parse`);
  const files: CatalogFiles = {
    manifest: manifestBytes,
    desktop: readReal(releaseId, table.artifacts.desktop.file),
    devices: readReal(releaseId, table.artifacts.devices.file),
    uaTemplates: readReal(releaseId, table.artifacts.uaTemplates.file),
  };
  for (const entry of Object.values(table.artifacts)) {
    const bytes = readReal(releaseId, entry.file);
    assert.equal(bytes.length, entry.sizeBytes, `${releaseId}/${entry.file}: size vs signed manifest`);
    assert.equal(sha256(bytes), entry.sha256, `${releaseId}/${entry.file}: SHA-256 vs signed manifest`);
  }
  if (table.artifacts.uaCatalog !== undefined) {
    files.uaCatalog = readReal(releaseId, table.artifacts.uaCatalog.file);
  }
  if (table.artifacts.groupedIndex !== undefined) {
    const att = JSON.parse(
      new TextDecoder().decode(readReal("attestation-seq6.json")),
    ) as GroupedIndexAttestation;
    assert.equal(att.sizeBytes, GROUPED_SIZE, "attestation size vs the published pin");
    assert.equal(att.sha256, GROUPED_SHA256, "attestation SHA-256 vs the published pin");
    assert.equal(att.deviceCount, GROUPED_DEVICE_COUNT, "attestation device count");
    files.groupedIndex = att;
  }
  const res = await validateCatalogSnapshot(files);
  if (!res.ok) throw new Error(`${releaseId}: snapshot validation failed: ${res.error}`);
  return res.snapshot;
}

/* ------------------------- acceptance block A ------------------------- */

const VERIFIED_IDS = [
  "tpl.windows.chrome", "tpl.windows.edge", "tpl.windows.firefox", "tpl.windows.opera", "tpl.windows.yandex",
  "tpl.macos.chrome", "tpl.macos.firefox", "tpl.macos.opera", "tpl.macos.safari", "tpl.macos.yandex",
  "tpl.linux.chrome.headless", "tpl.android.chrome", "tpl.android.firefox",
  "tpl.iphone.chrome", "tpl.iphone.safari",
];
const CANDIDATE_IDS = [
  "cand.android.edge", "cand.android.opera", "cand.android.yandex",
  "cand.iphone.edge", "cand.iphone.firefox", "cand.iphone.opera", "cand.iphone.yandex",
];
const DEFERRED_IDS = ["tpl.ipad.chrome", "tpl.ipad.safari"];
const ENGINE_VERSION_IDS = [
  "tpl.macos.opera", "tpl.macos.yandex", "tpl.windows.edge", "tpl.windows.opera", "tpl.windows.yandex",
];

for (const releaseId of [SEQ5, SEQ6]) {
  realTest(`block A — the Studio inventory on ${releaseId} is exactly the accepted catalog`, async () => {
    const read = catalogRead(await loadRealSnapshot(releaseId));
    assert.equal(read.releaseId, releaseId);
    const entries = studioEntries(read);
    assert.equal(entries.length, 24, `${releaseId}: 24 known entries`);
    const byClass = (c: string) => entries.filter((e) => e.classification === c).map((e) => e.templateId).sort();
    assert.deepEqual(byClass("verified"), [...VERIFIED_IDS].sort());
    assert.deepEqual(byClass("candidate"), [...CANDIDATE_IDS].sort());
    assert.deepEqual(byClass("deferred"), [...DEFERRED_IDS].sort());
    assert.deepEqual(read.datasetCounts(), {
      verified: 15,
      candidate: 7,
      deferred: 2,
      totalKnownCombinations: 24,
    });
    // The G1 fact, read through the Studio's own inputs helper:
    // exactly the five independent couplings need an engine
    // version, and the fixture pair is the dataset's own.
    for (const id of VERIFIED_IDS) {
      const inputs = studioTemplateInputs(read, id);
      assert.ok(inputs, `${releaseId}/${id}: inputs present`);
      assert.equal(inputs.needsEngineVersion, ENGINE_VERSION_IDS.includes(id), `${releaseId}/${id}: G1 decision`);
      const template = read.unifiedTemplate(id);
      assert.equal(inputs.fixtureBrowserVersion, template.fixture?.browser_version ?? null);
      assert.equal(inputs.fixtureEngineVersion, template.fixture?.engine_version ?? null);
    }
  });
}

/* ------------------------- acceptance block C ------------------------- */

function normalizeError(message: string): string {
  const rules: [RegExp, string][] = [
    [/is a candidate example/, "CANDIDATE_TEMPLATE"],
    [/is deferred/, "DEFERRED_TEMPLATE"],
    [/names an excluded record/, "EXCLUDED_RECORD"],
    [/excluded by the catalog/, "EXCLUDED_COMBINATION"],
    [/records no verified template for/, "NO_VERIFIED_TEMPLATE"],
    [/has no unified template/, "UNKNOWN_TEMPLATE"],
    [/records no version mapping/, "NO_VERSION_MAPPING"],
    [/only paired with browser version|records no browser\/engine version pairing/, "UNPAIRED_VERSION"],
    [/none was supplied/, "MISSING_VERSION_INPUT"],
    [/records no build for|has no recorded build for/, "MISSING_ANDROID_BUILD"],
    [/carries no unified dataset/, "NO_UNIFIED_DATASET"],
  ];
  for (const [pattern, code] of rules) {
    if (pattern.test(message)) return code;
  }
  return "UNNORMALIZED";
}

for (const releaseId of [SEQ5, SEQ6]) {
  realTest(`block C — eligibility on ${releaseId}: candidates, deferred, excluded and unknown never generate`, async () => {
    const read = catalogRead(await loadRealSnapshot(releaseId));
    const attempts: [string, string][] = [
      ...CANDIDATE_IDS.map((id): [string, string] => [id, "CANDIDATE_TEMPLATE"]),
      ...DEFERRED_IDS.map((id): [string, string] => [id, "DEFERRED_TEMPLATE"]),
      ["excl.record.3414977", "EXCLUDED_RECORD"],
      ["tpl.windows.brave", "UNKNOWN_TEMPLATE"],
    ];
    for (const [id, code] of attempts) {
      resetStudio();
      studio().selectTemplate(id, read);
      assert.equal(studio().templateId, null, `${releaseId}/${id}: the Studio refuses the selection`);
      const res = generateUnifiedUa(read, id, { browserVersion: "1.0", engineVersion: "1.0" });
      assert.equal(res.ok, false, `${releaseId}/${id}: the engine refuses generation`);
      if (!res.ok) assert.equal(normalizeError(res.error), code, `${releaseId}/${id}: rejection code`);
    }
    assert.equal((read.exclusions() ?? []).length, 17, `${releaseId}: 17 exclusion records`);
  });
}

/* ------------------------- acceptance block B ------------------------- */

const CORPUS_SHA256 = "b30627a749637336775b3552bb21d7a025a5ce309a22242bd12a5baa66e2d6a3";
const corpusBytes = new Uint8Array(
  readFileSync(new URL("../../../entities/catalog/model/goldenVectors.fixtures.json", import.meta.url)),
);
const corpus = JSON.parse(new TextDecoder().decode(corpusBytes));

test("studio: block F — the corpus copy is byte-identical to the pinned canonical corpus", () => {
  assert.equal(sha256(corpusBytes), CORPUS_SHA256, "corpus SHA-256 pin");
  assert.equal(corpus.corpus, "nexora-golden-vectors");
});

type Outcome =
  | { kind: "ok"; ua: string }
  | { kind: "rejected"; code: string; raw: string };

function toInputs(v: any): { browserVersion?: string; engineVersion?: string; osVersionToken?: string } {
  const inp: { browserVersion?: string; engineVersion?: string; osVersionToken?: string } = {};
  if (typeof v.inputs?.browser_version === "string") inp.browserVersion = v.inputs.browser_version;
  if (typeof v.inputs?.engine_version === "string") inp.engineVersion = v.inputs.engine_version;
  if (typeof v.inputs?.os_version_token === "string") inp.osVersionToken = v.inputs.os_version_token;
  return inp;
}

function mutatedRead(snapshot: CatalogSnapshot, v: any): CatalogRead {
  if (v.dataset_mutation?.remove_version_mapping_for) {
    const unified = JSON.parse(JSON.stringify(snapshot.unifiedCatalog));
    unified.sections.version_mappings = unified.sections.version_mappings.filter(
      (m: any) => m.template_id !== v.dataset_mutation.remove_version_mapping_for,
    );
    return catalogRead({ ...snapshot, unifiedCatalog: unified } as CatalogSnapshot);
  }
  return catalogRead(snapshot);
}

/** Set the store's version fields to EXACTLY the vector's inputs
 *  (an omitted input is an empty field — the prefill is a
 *  selection-time convenience, not part of a vector's inputs). */
function setFieldsFromVector(v: any): void {
  const s = studio();
  s.setBrowserVersion(typeof v.inputs?.browser_version === "string" ? v.inputs.browser_version : "");
  s.setEngineVersion(typeof v.inputs?.engine_version === "string" ? v.inputs.engine_version : "");
  s.setOsVersionToken(typeof v.inputs?.os_version_token === "string" ? v.inputs.os_version_token : "");
}

function storeOutcome(): Outcome {
  const s = studio();
  if (s.lastError === null && s.results.length > 0) return { kind: "ok", ua: s.results[0].ua };
  return { kind: "rejected", code: normalizeError(s.lastError ?? ""), raw: s.lastError ?? "" };
}

function driveTemplateVector(read: CatalogRead, v: any): Outcome {
  resetStudio();
  if (read.templateClassification(v.template_id) !== "verified") {
    // Not selectable by design: proven at the model's two
    // enforcement layers (selection refusal here; the engine
    // call behind a selection, in block C and right here).
    studio().selectTemplate(v.template_id, read);
    assert.equal(studio().templateId, null, `${v.id}: the Studio must refuse ${v.template_id}`);
    const res = generateUnifiedUa(read, v.template_id, toInputs(v));
    return res.ok
      ? { kind: "ok", ua: res.ua }
      : { kind: "rejected", code: normalizeError(res.error), raw: res.error };
  }
  studio().selectTemplate(v.template_id, read);
  assert.equal(studio().templateId, v.template_id, `${v.id}: selection`);
  setFieldsFromVector(v);
  studio().generate(read);
  const outcome = storeOutcome();
  if (v.category === "fixture-reconstruction" && outcome.kind === "ok") {
    assert.equal(studio().results[0].customVersions, false, `${v.id}: fixture inputs are not custom`);
    assert.equal(studio().results[0].releaseId, v.release_id, `${v.id}: the result records its release`);
  }
  return outcome;
}

function drivePairVector(read: CatalogRead, v: any): Outcome {
  resetStudio();
  const entry = studioVerifiedEntryForPair(read, v.os_id, v.browser_id);
  if (v.expected.status === "ok") {
    assert.ok(entry !== null, `${v.id}: a verified Studio entry must exist for ${v.os_id} + ${v.browser_id}`);
    studio().selectTemplate(entry.templateId, read);
    setFieldsFromVector(v);
    studio().generate(read);
    return storeOutcome();
  }
  assert.equal(entry, null, `${v.id}: no verified Studio entry for ${v.os_id} + ${v.browser_id}`);
  const resolved = resolveUnifiedTemplate(read, v.os_id, v.browser_id);
  return resolved.ok
    ? { kind: "ok", ua: "" }
    : { kind: "rejected", code: normalizeError(resolved.error), raw: resolved.error };
}

function driveMaterializedOkVector(read: CatalogRead, v: any): Outcome {
  resetStudio();
  const entry = studioVerifiedEntryForPair(read, v.os_id, v.browser_id);
  assert.ok(entry !== null, `${v.id}: a verified Studio entry must exist`);
  studio().selectTemplate(entry.templateId, read);
  // The recorded pair: the browser version is the vector's (the
  // recorded one), the engine version stays the prefilled
  // recorded pairing — never derived, never re-resolved.
  studio().setBrowserVersion(v.inputs.browser_version);
  studio().generate(read);
  const outcome = storeOutcome();
  if (outcome.kind === "ok") {
    assert.equal(studio().results[0].customVersions, false, `${v.id}: the recorded pair is not custom`);
  }
  return outcome;
}

function driveDeviceVector(snapshot: CatalogSnapshot, v: any): Outcome {
  let snap = snapshot;
  if (v.device_mutation?.strip_builds) {
    const devices = JSON.parse(JSON.stringify(snapshot.devices));
    const dev = devices.android.find((d: any) => d.id === v.device.device_id);
    dev.builds = {};
    dev.buildsRecent = [];
    snap = { ...snapshot, devices } as CatalogSnapshot;
  }
  const read = catalogRead(snap);
  resetStudio();
  const entry = studioVerifiedEntryForPair(read, "android", v.browser_id);
  if (entry === null) {
    // A candidate browser has no Studio entry; the Studio's own
    // Layer-2 construction renders the rejection.
    const built = constructAndroidDeviceUa(read, {
      deviceId: v.device.device_id,
      browserId: v.browser_id,
      browserVersion: v.inputs.browser_version,
    });
    return built.ok
      ? { kind: "ok", ua: built.ua }
      : { kind: "rejected", code: normalizeError(built.error), raw: built.error };
  }
  studio().selectTemplate(entry.templateId, read);
  studio().selectDevice(v.device.device_id);
  studio().setDeviceBrowserVersion(v.inputs.browser_version);
  studio().generateDevice(read);
  const outcome = storeOutcome();
  if (outcome.kind === "ok") {
    // Q2: the recorded facts the construction used.
    const facts = studioDeviceFacts(read, v.device.device_id);
    assert.equal(facts?.osVersion, v.device.os_version, `${v.id}: latest recorded OS version`);
    assert.equal(facts?.build, v.device.build, `${v.id}: the corresponding recorded build`);
    assert.equal(studio().results[0].flow, "android-device");
  }
  return outcome;
}

function matchesExpected(v: any, outcome: Outcome): boolean {
  if (v.expected.status === "ok") {
    return outcome.kind === "ok" && outcome.ua === v.expected.ua;
  }
  return outcome.kind === "rejected" && outcome.code === v.expected.code;
}

for (const releaseId of [SEQ5, SEQ6]) {
  realTest(`block B — the golden corpus through the Studio model path on ${releaseId}`, async () => {
    const snapshot = await loadRealSnapshot(releaseId);
    const vectors = corpus.vectors.filter((v: any) => v.release_id === releaseId);
    assert.ok(vectors.length > 0, `${releaseId}: the corpus carries vectors for this release`);
    const mismatches: string[] = [];
    let matched = 0;
    let q1Policy = 0;
    let unsupported = 0;
    for (const v of vectors) {
      assert.equal(
        v.data_revision,
        corpus.catalogs[String(v.sequence)].data_revision,
        `${v.id}: data revision agrees with the corpus catalog table`,
      );
      if (v.mode === "website-only") {
        // The accepted Windows non-goal (block F): the Studio has
        // no WebView entry and never will through this path.
        assert.equal(studioVerifiedEntryForPair(catalogRead(snapshot), "android", "webview"), null);
        unsupported++;
        console.log(`${v.id} [${v.category}] UNSUPPORTED (website-only, accepted)`);
        continue;
      }
      if (v.mode === "engine-pair-materialized" && v.expected.status === "rejected") {
        // Ruling Q1: the materialization policy (recorded pairs
        // only) does not bind the Studio. Asserted as Q1 cases in
        // the dedicated test below, not against this expectation.
        q1Policy++;
        console.log(`${v.id} [${v.category}] Q1 POLICY (materialization expectation does not apply to the Studio)`);
        continue;
      }
      let outcome: Outcome;
      if (v.mode === "engine-template") outcome = driveTemplateVector(mutatedRead(snapshot, v), v);
      else if (v.mode === "engine-pair") outcome = drivePairVector(catalogRead(snapshot), v);
      else if (v.mode === "engine-pair-materialized") outcome = driveMaterializedOkVector(catalogRead(snapshot), v);
      else if (v.mode === "android-device") outcome = driveDeviceVector(snapshot, v);
      else throw new Error(`${v.id}: unknown mode ${v.mode}`);
      if (matchesExpected(v, outcome)) {
        matched++;
        console.log(`${v.id} [${v.category}] MATCH`);
      } else {
        mismatches.push(
          `${v.id} [${v.category}]: expected ${JSON.stringify(v.expected)}, got ${JSON.stringify(outcome)}`,
        );
        console.log(`${v.id} [${v.category}] MISMATCH — expected ${JSON.stringify(v.expected)}, got ${JSON.stringify(outcome)}`);
      }
    }
    console.log(
      `${releaseId}: ${vectors.length} vectors — ${matched} matched through the Studio path, ${q1Policy} Q1-policy cases, ${unsupported} unsupported (website-only), ${mismatches.length} mismatches`,
    );
    assert.deepEqual(mismatches, [], `${releaseId}: unexplained mismatches`);
    assert.equal(matched + q1Policy + unsupported, vectors.length, `${releaseId}: every vector accounted for`);
  });
}

/* ------------------------------ Q1 on real data ------------------------------ */

for (const releaseId of [SEQ5, SEQ6]) {
  realTest(`Q1 on ${releaseId} — unpaired versions generate mechanically in the Studio (never in profiles)`, async () => {
    const read = catalogRead(await loadRealSnapshot(releaseId));
    // The recorded pair first: byte-exact fixture, not custom.
    resetStudio();
    studio().selectTemplate("tpl.windows.opera", read);
    assert.equal(studio().browserVersion, "140.0.0.0");
    assert.equal(studio().engineVersion, "157.0.0.0");
    studio().generate(read);
    assert.equal(studio().lastError, null);
    assert.equal(studio().results[0].ua, read.unifiedTemplate("tpl.windows.opera").fixture.ua_string);
    assert.equal(studio().results[0].customVersions, false);
    // The corpus's unpaired-version input (gv-*-057): the
    // materialization resolver rejects this pair for profiles;
    // the Studio, with both values explicitly present, generates
    // it mechanically and flags it custom.
    studio().setBrowserVersion("141.0.0.0");
    studio().generate(read);
    assert.equal(studio().lastError, null);
    assert.equal(studio().results.length, 2);
    assert.match(studio().results[0].ua, /Chrome\/157\.0\.0\.0 /);
    assert.match(studio().results[0].ua, /OPR\/141\.0\.0\.0$/);
    assert.equal(studio().results[0].customVersions, true);
    // macOS Opera (gv-*-058's input): same policy, second pair.
    resetStudio();
    studio().selectTemplate("tpl.macos.opera", read);
    assert.equal(studio().browserVersion, "89.0.4447.91");
    assert.equal(studio().engineVersion, "103.0.5060.134");
    studio().setBrowserVersion("140.0.0.0");
    studio().generate(read);
    assert.equal(studio().lastError, null);
    assert.match(studio().results[0].ua, /OPR\/140\.0\.0\.0$/);
    assert.equal(studio().results[0].customVersions, true);
  });
}
