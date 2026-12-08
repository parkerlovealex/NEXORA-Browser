import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  parseManifestTable,
  validateCatalogSnapshot,
  type CatalogFiles,
  type CatalogSnapshot,
  type GroupedIndexAttestation,
} from "./catalogLoader.ts";
import { catalogRead, type CatalogRead } from "./catalogRead.ts";
import { generateUnifiedUa, resolveUnifiedTemplate, templateNeedsEngineVersion } from "./unifiedEngine.ts";
import { generateBrowserUa } from "../../profile/lib/uaGenerator.ts";
import { catalogEngineVersion } from "../../profile/lib/catalogEngine.ts";
import { desktopCatalogOptions, regenerateSelection } from "../../profile/lib/catalogPicker.ts";

/** Real-artifact unified-engine suite (v2.3.0 Stage 2B).
 *
 *  Stage 1's lesson, applied to the generation engine: synthetic
 *  fixtures are built from the implementer's assumptions, so the
 *  engine is proven here against the ACTUAL published catalog
 *  releases — sequence 4 (a genuinely legacy-only release),
 *  sequence 5 and sequence 6 — loaded through the production
 *  snapshot pipeline (signed-manifest pins, size and SHA-256
 *  agreement for every artifact, the native grouped-index
 *  attestation for sequence 6). The reconstruction expectations
 *  are the fixtures recorded IN the signed dataset itself — the
 *  original approved fixtures — read from the dataset, never
 *  rewritten to satisfy the engine.
 *
 *  Gating: the suite runs only when NEXORA_REAL_CATALOG_DIR names
 *  the directory the catalog-real-artifacts workflow populated
 *  (same layout as catalogRealArtifacts.test.ts). Without the
 *  variable every test registers as skipped. */

const REAL_DIR = process.env.NEXORA_REAL_CATALOG_DIR;
const skipReason: string | false =
  REAL_DIR === undefined ? "NEXORA_REAL_CATALOG_DIR is not set" : false;

function realTest(name: string, fn: () => Promise<void>): void {
  test(`real-engine: ${name}`, { skip: skipReason }, fn);
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

const SEQ4 = "2026.12.02.1";
const SEQ5 = "2026.12.05.1";
const SEQ6 = "2026.12.05.2";

const MANIFEST_SHA256: Record<string, string> = {
  [SEQ4]: "43fad701fe914234bebcb8912b1a6b5750a60018c3bc423d2857912c28404ee0",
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
  for (const [role, entry] of Object.entries(table.artifacts)) {
    const bytes = readReal(releaseId, entry.file);
    assert.equal(bytes.length, entry.sizeBytes, `${releaseId}/${entry.file}: size vs signed manifest`);
    assert.equal(sha256(bytes), entry.sha256, `${releaseId}/${entry.file}: SHA-256 vs signed manifest`);
    void role;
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
    assert.equal(att.sizeBytes, table.artifacts.groupedIndex.sizeBytes);
    assert.equal(att.sha256, table.artifacts.groupedIndex.sha256);
    files.groupedIndex = att;
  }
  const res = await validateCatalogSnapshot(files);
  if (!res.ok) throw new Error(`${releaseId}: snapshot validation failed: ${res.error}`);
  return res.snapshot;
}

function fixtureInputs(template: any): { browserVersion?: string; engineVersion?: string; osVersionToken?: string } {
  const fx = template.fixture ?? {};
  return {
    browserVersion: typeof fx.browser_version === "string" ? fx.browser_version : undefined,
    engineVersion: typeof fx.engine_version === "string" ? fx.engine_version : undefined,
    osVersionToken: typeof fx.os_version_token === "string" ? fx.os_version_token : undefined,
  };
}

/** The byte-exact reconstruction proof for one release: every
 *  active template, fed exactly its recorded fixture inputs, must
 *  reproduce its recorded fixture UA byte for byte. */
function assertFixtureReconstruction(read: CatalogRead, releaseId: string): void {
  const templates = (read.unifiedTemplates() ?? []).filter((t: any) => t.scope_status === "active");
  assert.equal(templates.length, 15, `${releaseId}: the dataset records 15 active templates`);
  for (const template of templates) {
    const res = generateUnifiedUa(read, template.id, fixtureInputs(template));
    assert.equal(res.ok, true, `${releaseId}/${template.id}: expected generation, got ${JSON.stringify(res)}`);
    if (!res.ok) continue;
    assert.equal(
      res.ua,
      template.fixture.ua_string,
      `${releaseId}/${template.id}: reconstruction must equal the recorded fixture byte for byte`,
    );
  }
}

realTest("sequence 6: all 15 verified templates reconstruct their recorded fixtures byte-exactly", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  assert.equal(read.releaseId, SEQ6);
  assertFixtureReconstruction(read, SEQ6);
});

realTest("sequence 5: all 15 verified templates reconstruct their recorded fixtures byte-exactly", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ5));
  assert.equal(read.releaseId, SEQ5);
  assertFixtureReconstruction(read, SEQ5);
});

realTest("sequence 6: all 7 candidate examples are rejected by the engine", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  const candidates = read.candidateExamples() ?? [];
  assert.equal(candidates.length, 7);
  for (const candidate of candidates) {
    const res = generateUnifiedUa(read, candidate.id, { browserVersion: "1.0", engineVersion: "1.0" });
    assert.equal(res.ok, false, `${candidate.id}: a candidate must never generate`);
    if (!res.ok) assert.match(res.error, /candidate example/, candidate.id);
  }
});

realTest("sequence 6: both deferred iPad templates are rejected by the engine", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  for (const id of ["tpl.ipad.safari", "tpl.ipad.chrome"]) {
    assert.equal(read.templateClassification(id), "deferred", id);
    const template = read.unifiedTemplate(id);
    const res = generateUnifiedUa(read, id, fixtureInputs(template));
    assert.equal(res.ok, false, `${id}: a deferred record must never generate`);
    if (!res.ok) assert.match(res.error, /deferred/, id);
  }
});

realTest("sequence 6: excluded records and combinations are prohibited", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  for (const id of ["excl.record.3414977", "excl.combo.windows.safari", "excl.combo.macos.edge"]) {
    const res = generateUnifiedUa(read, id, { browserVersion: "1.0" });
    assert.equal(res.ok, false, `${id}: an excluded record must never generate`);
    if (!res.ok) assert.match(res.error, /excluded/, id);
  }
  for (const [osId, browserId] of [["windows", "safari"], ["macos", "edge"], ["ios-ipad", "firefox"]] as const) {
    const res = resolveUnifiedTemplate(read, osId, browserId);
    assert.equal(res.ok, false, `${osId}+${browserId}: an excluded combination must never resolve`);
    if (!res.ok) assert.match(res.error, /excluded/, `${osId}+${browserId}`);
  }
});

realTest("sequence 6: browser and engine versions never substitute for each other (Opera)", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  const missing = generateUnifiedUa(read, "tpl.windows.opera", { browserVersion: "141.0.0.0" });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.error, /never inferred from the browser version/);
  const res = generateUnifiedUa(read, "tpl.windows.opera", { browserVersion: "141.0.0.0", engineVersion: "158.0.0.0" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.ok(res.ua.includes("Chrome/158.0.0.0"), res.ua);
  assert.ok(res.ua.includes("OPR/141.0.0.0"), res.ua);
  assert.ok(!res.ua.includes("Chrome/141"), res.ua);
  assert.ok(!res.ua.includes("OPR/158"), res.ua);
});

realTest("sequence 6: the Firefox shared group feeds both positions and Gecko stays frozen at any browser version", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  const res = generateUnifiedUa(read, "tpl.windows.firefox", { browserVersion: "145.0" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(res.ua, "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0");
});

realTest("sequence 6: the Yandex template format renders the browser version full, never reduced", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  const res = generateUnifiedUa(read, "tpl.windows.yandex", { browserVersion: "26.11.0.0", engineVersion: "152.0.0.0" });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.ok(res.ua.includes("YaBrowser/26.11.0.0"), res.ua);
  assert.ok(!res.ua.includes("YaBrowser/26.0.0.0"), res.ua);
});

realTest("sequence 6: a dataset that lacks a required version mapping fails closed", async () => {
  const snapshot = await loadRealSnapshot(SEQ6);
  const dataset = JSON.parse(JSON.stringify(snapshot.unifiedCatalog));
  dataset.sections.version_mappings = dataset.sections.version_mappings.filter(
    (m: any) => m.template_id !== "tpl.windows.chrome",
  );
  const read = catalogRead({ ...snapshot, unifiedCatalog: dataset });
  const template = read.unifiedTemplate("tpl.windows.chrome");
  const res = generateUnifiedUa(read, "tpl.windows.chrome", fixtureInputs(template));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no version mapping/);
});

realTest("sequence 4: a genuinely legacy-only published release has no unified generation", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ4));
  assert.equal(read.hasUnifiedDataset(), false);
  const res = generateUnifiedUa(read, "tpl.windows.chrome", { browserVersion: "147.0.0.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no unified dataset/);
});

realTest("sequence 6: desktop selections route through the unified engine in generateBrowserUa", async () => {
  const snapshot = await loadRealSnapshot(SEQ6);
  const read = catalogRead(snapshot);
  const chromeTemplate = read.unifiedTemplate("tpl.windows.chrome");
  const chrome = generateBrowserUa(
    read,
    {
      catalog_release_id: SEQ6,
      platform: "windows",
      device_id: null,
      browser_id: "chrome",
      browser_version: chromeTemplate.fixture.browser_version,
      template_id: null,
    },
    { engineVersion: chromeTemplate.fixture.browser_version },
  );
  assert.equal(chrome.ok, true, JSON.stringify(chrome));
  if (chrome.ok) {
    assert.equal(chrome.ua, chromeTemplate.fixture.ua_string);
    assert.equal(chrome.application, "eligible");
  }
  // Stage 2C: the Opera selection now resolves its recorded
  // pairing (Opera 140.0.0.0 → engine 157.0.0.0) and generates —
  // against a 158 descriptor the generated Chromium token (157)
  // then fails the H2 engine-major rule, which is the failure
  // this assertion pins. The pairing resolution itself is proven
  // by the materialization tests below.
  const opera = generateBrowserUa(
    read,
    {
      catalog_release_id: SEQ6,
      platform: "windows",
      device_id: null,
      browser_id: "opera",
      browser_version: "140.0.0.0",
      template_id: null,
    },
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(opera.ok, false);
  if (!opera.ok) assert.match(opera.error, /engine major mismatch/);
});

/** Stage 2C materialization: a desktop browser selection carries
 *  only a browser version; the engine version an independent
 *  coupling needs must come from the template's recorded pairing.
 *  These tests drive the REAL profile-generation entry points
 *  (generateBrowserUa, the picker, regenerateSelection) over the
 *  published datasets. */
function browserSelection(releaseId: string, template: any): any {
  return {
    catalog_release_id: releaseId,
    platform: template.os_id,
    device_id: null,
    browser_id: template.browser_id,
    browser_version: template.fixture.browser_version,
    template_id: null,
  };
}

for (const releaseId of [SEQ5, SEQ6]) {
  realTest(`${releaseId}: every verified desktop template materializes through generateBrowserUa at its recorded inputs`, async () => {
    const read = catalogRead(await loadRealSnapshot(releaseId));
    const desktop = (read.unifiedTemplates() ?? []).filter(
      (t: any) => t.scope_status === "active" && (t.os_id === "windows" || t.os_id === "macos"),
    );
    assert.equal(desktop.length, 10, `${releaseId}: 10 verified desktop templates`);
    for (const template of desktop) {
      const descriptor = template.fixture.engine_version ?? template.fixture.browser_version;
      const res = generateBrowserUa(read, browserSelection(releaseId, template), { engineVersion: descriptor });
      assert.equal(res.ok, true, `${releaseId}/${template.id}: ${JSON.stringify(res)}`);
      if (!res.ok) continue;
      assert.equal(res.ua, template.fixture.ua_string, `${releaseId}/${template.id}: byte-exact vs the recorded fixture`);
    }
  });

  realTest(`${releaseId}: Edge, Opera and Yandex resolve their engine versions from the recorded pairing — and only from it`, async () => {
    const read = catalogRead(await loadRealSnapshot(releaseId));
    const independent = (read.unifiedTemplates() ?? []).filter(
      (t: any) =>
        t.scope_status === "active" &&
        (t.os_id === "windows" || t.os_id === "macos") &&
        ["edge", "opera", "yandex"].includes(t.browser_id),
    );
    assert.equal(independent.length, 5, `${releaseId}: Edge/Opera/Yandex desktop templates (macOS Edge is an excluded pair)`);
    for (const template of independent) {
      const fx = template.fixture;
      const res = generateBrowserUa(read, browserSelection(releaseId, template), { engineVersion: fx.engine_version });
      assert.equal(res.ok, true, `${releaseId}/${template.id}: ${JSON.stringify(res)}`);
      if (res.ok) {
        assert.equal(res.ua, fx.ua_string, `${releaseId}/${template.id}: byte-exact`);
        assert.equal(res.application, "eligible", `${releaseId}/${template.id}`);
      }
      // A browser version the catalog does not pair with an engine
      // version fails closed — never inferred, never substituted.
      const unrecorded = generateBrowserUa(
        read,
        { ...browserSelection(releaseId, template), browser_version: "999.0.0.0" },
        { engineVersion: fx.engine_version },
      );
      assert.equal(unrecorded.ok, false, `${releaseId}/${template.id}: an unpaired version must fail`);
      if (!unrecorded.ok) assert.match(unrecorded.error, /never inferred/, `${releaseId}/${template.id}`);
    }
  });
}

realTest("sequence 6: explicit regeneration of a stored Edge selection re-derives the same UA through the unified engine", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  const template = read.unifiedTemplate("tpl.windows.edge");
  const engine = catalogEngineVersion({ engine_version: template.fixture.engine_version });
  const res = regenerateSelection(read, browserSelection(SEQ6, template), engine);
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) return;
  assert.equal(res.ua, template.fixture.ua_string);
});

realTest("sequence 6: the picker offers the unified-only Yandex pairs and the recorded Edge pair as eligible options", async () => {
  const read = catalogRead(await loadRealSnapshot(SEQ6));
  const at158 = desktopCatalogOptions(read, catalogEngineVersion({ engine_version: "158.0.0.0" }));
  assert.equal(at158.ok, true, JSON.stringify(at158));
  if (!at158.ok) return;
  const yandex = at158.options.filter((o) => o.browserId === "yandex");
  assert.equal(yandex.length, 2, "windows + macos Yandex, offered once each");
  for (const option of yandex) {
    const template = read.unifiedTemplate(`tpl.${option.platform}.yandex`);
    assert.equal(option.browserVersion, template.fixture.browser_version);
    assert.equal(option.selection.catalog_release_id, SEQ6);
  }
  const edge = at158.options.find((o) => o.platform === "windows" && o.browserId === "edge" && o.browserVersion === "158.0.0.0");
  assert.ok(edge, "the recorded Edge pair is enumerated");
  assert.equal(edge.status, "eligible");
  assert.equal(edge.ua, read.unifiedTemplate("tpl.windows.edge").fixture.ua_string);
  const at152 = desktopCatalogOptions(read, catalogEngineVersion({ engine_version: "152.0.0.0" }));
  assert.equal(at152.ok, true, JSON.stringify(at152));
  if (!at152.ok) return;
  const winYandex = at152.options.find((o) => o.platform === "windows" && o.browserId === "yandex");
  assert.ok(winYandex);
  assert.equal(winYandex.status, "eligible");
  assert.equal(winYandex.ua, read.unifiedTemplate("tpl.windows.yandex").fixture.ua_string);
});

realTest("sequence 6: a missing Android build fails closed on the unified snapshot too", async () => {
  const snapshot = await loadRealSnapshot(SEQ6);
  const devices = JSON.parse(JSON.stringify(snapshot.devices));
  const device = devices.android.find((d: any) => Array.isArray(d.osVersions) && d.osVersions.length > 0);
  assert.ok(device, "the release carries Android devices");
  // Strip every recorded build: whichever OS version the generator
  // resolves as latest, no build exists for it.
  delete device.builds;
  delete device.buildsRecent;
  const versions = snapshot.devices.meta.browserVersions.chromeAndroid as string[];
  const res = generateBrowserUa(
    catalogRead({ ...snapshot, devices }),
    {
      catalog_release_id: SEQ6,
      platform: "android",
      device_id: device.id,
      browser_id: "chrome",
      browser_version: versions[0],
      template_id: null,
    },
    { engineVersion: versions[0] },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no build/);
});

/* ------- templateNeedsEngineVersion (v2.3.0 Stage 3B, ruling G1) -------
 * The helper was module-private until Stage 3B exported it for the
 * User-Agent Studio's engine-version field. Its decisions are
 * pinned here against BOTH published snapshots: exactly the five
 * independent-coupling templates require an engine version, on
 * sequence 5 and sequence 6 alike. */

const ENGINE_VERSION_TEMPLATES = [
  "tpl.macos.opera",
  "tpl.macos.yandex",
  "tpl.windows.edge",
  "tpl.windows.opera",
  "tpl.windows.yandex",
];

for (const releaseId of [SEQ5, SEQ6]) {
  realTest(`${releaseId === SEQ5 ? "sequence 5" : "sequence 6"}: templateNeedsEngineVersion decisions (G1)`, async () => {
    const read = catalogRead(await loadRealSnapshot(releaseId));
    const templates = (read.unifiedTemplates() ?? []).filter((t: any) => t.scope_status === "active");
    assert.equal(templates.length, 15, `${releaseId}: 15 verified templates`);
    for (const template of templates) {
      assert.equal(
        templateNeedsEngineVersion(read, template),
        ENGINE_VERSION_TEMPLATES.includes(template.id),
        `${releaseId}/${template.id}: engine-version requirement`,
      );
    }
    // A candidate id names no unified template record, so there is
    // nothing to judge: the helper is a template-record question,
    // and the Studio asks it only for verified entries.
    assert.equal(read.unifiedTemplate("cand.android.edge"), null);
  });
}
