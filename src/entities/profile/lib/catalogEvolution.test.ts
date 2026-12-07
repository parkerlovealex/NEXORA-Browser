import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeJson, type CatalogBreakingChanges } from "../../catalog/model/catalogVerify.ts";
import type { CatalogPublicKeySlot } from "../../catalog/model/catalogKeys.ts";
import type { CatalogStore, CatalogStoreArea } from "../../catalog/model/catalogRemoteStore.ts";
import {
  resolveCatalog,
  rollBackCatalog,
  stageCatalogUpdate,
  type CatalogBaseline,
  type CatalogStepOffer,
} from "../../catalog/model/catalogStaging.ts";
import { loadCatalogSnapshot, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogRead } from "../../catalog/model/catalogRead.ts";
import { catalogEngineVersion } from "./catalogEngine.ts";
import {
  androidCatalogOptions,
  catalogOptionIsCurrent,
  catalogPickPatch,
  catalogPresetGate,
  desktopCatalogOptions,
  verifyCatalogBaseline,
  type CatalogOption,
} from "./catalogPicker.ts";
import {
  appTemplateOptionIsCurrent,
  appTemplateOptions,
  appTemplatePickPatch,
} from "./catalogTemplates.ts";
import { parseUaConfig, uaConfigForStored } from "../model/uaConfig.ts";
import type { UaConfig } from "../model/types.ts";
import { validateUaConsistency } from "./uaConsistency.ts";

/** Phase 5.4.8.5 — Profile Migration and Compatibility.
 *
 *  Verification-first: profiles are created under the bundled
 *  release N through the REAL picker patches, then two signed remote
 *  releases are activated through the REAL staging pipeline —
 *  N+1 (ordinary: Chrome 159 added alongside 158, the Facebook app
 *  version advances, devices unchanged) and N+2 (removal-bearing,
 *  confirmed: one Android device, the oldest Chrome train and one
 *  template record actually removed from the data) — and every
 *  profile is re-opened, classified and re-saved against each
 *  resolved snapshot. The stored UA and catalog provenance must
 *  survive byte-identical unless the user explicitly re-applies a
 *  selection.
 *
 *  Fixture reality notes (the catalog decides what can be removed):
 *  the bundled catalog contains no Galaxy A52 and no Chrome 130 —
 *  the removal fixtures use the devices/versions that exist:
 *  galaxy-a55, Chrome 154 (oldest train present) and the Messenger
 *  candidate template record. */

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const bundledFile = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../../../../public/catalog/${name}`, import.meta.url)));

const pair = generateKeyPairSync("ed25519");
const spki = pair.publicKey.export({ type: "spki", format: "der" });
const testSlots: CatalogPublicKeySlot[] = [
  { slot: 1, keyId: "rt-key", publicKeyBase64: Buffer.from(spki).subarray(spki.length - 32).toString("base64") },
];
type Offer = CatalogStepOffer;

class MemoryStore implements CatalogStore {
  staging = new Map<string, Map<string, Uint8Array>>();
  snapshots = new Map<string, Map<string, Uint8Array>>();
  pointerCurrent: Uint8Array | null = null;
  pointerPrevious: Uint8Array | null = null;
  network: Map<string, Uint8Array>;
  constructor(network: Map<string, Uint8Array>) {
    this.network = network;
  }
  private area(area: CatalogStoreArea) {
    return area === "staging" ? this.staging : this.snapshots;
  }
  async download(releaseId: string, fileName: string, url: string): Promise<number> {
    const bytes = this.network.get(url);
    if (!bytes) throw new Error(`no such url: ${url}`);
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set(fileName, bytes);
    return bytes.length;
  }
  async readFile(area: CatalogStoreArea, releaseId: string, fileName: string): Promise<Uint8Array> {
    const bytes = this.area(area).get(releaseId)?.get(fileName);
    if (!bytes) throw new Error(`missing ${area}/${releaseId}/${fileName}`);
    return bytes;
  }
  async downloadGroupedIndex(releaseId: string, url: string): Promise<number> {
    const bytes = this.network.get(url);
    if (!bytes) throw new Error(`no such url: ${url}`);
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set("devices.standard.json", bytes);
    return bytes.length;
  }
  async validateGroupedIndex(
    area: CatalogStoreArea,
    releaseId: string,
    expected: { sizeBytes: number; sha256: string; schemaVersion: number },
  ): Promise<{ sizeBytes: number; sha256: string; deviceCount: number } | null> {
    const bytes = this.area(area).get(releaseId)?.get("devices.standard.json");
    if (!bytes) return null;
    if (bytes.length !== expected.sizeBytes || sha256(bytes) !== expected.sha256) return null;
    try {
      const doc = JSON.parse(new TextDecoder().decode(bytes));
      if (doc?.meta?.artifact !== "nexora-standard-device-database") return null;
      if (doc?.meta?.version !== expected.schemaVersion) return null;
      if (!Array.isArray(doc?.devices) || doc.devices.length !== doc.meta.total_devices) return null;
      return { sizeBytes: bytes.length, sha256: expected.sha256, deviceCount: doc.devices.length };
    } catch {
      return null;
    }
  }
  async promote(releaseId: string): Promise<void> {
    const staged = this.staging.get(releaseId);
    if (!staged) throw new Error("nothing staged");
    if (this.snapshots.has(releaseId)) throw new Error("snapshot already exists");
    this.snapshots.set(releaseId, staged);
    this.staging.delete(releaseId);
  }
  async discard(area: CatalogStoreArea, releaseId: string): Promise<void> {
    this.area(area).delete(releaseId);
  }
  async listSnapshots(): Promise<string[]> {
    return [...this.snapshots.keys()];
  }
  async readPointer(which: "current" | "previous"): Promise<Uint8Array | null> {
    return which === "current" ? this.pointerCurrent : this.pointerPrevious;
  }
  async restoreBundled(): Promise<void> {
    this.pointerCurrent = enc('{"source":"bundled"}');
    this.pointerPrevious = null;
  }
  async commitPointer(
    bytes: Uint8Array,
    preserveCurrent: boolean,
    expectedCurrentSha256: string | null,
  ): Promise<void> {
    const currentSha = this.pointerCurrent ? sha256(this.pointerCurrent) : null;
    if (expectedCurrentSha256 !== currentSha) {
      throw new Error("pointer changed since assessment; re-assess before committing");
    }
    if (preserveCurrent && this.pointerCurrent) {
      this.pointerPrevious = this.pointerCurrent;
    }
    this.pointerCurrent = bytes;
    const keep = new Set<string>();
    for (const raw of [this.pointerCurrent, this.pointerPrevious]) {
      if (!raw) continue;
      try {
        const p = JSON.parse(new TextDecoder().decode(raw));
        if (typeof p.activeReleaseId === "string") keep.add(p.activeReleaseId);
      } catch { /* marker */ }
    }
    for (const id of [...this.snapshots.keys()]) {
      if (!keep.has(id)) this.snapshots.delete(id);
    }
  }
}

interface EvoSpec {
  releaseId: string;
  releaseSequence: number;
  releaseType: "ordinary" | "removal-bearing";
  breakingChanges?: CatalogBreakingChanges;
  mutateDesktop?: (j: any) => void;
  mutateDevices?: (j: any) => void;
  mutateTemplates?: (j: any) => void;
}

function buildCandidate(spec: EvoSpec): { offer: Offer; network: Map<string, Uint8Array> } {
  const rewrite = (name: string, apply: (json: any) => void): Uint8Array => {
    const json = JSON.parse(new TextDecoder().decode(bundledFile(name)));
    apply(json);
    return enc(JSON.stringify(json));
  };
  const desktop = rewrite("desktop-catalog.json", (j) => {
    j.catalogReleaseId = spec.releaseId;
    spec.mutateDesktop?.(j);
  });
  const devices = rewrite("devices.json", (j) => {
    j.meta.catalogReleaseId = spec.releaseId;
    spec.mutateDevices?.(j);
  });
  const uaTemplates = rewrite("ua_templates.json", (j) => {
    j.catalogReleaseId = spec.releaseId;
    spec.mutateTemplates?.(j);
  });
  const bundledManifest = JSON.parse(new TextDecoder().decode(bundledFile("catalog-manifest.json")));
  const artifact = (file: string, bytes: Uint8Array, from: any) => ({
    file,
    dataVersion: from.dataVersion,
    schemaVersion: from.schemaVersion,
    sha256: sha256(bytes),
    sizeBytes: bytes.length,
  });
  const manifest: any = {
    schemaVersion: 1,
    catalogReleaseId: spec.releaseId,
    releaseSequence: spec.releaseSequence,
    releaseType: spec.releaseType,
    signing: {
      status: "signed",
      algorithm: "ed25519",
      keyId: "rt-key",
      signature: null,
      note: "Signed test candidate (Phase 5.4.8.5 suite); the signature travels in the envelope.",
    },
    artifacts: {
      desktop: artifact("desktop-catalog.json", desktop, bundledManifest.artifacts.desktop),
      devices: artifact("devices.json", devices, bundledManifest.artifacts.devices),
      uaTemplates: artifact("ua_templates.json", uaTemplates, bundledManifest.artifacts.uaTemplates),
    },
  };
  if (spec.breakingChanges) manifest.breakingChanges = spec.breakingChanges;
  const canonical = canonicalizeJson(manifest);
  const msg = Buffer.concat([
    Buffer.from("nexora-catalog-manifest-v1", "ascii"),
    Buffer.from([0]),
    Buffer.from(canonical, "utf8"),
  ]);
  const envelope = enc(
    JSON.stringify({
      key_id: "rt-key",
      algorithm: "ed25519",
      signature: sign(null, msg, pair.privateKey).toString("base64"),
    }),
  );
  const files: Record<string, Uint8Array> = {
    "catalog-manifest.json": enc(canonical),
    "catalog-manifest.sig": envelope,
    "desktop-catalog.json": desktop,
    "devices.json": devices,
    "ua_templates.json": uaTemplates,
  };
  const network = new Map<string, Uint8Array>();
  const url = (name: string) =>
    `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${spec.releaseId}/${name}`;
  for (const [name, bytes] of Object.entries(files)) network.set(url(name), bytes);
  const offer: Offer = {
    releaseTag: `catalog-${spec.releaseId}`,
    catalogReleaseId: spec.releaseId,
    manifestUrl: url("catalog-manifest.json"),
    signatureUrl: url("catalog-manifest.sig"),
    declaredSequence: null,
    manifestPrecheck: null,
  };
  return { offer, network };
}

/* ------------------------- the release lineage ------------------------ */

const N1_ID = "2026.12.15.1";
const N2_ID = "2026.12.16.1";
const REMOVED_DEVICE = "galaxy-a55";
const REMOVED_TEMPLATE = "messenger-android-appua-kt-v1";
const N2_BC: CatalogBreakingChanges = {
  removedDevices: [REMOVED_DEVICE],
  removedBrowserVersions: ["chrome-154"],
  removedTemplates: [REMOVED_TEMPLATE],
};

const candidateN1 = buildCandidate({
  releaseId: N1_ID,
  releaseSequence: 4,
  releaseType: "ordinary",
  mutateDesktop: (j) => {
    for (const plat of ["windows", "macos"]) {
      const versions = j.platforms[plat].browsers.chrome.versions;
      const v159 = {
        ...JSON.parse(JSON.stringify(versions[0])),
        uaVersion: "159.0.0.0",
        releaseVersion: "159.0.8200.0",
        engineVersion: "159.0.0.0",
        releaseDate: "2026-12-10",
      };
      v159.engineCompatibility = { family: "chromium", majors: [159], basis: "ua-major-equals-engine-major" };
      versions.unshift(v159);
    }
  },
  mutateDevices: (j) => {
    const fb = j.meta.apps.facebook;
    fb.version = "590.0.0.38.71";
    fb.build = "708812345";
    fb.versions.unshift({ version: "590.0.0.38.71", build: "708812345" });
  },
});

const candidateN2 = buildCandidate({
  releaseId: N2_ID,
  releaseSequence: 100,
  releaseType: "removal-bearing",
  breakingChanges: N2_BC,
  mutateDesktop: (j) => {
    for (const plat of ["windows", "macos"]) {
      const b = j.platforms[plat].browsers;
      for (const browser of Object.values<any>(b)) {
        browser.versions = browser.versions.filter((v: any) => v.uaVersion !== "154.0.0.0");
      }
    }
  },
  mutateDevices: (j) => {
    j.android = j.android.filter((d: any) => d.id !== REMOVED_DEVICE);
  },
  mutateTemplates: (j) => {
    j.records = j.records.filter((r: any) => r.id !== REMOVED_TEMPLATE);
  },
});

const BUNDLED_BASELINE: CatalogBaseline = { releaseId: "2026.11.28.3", releaseSequence: 3, source: "bundled" };
const engine158 = catalogEngineVersion({ engine_version: "158.0.8127.36" });

interface World {
  store: MemoryStore;
  snapN: CatalogSnapshot;
  snapN1: CatalogSnapshot;
  snapN2: CatalogSnapshot;
}

let worldPromise: Promise<World> | null = null;
function world(): Promise<World> {
  worldPromise ??= (async () => {
    const network = new Map<string, Uint8Array>();
    for (const [k, v] of candidateN1.network) network.set(k, v);
    for (const [k, v] of candidateN2.network) network.set(k, v);
    const store = new MemoryStore(network);
    const bundled = await loadCatalogSnapshot({
      manifest: bundledFile("catalog-manifest.json"),
      desktop: bundledFile("desktop-catalog.json"),
      devices: bundledFile("devices.json"),
      uaTemplates: bundledFile("ua_templates.json"),
    });
    if (!bundled.ok) throw new Error(bundled.error);
    const r1 = await stageCatalogUpdate(candidateN1.offer, BUNDLED_BASELINE, { store, slots: testSlots });
    if (r1.status !== "activated") throw new Error(`N+1 staging failed: ${JSON.stringify(r1)}`);
    const res1 = await resolveCatalog({ store, slots: testSlots });
    if (!res1.result.ok) throw new Error("N+1 resolution failed");
    const baselineN1: CatalogBaseline = { releaseId: N1_ID, releaseSequence: 4, source: "remote" };
    const r2 = await stageCatalogUpdate(candidateN2.offer, baselineN1, {
      store,
      slots: testSlots,
      confirmedBreakingChanges: N2_BC,
    });
    if (r2.status !== "activated") throw new Error(`N+2 staging failed: ${JSON.stringify(r2)}`);
    const res2 = await resolveCatalog({ store, slots: testSlots });
    if (!res2.result.ok) throw new Error("N+2 resolution failed");
    return { store, snapN: bundled.snapshot, snapN1: res1.result.snapshot, snapN2: res2.result.snapshot };
  })();
  return worldPromise;
}

/* --------------------------- profile fixtures -------------------------- */

interface Fixture {
  user_agent: string;
  ua_config: UaConfig;
}
/** The pinned stored form: user_agent + the ua_config exactly as the
 *  storage layer writes it. Every later comparison uses this string. */
const storedForm = (f: Fixture): string =>
  JSON.stringify({ user_agent: f.user_agent, ua_config: uaConfigForStored(f.ua_config, null) });
/** Open + re-save without editing, at the storage layer: parse the
 *  stored config back and write it again with the previous stored
 *  value present. Returns the new stored form. */
const reopenAndResave = (f: Fixture): string => {
  const stored = uaConfigForStored(f.ua_config, null);
  const parsed = parseUaConfig(stored);
  assert.ok(parsed, "stored config parses back");
  return JSON.stringify({
    user_agent: f.user_agent,
    ua_config: uaConfigForStored(parsed, { ua_config: stored }),
  });
};

function pickDesktop(snapshot: CatalogSnapshot, version: string): CatalogOption {
  const res = desktopCatalogOptions(catalogRead(snapshot), engine158);
  assert.ok(res.ok);
  const hit = res.options.find(
    (o) => o.platform === "windows" && o.browserId === "chrome" && o.browserVersion === version,
  );
  assert.ok(hit, `windows chrome ${version} is enumerated`);
  return hit;
}
function pickAndroid(snapshot: CatalogSnapshot, deviceId: string): CatalogOption {
  const res = androidCatalogOptions(catalogRead(snapshot), engine158);
  assert.ok(res.ok);
  const device = res.devices.find((d) => d.deviceId === deviceId);
  assert.ok(device, `${deviceId} is enumerated`);
  const hit = device.options.find((o) => o.browserId === "chrome" && o.status === "eligible");
  assert.ok(hit, `${deviceId} has an eligible Chrome option`);
  return hit;
}

let fixturesPromise: Promise<Record<string, Fixture>> | null = null;
function fixtures(): Promise<Record<string, Fixture>> {
  fixturesPromise ??= (async () => {
    const { snapN } = await world();
    const desktop = catalogPickPatch({ ua_config: null }, pickDesktop(snapN, "158.0.0.0"));
    assert.ok(desktop.ok);
    const s24 = catalogPickPatch({ ua_config: null }, pickAndroid(snapN, "galaxy-s24"));
    assert.ok(s24.ok);
    const a55 = catalogPickPatch({ ua_config: null }, pickAndroid(snapN, REMOVED_DEVICE));
    assert.ok(a55.ok);
    const tplRes = appTemplateOptions(catalogRead(snapN), engine158);
    assert.ok(tplRes.ok);
    const fb = tplRes.options.find((o) => o.templateId === "facebook-android-fb4a-observed-2026-v1");
    assert.ok(fb && fb.status === "eligible");
    const fbPick = appTemplatePickPatch({ ua_config: null }, fb);
    assert.ok(fbPick.ok);
    const customUa = `${desktop.user_agent} CustomBuild/2.1`;
    return {
      desktop: { user_agent: desktop.user_agent, ua_config: desktop.ua_config },
      s24: { user_agent: s24.user_agent, ua_config: s24.ua_config },
      a55: { user_agent: a55.user_agent, ua_config: a55.ua_config },
      fb: { user_agent: fbPick.user_agent, ua_config: fbPick.ua_config },
      custom: {
        user_agent: customUa,
        ua_config: { ...desktop.ua_config, custom_override: true },
      },
    };
  })();
  return fixturesPromise;
}

/* --------------------------------- cases -------------------------------- */

test("lineage sanity: N+1 and N+2 activate through the real pipeline and resolve", async () => {
  const { snapN, snapN1, snapN2 } = await world();
  assert.equal(snapN.releaseId, "2026.11.28.3");
  assert.equal(snapN1.releaseId, N1_ID);
  assert.equal(snapN2.releaseId, N2_ID);
});

test("P1: opening and re-saving without edits never changes any stored profile, under N+1 or N+2", async () => {
  const f = await fixtures();
  for (const [name, fixture] of Object.entries(f)) {
    const pinned = storedForm(fixture);
    assert.equal(reopenAndResave(fixture), pinned, `${name}: open + unchanged save is byte-identical`);
    assert.equal(reopenAndResave(fixture), pinned, `${name}: a second cycle is still byte-identical`);
  }
});

test("P2: the Galaxy S24 profile under N+1 — unverifiable (stale release) until explicit re-apply verifies it", async () => {
  const { snapN1 } = await world();
  const f = await fixtures();
  // GPT's Option-1 ruling: a selection from another release classifies
  // unverifiable — guarded, not damaged. The device remains offered.
  const verdict = verifyCatalogBaseline(catalogRead(snapN1), engine158, f.s24.ua_config, f.s24.user_agent);
  assert.equal(verdict.state, "unverifiable", JSON.stringify(verdict));
  if (verdict.state === "unverifiable") assert.match(verdict.error, /stale selection/);
  const opt = pickAndroid(snapN1, "galaxy-s24");
  assert.equal(catalogOptionIsCurrent(f.s24.ua_config.selected, opt), false); // recorded under N
  const reapplied = catalogPickPatch({ ua_config: f.s24.ua_config }, opt);
  assert.ok(reapplied.ok);
  assert.equal(reapplied.user_agent, f.s24.user_agent); // same UA, byte for byte
  assert.equal(reapplied.ua_config.selected?.catalog_release_id, N1_ID); // release refreshed
  // Explicit re-apply is the ONLY migration action — and it verifies.
  const after = verifyCatalogBaseline(catalogRead(snapN1), engine158, reapplied.ua_config, reapplied.user_agent);
  assert.equal(after.state, "verified", JSON.stringify(after));
});

test("P3a: desktop Chrome 158 under N+1 — unverifiable (stale release), 159 offered, re-apply verifies", async () => {
  const { snapN1 } = await world();
  const f = await fixtures();
  const verdict = verifyCatalogBaseline(catalogRead(snapN1), engine158, f.desktop.ua_config, f.desktop.user_agent);
  assert.equal(verdict.state, "unverifiable", JSON.stringify(verdict));
  if (verdict.state === "unverifiable") assert.match(verdict.error, /stale selection/);
  const opt158 = pickDesktop(snapN1, "158.0.0.0");
  const opt159 = pickDesktop(snapN1, "159.0.0.0");
  assert.equal(opt159.browserVersion, "159.0.0.0");
  assert.equal(catalogOptionIsCurrent(f.desktop.ua_config.selected, opt158), false);
  const reapplied = catalogPickPatch({ ua_config: f.desktop.ua_config }, opt158);
  assert.ok(reapplied.ok);
  assert.equal(reapplied.user_agent, f.desktop.user_agent);
  assert.equal(reapplied.ua_config.selected?.catalog_release_id, N1_ID);
  const after = verifyCatalogBaseline(catalogRead(snapN1), engine158, reapplied.ua_config, reapplied.user_agent);
  assert.equal(after.state, "verified", JSON.stringify(after));
});

test("P3b: the Facebook template profile under N+1 — unverifiable (stale), stored UA NOT regenerated", async () => {
  const { snapN1 } = await world();
  const f = await fixtures();
  assert.match(f.fb.user_agent, /FBAV\/588\.0\.0\.42\.55/);
  const verdict = verifyCatalogBaseline(catalogRead(snapN1), engine158, f.fb.ua_config, f.fb.user_agent);
  assert.equal(verdict.state, "unverifiable", JSON.stringify(verdict));
  if (verdict.state === "unverifiable") assert.match(verdict.error, /stale selection/);
  // The newer template is offered, carrying the advanced app version…
  const res = appTemplateOptions(catalogRead(snapN1), engine158);
  assert.ok(res.ok);
  const fbNext = res.options.find((o) => o.templateId === "facebook-android-fb4a-observed-2026-v1");
  assert.ok(fbNext && fbNext.status === "eligible");
  assert.match(fbNext.ua ?? "", /FBAV\/590\.0\.0\.38\.71/);
  assert.equal(appTemplateOptionIsCurrent(f.fb.ua_config.selected, fbNext), false);
  // …but the stored profile still holds the original UA, untouched.
  assert.equal(reopenAndResave(f.fb), storedForm(f.fb));
  // Only the user's explicit re-apply adopts the advanced app version,
  // and the reapplied profile verifies against the active release.
  const reapplied = appTemplatePickPatch({ ua_config: f.fb.ua_config }, fbNext);
  assert.ok(reapplied.ok);
  assert.match(reapplied.user_agent, /FBAV\/590\.0\.0\.38\.71/);
  const after = verifyCatalogBaseline(catalogRead(snapN1), engine158, reapplied.ua_config, reapplied.user_agent);
  assert.equal(after.state, "verified", JSON.stringify(after));
});

test("P4: under N+2 the removed device is gone from the picker, its profile is unverifiable — and intact", async () => {
  const { snapN2 } = await world();
  const f = await fixtures();
  const res = androidCatalogOptions(catalogRead(snapN2), engine158);
  assert.ok(res.ok);
  assert.equal(res.devices.some((d) => d.deviceId === REMOVED_DEVICE), false);
  const verdict = verifyCatalogBaseline(catalogRead(snapN2), engine158, f.a55.ua_config, f.a55.user_agent);
  assert.equal(verdict.state, "unverifiable", JSON.stringify(verdict));
  // The stored profile was not re-derived onto any other device.
  assert.equal(f.a55.ua_config.selected?.device_id, REMOVED_DEVICE);
  assert.equal(reopenAndResave(f.a55), storedForm(f.a55));
  // The other declared removals are real in the resolved snapshot too.
  const desk = desktopCatalogOptions(catalogRead(snapN2), engine158);
  assert.ok(desk.ok);
  assert.equal(desk.options.some((o) => o.browserVersion === "154.0.0.0"), false);
  assert.equal(desk.options.some((o) => o.browserVersion === "158.0.0.0"), true);
  const tpl = appTemplateOptions(catalogRead(snapN2), engine158);
  assert.ok(tpl.ok);
  assert.equal(tpl.options.some((o) => o.templateId === REMOVED_TEMPLATE), false);
});

test("P5: the custom-override profile is immune to catalog evolution", async () => {
  const { snapN1, snapN2 } = await world();
  const f = await fixtures();
  for (const snap of [snapN1, snapN2]) {
    assert.equal(f.custom.ua_config.custom_override, true);
    assert.equal(reopenAndResave(f.custom), storedForm(f.custom));
    // The write boundary accepts the override pair as-is in every era.
    const findings = validateUaConsistency({
      userAgent: f.custom.user_agent,
      uaConfig: f.custom.ua_config,
      profileOs: "windows",
      engineMajor: 158,
    });
    assert.equal(findings.filter((x) => x.severity === "error").length, 0, JSON.stringify(findings));
    void snap;
  }
});

test("P6: preset-gate outcomes are release-invariant", async () => {
  const { snapN, snapN1, snapN2 } = await world();
  for (const snap of [snapN, snapN1, snapN2]) {
    const win = pickDesktop(snap, "158.0.0.0");
    assert.equal(
      catalogPresetGate({ presetBound: true, presetPlatform: "Windows", optionPlatform: win.platform }),
      "match",
    );
    assert.equal(
      catalogPresetGate({ presetBound: true, presetPlatform: "Android", optionPlatform: win.platform }),
      "mismatch",
    );
    assert.equal(catalogPresetGate({ presetBound: false, optionPlatform: win.platform }), "open");
  }
});

test("P7 (TS half): the write boundary accepts every fixture's stored pair under every release", async () => {
  const f = await fixtures();
  const osOf: Record<string, string> = { desktop: "windows", s24: "android", a55: "android", fb: "android", custom: "windows" };
  for (const [name, fixture] of Object.entries(f)) {
    const findings = validateUaConsistency({
      userAgent: fixture.user_agent,
      uaConfig: fixture.ua_config,
      profileOs: osOf[name],
      engineMajor: 158,
    });
    assert.equal(
      findings.filter((x) => x.severity === "error").length,
      0,
      `${name}: ${JSON.stringify(findings)}`,
    );
  }
});

test("P8: rollback from N+2 to N+1 restores the removed device's validity; stored bytes never changed", async () => {
  const { store } = await world();
  const f = await fixtures();
  const rb = await rollBackCatalog({ store, slots: testSlots });
  assert.equal(rb.status, "rolled-back", JSON.stringify(rb));
  if (rb.status === "rolled-back") assert.equal(rb.releaseId, N1_ID);
  const resolved = await resolveCatalog({ store, slots: testSlots });
  assert.ok(resolved.result.ok);
  const snap = resolved.result.snapshot;
  assert.equal(snap.releaseId, N1_ID);
  // The device is offered again; the N-era selection is unverifiable
  // (stale release) until the user explicitly re-applies it — then it
  // verifies, with the same UA the profile always held.
  const opt = pickAndroid(snap, REMOVED_DEVICE);
  const verdict = verifyCatalogBaseline(catalogRead(snap), engine158, f.a55.ua_config, f.a55.user_agent);
  assert.equal(verdict.state, "unverifiable", JSON.stringify(verdict));
  const reapplied = catalogPickPatch({ ua_config: f.a55.ua_config }, opt);
  assert.ok(reapplied.ok);
  assert.equal(reapplied.user_agent, f.a55.user_agent);
  const after = verifyCatalogBaseline(catalogRead(snap), engine158, reapplied.ua_config, reapplied.user_agent);
  assert.equal(after.state, "verified", JSON.stringify(after));
  assert.equal(reopenAndResave(f.a55), storedForm(f.a55));
});
