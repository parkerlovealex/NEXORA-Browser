import { test } from "node:test";
import assert from "node:assert/strict";
import type { CatalogSnapshot } from "./catalogLoader.ts";
import { catalogRead } from "./catalogRead.ts";

/** CatalogRead facade (v2.3.0 Stage 2A). The facade is a pure
 *  function over one validated snapshot value, so these tests
 *  fabricate snapshot values directly; whole-snapshot production
 *  (validation, staging, rollback, fallback) is covered by the
 *  staging/store suites, and the facade over the REAL published
 *  snapshots — including the true 15/7/2 classification — is
 *  covered by the env-gated real-artifact suite. */

function fakeSnapshot(overrides: Partial<CatalogSnapshot> = {}): CatalogSnapshot {
  return {
    releaseId: "2099.01.01.9",
    releaseSequence: 9,
    signingStatus: "signed",
    artifacts: {
      desktop: { dataVersion: "2099.01.01.1", schemaVersion: 1 },
      devices: { dataVersion: "2099.01.01.1", schemaVersion: 2 },
      uaTemplates: { dataVersion: "2099.01.01.1", schemaVersion: 1 },
    },
    counts: { androidDevices: 1, iosDevices: 0, templates: 1, verifiedTemplates: 1, candidateTemplates: 0 },
    desktop: {
      platforms: {
        windows: { browsers: { chrome: { versions: [{ uaVersion: "1.0" }] } } },
      },
    },
    devices: {
      android: [{ id: "dev-1", osVersions: ["14"], builds: { "14": "B1" } }],
      ios_emulation: [],
      meta: {
        browserVersions: { chromeAndroid: ["1.0"] },
        browserVersionCompatibility: { chromeAndroid: { "1.0": { status: "known", family: "chromium", majors: [1] } } },
        apps: { facebook: { version: "1.2.3" } },
      },
    },
    uaTemplates: { records: [{ id: "tpl-legacy-1", status: "verified" }] },
    ...overrides,
  };
}

function fakeUnifiedDataset(catalogVersion: string): any {
  return {
    dataset: {
      catalog_version: catalogVersion,
      schema_version: 1,
      generated_from: "test",
      verified_template_count: 1,
      candidate_count: 1,
      deferred_template_count: 1,
      total_known_combinations: 3,
      checksum: { algorithm: "SHA-256", value: "0".repeat(64) },
    },
    sections: {
      operating_systems: [{ id: "windows" }, { id: "ios-ipad" }],
      browsers: [{ id: "chrome" }, { id: "safari" }],
      platform_tokens: [
        { id: "pt.windows", os_id: "windows", token_text: "Windows NT {os_version_token}", os_version_token_format: "nt-version" },
      ],
      ua_templates: [
        {
          id: "tpl.windows.chrome",
          os_id: "windows",
          browser_id: "chrome",
          scope_status: "active",
          token_sequence: [{ segment_id: "s01", kind: "literal", text: "Mozilla/5.0 (" }],
          provenance: { source_observation: { observation_verification_status: "verified" } },
        },
        {
          id: "tpl.ipad.safari",
          os_id: "ios-ipad",
          browser_id: "safari",
          scope_status: "deferred",
          token_sequence: [],
          provenance: { source_observation: { observation_verification_status: "verified" } },
        },
      ],
      version_mappings: [
        { template_id: "tpl.windows.chrome", coupling: ["same-value-two-tokens"], version_groups: [] },
      ],
      webgl_references: [{ id: "webgl.1" }],
      screen_references: [{ id: "screen.1" }],
      hardware_references: [{ id: "hw.1" }],
      exclusions: [],
      version_sources: [],
      candidate_examples: [
        { id: "cand.android.edge", os_id: "android", browser_id: "edge", observation_status: "candidate", provenance: { note: "owner-supplied" } },
      ],
    },
  };
}

test("legacy plane: reads resolve from the wrapped snapshot", () => {
  const read = catalogRead(fakeSnapshot());
  assert.equal(read.releaseId, "2099.01.01.9");
  assert.equal(read.releaseSequence, 9);
  assert.equal(read.desktopPlatform("windows")?.browsers.chrome.versions[0].uaVersion, "1.0");
  assert.equal(read.desktopPlatform("plan9"), null);
  assert.deepEqual(Object.keys(read.desktopBrowsers("windows")), ["chrome"]);
  assert.deepEqual(read.desktopBrowsers("plan9"), {});
  assert.equal(read.androidDevices().length, 1);
  assert.equal(read.androidDevice("dev-1")?.id, "dev-1");
  assert.equal(read.androidDevice("nope"), null);
  assert.equal(read.androidDevice(null), null);
  assert.deepEqual(read.browserVersionList("chromeAndroid"), ["1.0"]);
  assert.equal(read.browserVersionList("nopeAndroid"), undefined);
  assert.equal(read.browserVersionCompatibility("chromeAndroid", "1.0")?.family, "chromium");
  assert.equal(read.browserVersionCompatibility("chromeAndroid", "9.9"), undefined);
  assert.equal(read.deviceSlotValue("meta.apps.facebook.version"), "1.2.3");
  assert.equal(read.deviceSlotValue("meta.apps.nope.version"), undefined);
  assert.equal(read.uaTemplateRecords().length, 1);
  assert.equal(read.uaTemplateRecord("tpl-legacy-1")?.status, "verified");
  assert.equal(read.uaTemplateRecord("nope"), null);
});

test("legacy-only snapshot: the unified plane is absent, judged once", () => {
  const read = catalogRead(fakeSnapshot());
  assert.equal(read.hasUnifiedDataset(), false);
  assert.equal(read.unifiedCatalogVersion(), null);
  assert.equal(read.datasetCounts(), null);
  assert.equal(read.operatingSystems(), null);
  assert.equal(read.browserDefinitions(), null);
  assert.equal(read.platformTokens(), null);
  assert.equal(read.platformToken("pt.windows"), null);
  assert.equal(read.unifiedTemplates(), null);
  assert.equal(read.unifiedTemplate("tpl.windows.chrome"), null);
  assert.equal(read.candidateExamples(), null);
  assert.equal(read.candidateExample("cand.android.edge"), null);
  assert.equal(read.versionMapping("tpl.windows.chrome"), null);
  assert.equal(read.tokenSequence("tpl.windows.chrome"), null);
  assert.equal(read.templateProvenance("tpl.windows.chrome"), null);
  assert.equal(read.referenceObservations(), null);
  assert.equal(read.exclusions(), null);
  assert.equal(read.templateClassifications(), null);
  assert.equal(read.templateClassification("tpl.windows.chrome"), null);
  // The legacy plane is unaffected by the missing dataset.
  assert.equal(read.uaTemplateRecords().length, 1);
});

test("unified plane: definitions, tokens, bindings, provenance, observations", () => {
  const snap = fakeSnapshot({ unifiedCatalog: fakeUnifiedDataset("2099.01.01.9") });
  const read = catalogRead(snap);
  assert.equal(read.hasUnifiedDataset(), true);
  // Same release on both planes — the consistency the loader proved.
  assert.equal(read.unifiedCatalogVersion(), "2099.01.01.9");
  assert.equal(read.unifiedCatalogVersion(), read.releaseId);
  assert.deepEqual(read.datasetCounts(), { verified: 1, candidate: 1, deferred: 1, totalKnownCombinations: 3 });
  assert.deepEqual(read.operatingSystems()?.map((o: any) => o.id), ["windows", "ios-ipad"]);
  assert.deepEqual(read.browserDefinitions()?.map((b: any) => b.id), ["chrome", "safari"]);
  assert.equal(read.platformToken("pt.windows")?.os_version_token_format, "nt-version");
  assert.equal(read.platformToken("nope"), null);
  assert.equal(read.unifiedTemplates()?.length, 2);
  assert.equal(read.unifiedTemplate("tpl.ipad.safari")?.scope_status, "deferred");
  assert.equal(read.candidateExamples()?.length, 1);
  assert.deepEqual(read.versionMapping("tpl.windows.chrome")?.coupling, ["same-value-two-tokens"]);
  assert.equal(read.versionMapping("tpl.ipad.safari"), null);
  assert.deepEqual(read.tokenSequence("tpl.windows.chrome")?.map((s: any) => s.segment_id), ["s01"]);
  assert.equal(read.tokenSequence("cand.android.edge"), null);
  assert.equal(
    read.templateProvenance("tpl.windows.chrome")?.source_observation.observation_verification_status,
    "verified",
  );
  assert.equal(read.templateProvenance("cand.android.edge")?.note, "owner-supplied");
  assert.equal(read.templateProvenance("nope"), null);
  assert.deepEqual(read.exclusions(), []);
  const refs = read.referenceObservations();
  assert.deepEqual(refs?.webgl.map((r: any) => r.id), ["webgl.1"]);
  assert.deepEqual(refs?.screen.map((r: any) => r.id), ["screen.1"]);
  assert.deepEqual(refs?.hardware.map((r: any) => r.id), ["hw.1"]);
});

test("classification: verified, candidate and deferred, exactly as recorded", () => {
  const read = catalogRead(fakeSnapshot({ unifiedCatalog: fakeUnifiedDataset("2099.01.01.9") }));
  assert.equal(read.templateClassification("tpl.windows.chrome"), "verified");
  assert.equal(read.templateClassification("tpl.ipad.safari"), "deferred");
  assert.equal(read.templateClassification("cand.android.edge"), "candidate");
  assert.equal(read.templateClassification("tpl-legacy-1"), null);
  assert.equal(read.templateClassification("nope"), null);
  const all = read.templateClassifications();
  assert.deepEqual(
    all?.map((e) => [e.templateId, e.classification]),
    [
      ["tpl.windows.chrome", "verified"],
      ["tpl.ipad.safari", "deferred"],
      ["cand.android.edge", "candidate"],
    ],
  );
  // The classification view agrees with the dataset envelope counts.
  const counts = read.datasetCounts();
  assert.equal(all?.filter((e) => e.classification === "verified").length, counts?.verified);
  assert.equal(all?.filter((e) => e.classification === "candidate").length, counts?.candidate);
  assert.equal(all?.filter((e) => e.classification === "deferred").length, counts?.deferred);
});

test("snapshot consistency: a facade serves only its own release", () => {
  const a = catalogRead(fakeSnapshot({ releaseId: "2099.01.01.9", unifiedCatalog: fakeUnifiedDataset("2099.01.01.9") }));
  const b = catalogRead(
    fakeSnapshot({
      releaseId: "2099.01.02.1",
      releaseSequence: 10,
      unifiedCatalog: fakeUnifiedDataset("2099.01.02.1"),
      desktop: { platforms: { windows: { browsers: { firefox: { versions: [] } } } } },
    }),
  );
  assert.equal(a.releaseId, "2099.01.01.9");
  assert.equal(b.releaseId, "2099.01.02.1");
  assert.equal(a.unifiedCatalogVersion(), "2099.01.01.9");
  assert.equal(b.unifiedCatalogVersion(), "2099.01.02.1");
  assert.deepEqual(Object.keys(a.desktopBrowsers("windows")), ["chrome"]);
  assert.deepEqual(Object.keys(b.desktopBrowsers("windows")), ["firefox"]);
});

test("grouped index: metadata only, presence and attested count", () => {
  const withIndex = catalogRead(
    fakeSnapshot({
      artifacts: {
        desktop: { dataVersion: "2099.01.01.1", schemaVersion: 1 },
        devices: { dataVersion: "2099.01.01.1", schemaVersion: 2 },
        uaTemplates: { dataVersion: "2099.01.01.1", schemaVersion: 1 },
        groupedIndex: { dataVersion: "2099.01.01.1", schemaVersion: 1, deviceCount: 92864 },
      },
    }),
  );
  assert.equal(withIndex.hasGroupedIndex(), true);
  assert.equal(withIndex.groupedIndexDeviceCount(), 92864);
  const without = catalogRead(fakeSnapshot());
  assert.equal(without.hasGroupedIndex(), false);
  assert.equal(without.groupedIndexDeviceCount(), null);
});
