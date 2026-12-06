import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeJson } from "./catalogVerify.ts";
import type { CatalogPublicKeySlot } from "./catalogKeys.ts";
import type { CatalogStore, CatalogStoreArea } from "./catalogRemoteStore.ts";
import {
  resolveCatalog,
  restoreBundledCatalog,
  rollBackCatalog,
  stageCatalogUpdate,
  type CatalogBaseline,
  type CatalogStepOffer,
} from "./catalogStaging.ts";
import { runCatalogCatchUp } from "./catalogCatchUp.ts";

/** v2.3.0 Stage 1 — the catch-up scenario suite. Candidates are
 *  real signed snapshots built exactly as the staging suite builds
 *  them (bundled data files re-identified, re-hashed, re-signed
 *  with a throwaway key), so every step is judged by the production
 *  pipeline. The scenarios are the ruling's eleven: chain success
 *  from 4 and from the bundled 3, missing/tampered intermediates,
 *  interruption, per-step removal confirmation, stale pointers,
 *  cancel, rollback, restore, and forward update after rollback. */

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const bundledFile = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../../../../public/catalog/${name}`, import.meta.url)));

const pair = generateKeyPairSync("ed25519");
const spki = pair.publicKey.export({ type: "spki", format: "der" });
const testSlots: CatalogPublicKeySlot[] = [
  {
    slot: 1,
    keyId: "rt-key",
    publicKeyBase64: Buffer.from(spki).subarray(spki.length - 32).toString("base64"),
  },
];

interface CandidateSpec {
  releaseId: string;
  releaseSequence: number;
  releaseType: "ordinary" | "removal-bearing";
  breakingChanges?: Record<string, string[]>;
  tamperDevices?: boolean;
  declaredSequence?: number | null;
}

function buildCandidate(spec: CandidateSpec) {
  const rewrite = (name: string, apply: (json: any) => void): Uint8Array => {
    const json = JSON.parse(new TextDecoder().decode(bundledFile(name)));
    apply(json);
    return enc(JSON.stringify(json));
  };
  const desktop = rewrite("desktop-catalog.json", (j) => (j.catalogReleaseId = spec.releaseId));
  let devices = rewrite("devices.json", (j) => (j.meta.catalogReleaseId = spec.releaseId));
  const uaTemplates = rewrite("ua_templates.json", (j) => (j.catalogReleaseId = spec.releaseId));
  if (spec.tamperDevices) {
    devices = new Uint8Array(devices);
    devices[100] = devices[100] ^ 0xff;
  }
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
      note: "Signed test candidate (catch-up suite).",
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
  const url = (name: string) =>
    `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${spec.releaseId}/${name}`;
  const offer: CatalogStepOffer = {
    releaseTag: `catalog-${spec.releaseId}`,
    catalogReleaseId: spec.releaseId,
    manifestUrl: url("catalog-manifest.json"),
    signatureUrl: url("catalog-manifest.sig"),
    declaredSequence: spec.declaredSequence === undefined ? spec.releaseSequence : spec.declaredSequence,
    manifestPrecheck: null,
  };
  const network = new Map<string, Uint8Array>(
    Object.entries(files).map(([name, bytes]) => [url(name), bytes]),
  );
  return { offer, files, network };
}

class MemoryStore implements CatalogStore {
  staging = new Map<string, Map<string, Uint8Array>>();
  snapshots = new Map<string, Map<string, Uint8Array>>();
  pointerCurrent: Uint8Array | null = null;
  pointerPrevious: Uint8Array | null = null;
  private network: Map<string, Uint8Array>;
  constructor(network: Map<string, Uint8Array>) {
    this.network = network;
  }
  async download(releaseId: string, fileName: string, url: string, maxBytes: number): Promise<number> {
    const bytes = this.network.get(url);
    if (bytes === undefined) throw new Error("network 404");
    if (bytes.length > maxBytes) throw new Error("over cap");
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set(fileName, bytes);
    return bytes.length;
  }
  async downloadGroupedIndex(releaseId: string, url: string): Promise<number> {
    const bytes = this.network.get(url);
    if (bytes === undefined) throw new Error("network 404");
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set("devices.standard.json", bytes);
    return bytes.length;
  }
  async validateGroupedIndex(): Promise<null> {
    return null;
  }
  async readFile(area: CatalogStoreArea, releaseId: string, fileName: string): Promise<Uint8Array> {
    const dir = (area === "staging" ? this.staging : this.snapshots).get(releaseId);
    const bytes = dir?.get(fileName);
    if (bytes === undefined) throw new Error("missing file");
    return bytes;
  }
  async promote(releaseId: string): Promise<void> {
    const dir = this.staging.get(releaseId);
    if (dir === undefined) throw new Error("no staging");
    if (this.snapshots.has(releaseId)) throw new Error("snapshot exists");
    this.snapshots.set(releaseId, dir);
    this.staging.delete(releaseId);
  }
  async commitPointer(
    pointerBytes: Uint8Array,
    preserveCurrent: boolean,
    expectedCurrentSha256: string | null,
  ): Promise<void> {
    const actual = this.pointerCurrent ? sha256(this.pointerCurrent) : null;
    if (actual !== expectedCurrentSha256) throw new Error("pointer changed since assessment");
    if (preserveCurrent) this.pointerPrevious = this.pointerCurrent;
    this.pointerCurrent = pointerBytes;
  }
  async readPointer(which: "current" | "previous"): Promise<Uint8Array | null> {
    return which === "current" ? this.pointerCurrent : this.pointerPrevious;
  }
  async restoreBundled(): Promise<void> {
    this.pointerCurrent = enc('{"source":"bundled"}');
    this.pointerPrevious = null;
  }
  async discard(area: CatalogStoreArea, releaseId: string): Promise<void> {
    (area === "staging" ? this.staging : this.snapshots).delete(releaseId);
  }
  async listSnapshots(): Promise<string[]> {
    return [...this.snapshots.keys()].sort();
  }
}

const BUNDLED_BASELINE: CatalogBaseline = {
  releaseId: "2026.11.28.3",
  releaseSequence: 3,
  source: "bundled",
};
const bundledStub = async () =>
  ({ ok: true, snapshot: { releaseId: "2026.11.28.3", releaseSequence: 3 } }) as any;

const ID4 = "2026.12.15.1";
const ID5 = "2026.12.16.1";
const ID6 = "2026.12.17.1";
const ID100 = "2026.12.20.1";
const ID101 = "2026.12.21.1";

function chainStore() {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  const add = (c: ReturnType<typeof buildCandidate>) => {
    for (const [k, v] of c.network) network.set(k, v);
    return c;
  };
  return { store, network, add };
}

async function activate(store: MemoryStore, offer: CatalogStepOffer, baseline: CatalogBaseline) {
  const r = await stageCatalogUpdate(offer, baseline, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  return {
    releaseId: offer.catalogReleaseId,
    releaseSequence: (r as { releaseSequence: number }).releaseSequence,
    source: "remote" as const,
  };
}

async function resolvedBaseline(store: MemoryStore) {
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  return resolved.baseline;
}

test("scenario 1: catch-up 4 -> 5 -> 6 applies both verified steps", async () => {
  const { store, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  const c6 = add(buildCandidate({ releaseId: ID6, releaseSequence: 6, releaseType: "ordinary" }));
  const r = await runCatalogCatchUp([c5.offer, c6.offer], base4, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  if (r.status === "activated") {
    assert.equal(r.releaseSequence, 6);
    assert.equal(r.appliedSteps, 2);
  }
  assert.equal((await resolvedBaseline(store))?.releaseId, ID6);
});

test("scenario 2: catch-up from the bundled baseline 3 -> 6", async () => {
  const { store, add } = chainStore();
  const steps = [
    add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" })).offer,
    add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" })).offer,
    add(buildCandidate({ releaseId: ID6, releaseSequence: 6, releaseType: "ordinary" })).offer,
  ];
  const r = await runCatalogCatchUp(steps, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  assert.equal((await resolvedBaseline(store))?.releaseSequence, 6);
});

test("scenario 3: a missing intermediate is rejected — path-unavailable undeclared, failed declared", async () => {
  const { store, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  // Archival-style step: no declared sequence, straight from 4 to 6.
  const c6a = add(
    buildCandidate({ releaseId: ID6, releaseSequence: 6, releaseType: "ordinary", declaredSequence: null }),
  );
  const r1 = await runCatalogCatchUp([c6a.offer], base4, { store, slots: testSlots });
  assert.equal(r1.status, "path-unavailable", JSON.stringify(r1));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID4);
  // Pointer-style step: the pointer declared 6 as the next step —
  // the manifest agrees with the declaration, but the sequence
  // rule itself refuses the jump: a verification-class failure.
  const c6b = add(buildCandidate({ releaseId: ID6, releaseSequence: 6, releaseType: "ordinary" }));
  const r2 = await runCatalogCatchUp([c6b.offer], base4, { store, slots: testSlots });
  assert.equal(r2.status, "failed", JSON.stringify(r2));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID4);
});

test("scenario 4: a tampered intermediate stops the chain; later steps never apply", async () => {
  const { store, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  const c5 = add(
    buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary", tamperDevices: true }),
  );
  const c6 = add(buildCandidate({ releaseId: ID6, releaseSequence: 6, releaseType: "ordinary" }));
  const r = await runCatalogCatchUp([c5.offer, c6.offer], base4, { store, slots: testSlots });
  assert.equal(r.status, "failed", JSON.stringify(r));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID4);
  assert.deepEqual(await store.listSnapshots(), [ID4]);
});

test("scenario 5: an interrupted catch-up preserves the last applied snapshot", async () => {
  const { store, network, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  const c6 = add(buildCandidate({ releaseId: ID6, releaseSequence: 6, releaseType: "ordinary" }));
  // Break step 6's data downloads (manifest + signature still serve).
  for (const name of ["desktop-catalog.json", "devices.json", "ua_templates.json"]) {
    network.delete(c6.offer.manifestUrl.replace("catalog-manifest.json", name));
  }
  const r = await runCatalogCatchUp([c5.offer, c6.offer], base4, { store, slots: testSlots });
  assert.equal(r.status, "failed", JSON.stringify(r));
  if (r.status === "failed") assert.equal(r.appliedBaseline.releaseId, ID5);
  assert.equal((await resolvedBaseline(store))?.releaseId, ID5);
});

test("scenario 6: a removal-bearing intermediate gets its own confirmation; the chain resumes from it", async () => {
  const bc = { removedDevices: ["galaxy-a52"], removedBrowserVersions: [], removedTemplates: [] };
  const { store, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  const c100 = add(
    buildCandidate({
      releaseId: ID100,
      releaseSequence: 100,
      releaseType: "removal-bearing",
      breakingChanges: bc,
    }),
  );
  const c101 = add(buildCandidate({ releaseId: ID101, releaseSequence: 101, releaseType: "ordinary" }));
  const r = await runCatalogCatchUp([c5.offer, c100.offer, c101.offer], base4, {
    store,
    slots: testSlots,
  });
  assert.equal(r.status, "confirmation-required", JSON.stringify(r));
  if (r.status !== "confirmation-required") return;
  assert.equal(r.stepIndex, 1);
  assert.deepEqual(r.breakingChanges, bc);
  assert.equal(r.appliedBaseline.releaseId, ID5);
  // Not confirmed: the active catalog stands at the last applied step.
  assert.equal((await resolvedBaseline(store))?.releaseId, ID5);
  // Confirmed with DIFFERENT lists than authenticated: refused.
  const refused = await runCatalogCatchUp([c100.offer, c101.offer], r.appliedBaseline, {
    store,
    slots: testSlots,
    confirmedBreakingChanges: { removedDevices: ["pixel-8"], removedBrowserVersions: [], removedTemplates: [] },
  });
  assert.equal(refused.status, "failed", JSON.stringify(refused));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID5);
  // Confirmed exactly: the chain resumes and completes.
  const resumed = await runCatalogCatchUp([c100.offer, c101.offer], r.appliedBaseline, {
    store,
    slots: testSlots,
    confirmedBreakingChanges: bc,
  });
  assert.equal(resumed.status, "activated", JSON.stringify(resumed));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID101);
});

test("scenario 11b: a corrupt stored snapshot is replaced by the freshly verified staging", async () => {
  const { store, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  // A foreign/corrupt snapshot directory already squats on the
  // candidate's id (e.g. left by a damaged install).
  store.snapshots.set(ID5, new Map([["devices.json", enc("garbage")]]));
  const r = await runCatalogCatchUp([c5.offer], base4, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID5);
});

test("scenario 7: a stale step never downgrades the active catalog", async () => {
  const { store, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  const base5 = await activate(store, c5.offer, base4);
  const r = await runCatalogCatchUp([c4.offer], base5, { store, slots: testSlots });
  assert.equal(r.status, "failed", JSON.stringify(r));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID5);
});

test("scenarios 8-11: cancel leaves active unchanged; rollback, restore, forward update", async () => {
  const { store, add } = chainStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const base4 = await activate(store, c4.offer, BUNDLED_BASELINE);
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  const c6 = add(buildCandidate({ releaseId: ID6, releaseSequence: 6, releaseType: "ordinary" }));
  // Scenario 8 (cancel/Later): a discovered chain that is never
  // run changes nothing — activation is always explicit.
  assert.equal((await resolvedBaseline(store))?.releaseId, ID4);
  const r = await runCatalogCatchUp([c5.offer, c6.offer], base4, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  // Scenario 9: rollback returns to 5.
  const rb = await rollBackCatalog({ store, slots: testSlots });
  assert.equal(rb.status, "rolled-back", JSON.stringify(rb));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID5);
  // Scenario 11: a forward update after the explicit rollback.
  const base5: CatalogBaseline = { releaseId: ID5, releaseSequence: 5, source: "remote" };
  const fwd = await runCatalogCatchUp([c6.offer], base5, { store, slots: testSlots });
  assert.equal(fwd.status, "activated", JSON.stringify(fwd));
  assert.equal((await resolvedBaseline(store))?.releaseId, ID6);
  // Scenario 10: Restore Bundled returns to the bundled baseline 3.
  const rr = await restoreBundledCatalog({ store });
  assert.equal(rr.status, "restored", JSON.stringify(rr));
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
  assert.equal(resolved.baseline?.releaseSequence, 3);
});
