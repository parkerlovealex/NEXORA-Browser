import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeJson } from "./catalogVerify.ts";
import type { CatalogPublicKeySlot } from "./catalogKeys.ts";
import type { CatalogStore, CatalogStoreArea } from "./catalogRemoteStore.ts";
import {
  expectedCandidateSequence,
  resolveCatalog,
  restoreBundledCatalog,
  rollBackCatalog,
  stageCatalogUpdate,
  type CatalogBaseline,
  type CatalogStepOffer,
} from "./catalogStaging.ts";

/** Phase 5.4.8.3 suite. The pipeline and resolver run against an
 *  in-memory CatalogStore whose "network" is a URL→bytes map, so the
 *  whole suite is offline. Candidate snapshots are REAL: the bundled
 *  catalog's data files with their release IDs rewritten, re-hashed
 *  into a fresh manifest and signed with a throwaway key injected as
 *  the trusted slot — so the accepted verifier and the loader's
 *  validation core judge them exactly as production judges a remote
 *  release. Acceptance rule: only a perfectly formed ordinary
 *  next-sequence release activates; everything else leaves the
 *  pointer and the previously active snapshot untouched. */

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

type Offer = CatalogStepOffer;

interface CandidateSpec {
  releaseId: string;
  releaseSequence: number;
  releaseType: "ordinary" | "removal-bearing";
  breakingChanges?: Record<string, string[]>;
  signWith?: ReturnType<typeof generateKeyPairSync>;
  tamperDevices?: boolean;
  /** The manifest lists the uaCatalog artifact (v2.3.0 Stage 1:
   *  the manifest alone decides — the step offer carries no shape). */
  unified?: boolean;
  /** The manifest's uaCatalog dataVersion (the dataset's DATA
   *  REVISION), independent of the release identity: a carried-
   *  forward dataset retains the earlier revision while the
   *  dataset's own catalog_version follows the release — the real
   *  seq-6 shape (v2.3.0 Stage 1, second corrective ruling).
   *  Defaults to the releaseId (the seq-5 shape). */
  unifiedDataVersion?: string;
  tamperUnified?: boolean;
  badDatasetChecksum?: boolean;
  omitUnifiedFile?: boolean;
  /** The manifest lists the Tier-2 groupedIndex artifact. */
  grouped?: boolean;
  tamperGrouped?: boolean;
  omitGroupedFile?: boolean;
}

/** A synthetic grouped device index in the real seq-6 document
 *  shape (meta + flat device records), small enough for the suite. */
function buildGroupedDoc(count = 3): Uint8Array {
  const devices = Array.from({ length: count }, (_, i) => ({
    brand: "samsung",
    brand_display: "Samsung",
    hardware: { codename: `fixture-${i}` },
    name: `Fixture ${i}`,
    os: { name: "Android", version: "14" },
    release_date: "2024-01-01",
    slug: `fixture-${i}`,
    sources: ["fixture"],
    tier: "grouped-index",
  }));
  return enc(
    JSON.stringify({
      meta: { artifact: "nexora-standard-device-database", version: 1, total_devices: count },
      devices,
    }),
  );
}

/** A synthetic unified dataset with its internal checksum computed
 *  exactly as the publisher computes it (SHA-256 over the canonical
 *  covered object), so the loader's recompute judges it honestly. */
function buildUnifiedDataset(releaseId: string, badChecksum = false): Uint8Array {
  const ds: any = {
    dataset: {
      catalog_version: releaseId,
      schema_version: 1,
      generated_from: "staging test fixture",
      verified_template_count: 15,
      candidate_count: 7,
      deferred_template_count: 2,
      total_known_combinations: 24,
      checksum: { algorithm: "SHA-256", value: "0".repeat(64) },
    },
    sections: {
      ua_templates: [{ id: "tpl.windows.chrome", fixture: { ua_string: "Mozilla/5.0 (fixture)" } }],
      candidate_examples: [],
      exclusions: [],
    },
  };
  const covered = {
    catalog_version: ds.dataset.catalog_version,
    schema_version: ds.dataset.schema_version,
    generated_from: ds.dataset.generated_from,
    verified_template_count: ds.dataset.verified_template_count,
    candidate_count: ds.dataset.candidate_count,
    deferred_template_count: ds.dataset.deferred_template_count,
    total_known_combinations: ds.dataset.total_known_combinations,
    sections: ds.sections,
  };
  ds.dataset.checksum.value = badChecksum
    ? "f".repeat(64)
    : sha256(enc(canonicalizeJson(covered)));
  return enc(JSON.stringify(ds));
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
  const manifestUnified = spec.unified ?? false;
  const unifiedDataset = buildUnifiedDataset(spec.releaseId, spec.badDatasetChecksum ?? false);
  const groupedDoc = buildGroupedDoc();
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
      note: "Signed test candidate (Phase 5.4.8.3 suite); the signature travels in the envelope.",
    },
    artifacts: {
      desktop: artifact("desktop-catalog.json", desktop, bundledManifest.artifacts.desktop),
      devices: artifact("devices.json", devices, bundledManifest.artifacts.devices),
      uaTemplates: artifact("ua_templates.json", uaTemplates, bundledManifest.artifacts.uaTemplates),
      ...(manifestUnified
        ? {
            uaCatalog: {
              file: "unified-catalog.json",
              dataVersion: spec.unifiedDataVersion ?? spec.releaseId,
              schemaVersion: 1,
              sha256: sha256(unifiedDataset),
              sizeBytes: unifiedDataset.length,
              datasetChecksum: JSON.parse(new TextDecoder().decode(unifiedDataset)).dataset.checksum.value,
            },
          }
        : {}),
      ...(spec.grouped
        ? {
            groupedIndex: {
              file: "devices.standard.json",
              dataVersion: spec.releaseId,
              schemaVersion: 1,
              sha256: sha256(groupedDoc),
              sizeBytes: groupedDoc.length,
              tier: "grouped-index",
            },
          }
        : {}),
    },
  };
  if (spec.breakingChanges) manifest.breakingChanges = spec.breakingChanges;
  const canonical = canonicalizeJson(manifest);
  const msg = Buffer.concat([
    Buffer.from("nexora-catalog-manifest-v1", "ascii"),
    Buffer.from([0]),
    Buffer.from(canonical, "utf8"),
  ]);
  const key = spec.signWith ?? pair;
  const envelope = enc(
    JSON.stringify({
      key_id: "rt-key",
      algorithm: "ed25519",
      signature: sign(null, msg, key.privateKey).toString("base64"),
    }),
  );
  const files: Record<string, Uint8Array> = {
    "catalog-manifest.json": enc(canonical),
    "catalog-manifest.sig": envelope,
    "desktop-catalog.json": desktop,
    "devices.json": devices,
    "ua_templates.json": uaTemplates,
  };
  if (manifestUnified) {
    let dataset = unifiedDataset;
    if (spec.tamperUnified) {
      dataset = new Uint8Array(dataset);
      dataset[100] = dataset[100] ^ 0xff;
    }
    if (!spec.omitUnifiedFile) files["unified-catalog.json"] = dataset;
  }
  if (spec.grouped) {
    let doc = groupedDoc;
    if (spec.tamperGrouped) {
      // Same length, still valid JSON — but no longer the bytes the
      // signed manifest's hash names.
      doc = enc(new TextDecoder().decode(doc).replace("Fixture 0", "Fixture X"));
    }
    if (!spec.omitGroupedFile) files["devices.standard.json"] = doc;
  }
  const url = (name: string) =>
    `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${spec.releaseId}/${name}`;
  const offer: Offer = {
    releaseTag: `catalog-${spec.releaseId}`,
    catalogReleaseId: spec.releaseId,
    manifestUrl: url("catalog-manifest.json"),
    signatureUrl: url("catalog-manifest.sig"),
    declaredSequence: null,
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
  downloads = 0;
  failAt: "promote" | "commitPointer" | null = null;
  private network: Map<string, Uint8Array>;
  constructor(network: Map<string, Uint8Array>) {
    this.network = network;
  }
  async download(releaseId: string, fileName: string, url: string, maxBytes: number): Promise<number> {
    this.downloads += 1;
    const bytes = this.network.get(url);
    if (bytes === undefined) throw new Error("network 404");
    if (bytes.length > maxBytes) throw new Error("over cap");
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set(fileName, bytes);
    return bytes.length;
  }
  async downloadGroupedIndex(releaseId: string, url: string, _totalStagingBytes: number): Promise<number> {
    this.downloads += 1;
    const bytes = this.network.get(url);
    if (bytes === undefined) throw new Error("network 404");
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set("devices.standard.json", bytes);
    return bytes.length;
  }
  async validateGroupedIndex(
    area: CatalogStoreArea,
    releaseId: string,
    expected: { sizeBytes: number; sha256: string; schemaVersion: number },
  ): Promise<{ sizeBytes: number; sha256: string; deviceCount: number } | null> {
    // Mirrors the native validator's contract for fixtures: exact
    // size + SHA-256 against the manifest entry, then the document
    // structure — meta identity/version and the declared device
    // count agreeing with the actual record array.
    const dir = (area === "staging" ? this.staging : this.snapshots).get(releaseId);
    const bytes = dir?.get("devices.standard.json");
    if (bytes === undefined) return null;
    if (bytes.length !== expected.sizeBytes) return null;
    if (sha256(bytes) !== expected.sha256) return null;
    try {
      const doc = JSON.parse(new TextDecoder().decode(bytes));
      if (doc?.meta?.artifact !== "nexora-standard-device-database") return null;
      if (doc?.meta?.version !== expected.schemaVersion) return null;
      if (!Array.isArray(doc?.devices)) return null;
      if (doc.devices.length !== doc.meta.total_devices) return null;
      return { sizeBytes: bytes.length, sha256: expected.sha256, deviceCount: doc.devices.length };
    } catch {
      return null;
    }
  }
  async readFile(area: CatalogStoreArea, releaseId: string, fileName: string): Promise<Uint8Array> {
    const dir = (area === "staging" ? this.staging : this.snapshots).get(releaseId);
    const bytes = dir?.get(fileName);
    if (bytes === undefined) throw new Error("missing file");
    return bytes;
  }
  async promote(releaseId: string): Promise<void> {
    if (this.failAt === "promote") throw new Error("injected promote failure");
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
    if (this.failAt === "commitPointer") throw new Error("injected pointer failure");
    // Mirrors the Rust store: the optimistic-concurrency check runs
    // first and writes nothing on mismatch; then the Finding B
    // semantics — the current pointer becomes the backup only when
    // the pipeline certified it verified-good.
    const actual = this.pointerCurrent ? sha256(this.pointerCurrent) : null;
    if (actual !== expectedCurrentSha256) {
      throw new Error("pointer changed since assessment");
    }
    if (preserveCurrent) this.pointerPrevious = this.pointerCurrent;
    this.pointerCurrent = pointerBytes;
  }
  async readPointer(which: "current" | "previous"): Promise<Uint8Array | null> {
    return which === "current" ? this.pointerCurrent : this.pointerPrevious;
  }
  async restoreBundled(): Promise<void> {
    // Mirrors the Rust operation: the marker becomes the current
    // pointer atomically; the backup pointer is removed.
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

test("expectedCandidateSequence encodes the release rules", () => {
  assert.equal(expectedCandidateSequence("ordinary", 3), 4);
  assert.equal(expectedCandidateSequence("removal-bearing", 3), 100);
  assert.equal(expectedCandidateSequence("removal-bearing", 100), 200);
  assert.equal(expectedCandidateSequence("removal-bearing", 250), 300);
});

test("a perfectly formed ordinary next release activates for the next launch", async () => {
  const { offer, network } = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.deepEqual(r, { status: "activated", releaseId: "2026.12.15.1", releaseSequence: 4 });
  assert.deepEqual(await store.listSnapshots(), ["2026.12.15.1"]);
  assert.equal(store.staging.size, 0);
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "remote");
  assert.equal(resolved.result.ok, true);
  assert.deepEqual(resolved.baseline, { releaseId: "2026.12.15.1", releaseSequence: 4, source: "remote" });
});

test("a second activation chains the pointer and garbage-collects older snapshots", async () => {
  const first = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  const network = new Map(first.network);
  const store = new MemoryStore(network);
  await stageCatalogUpdate(first.offer, BUNDLED_BASELINE, { store, slots: testSlots });
  // An unrelated old snapshot that GC must remove after the next commit.
  store.snapshots.set("2026.12.01.1", new Map());
  const second = buildCandidate({ releaseId: "2026.12.16.1", releaseSequence: 5, releaseType: "ordinary" });
  for (const [k, v] of second.network) network.set(k, v);
  const r = await stageCatalogUpdate(
    second.offer,
    { releaseId: "2026.12.15.1", releaseSequence: 4, source: "remote" },
    { store, slots: testSlots },
  );
  assert.equal(r.status, "activated", JSON.stringify(r));
  assert.deepEqual(await store.listSnapshots(), ["2026.12.15.1", "2026.12.16.1"]);
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.baseline?.releaseId, "2026.12.16.1");
});

test("gap, equal and lower sequences are rejected with the pointer untouched", async () => {
  for (const seq of [3, 5, 2]) {
    const { offer, network } = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: seq, releaseType: "ordinary" });
    const store = new MemoryStore(network);
    const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
    assert.equal(r.status, "rejected", `seq ${seq}`);
    if (r.status === "rejected") assert.match(r.reason, /release sequence/);
    assert.equal(store.pointerCurrent, null);
    assert.deepEqual(await store.listSnapshots(), []);
  }
});

test("removal-bearing releases require confirmation, carrying the authenticated removal lists", async () => {
  const bc = { removedDevices: ["galaxy-a52"], removedBrowserVersions: [], removedTemplates: [] };
  const proper = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 100, releaseType: "removal-bearing", breakingChanges: bc });
  const store = new MemoryStore(proper.network);
  const r = await stageCatalogUpdate(proper.offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "confirmation-required", JSON.stringify(r));
  if (r.status === "confirmation-required") {
    assert.equal(r.releaseId, "2026.12.15.1");
    assert.equal(r.releaseSequence, 100);
    assert.deepEqual(r.breakingChanges, bc);
  }
  assert.equal(store.pointerCurrent, null);
  assert.equal(store.staging.size, 0);
  // Wrong sequence form for a removal-bearing release: sequence rule bites first.
  const wrongSeq = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "removal-bearing", breakingChanges: bc });
  const store2 = new MemoryStore(wrongSeq.network);
  const r2 = await stageCatalogUpdate(wrongSeq.offer, BUNDLED_BASELINE, { store: store2, slots: testSlots });
  assert.equal(r2.status, "rejected");
  if (r2.status === "rejected") assert.match(r2.reason, /release sequence/);
});

test("tampered data, wrong signer and tag mismatch are all rejected", async () => {
  const tampered = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary", tamperDevices: true });
  const s1 = new MemoryStore(tampered.network);
  const r1 = await stageCatalogUpdate(tampered.offer, BUNDLED_BASELINE, { store: s1, slots: testSlots });
  assert.equal(r1.status, "rejected", JSON.stringify(r1));
  assert.equal(s1.pointerCurrent, null);

  const wrongKey = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    signWith: generateKeyPairSync("ed25519"),
  });
  const s2 = new MemoryStore(wrongKey.network);
  const r2 = await stageCatalogUpdate(wrongKey.offer, BUNDLED_BASELINE, { store: s2, slots: testSlots });
  assert.equal(r2.status, "rejected");
  if (r2.status === "rejected") assert.match(r2.reason, /signature verification failed/);

  const mismatch = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  const badOffer: Offer = { ...mismatch.offer, catalogReleaseId: "2026.12.15.2", releaseTag: "catalog-2026.12.15.2" };
  const s3 = new MemoryStore(mismatch.network);
  const r3 = await stageCatalogUpdate(badOffer, BUNDLED_BASELINE, { store: s3, slots: testSlots });
  assert.equal(r3.status, "rejected");
  if (r3.status === "rejected") assert.match(r3.reason, /does not match the discovery tag/);
});

test("an unacceptable manifest URL is rejected before any download happens", async () => {
  const { offer, network } = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  const evil: Offer = { ...offer, manifestUrl: "https://evil.example.com/catalog-manifest.json" };
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(evil, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "rejected");
  assert.equal(store.downloads, 0);
});

test("an oversized manifest download is rejected", async () => {
  const { offer, network } = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  network.set(offer.manifestUrl, new Uint8Array(64 * 1024 + 1));
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "rejected");
  if (r.status === "rejected") assert.match(r.reason, /manifest download failed/);
});

test("fault injection: promote and pointer failures never displace the active catalog", async () => {
  for (const failAt of ["promote", "commitPointer"] as const) {
    const { offer, network } = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
    const store = new MemoryStore(network);
    store.failAt = failAt;
    const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
    assert.equal(r.status, "rejected", failAt);
    assert.equal(store.pointerCurrent, null, failAt);
    const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
    assert.equal(resolved.source, "bundled", failAt);
  }
});

test("resolver recovery: corrupt current pointer falls back to the last-known-good, then bundled", async () => {
  const first = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  const network = new Map(first.network);
  const store = new MemoryStore(network);
  await stageCatalogUpdate(first.offer, BUNDLED_BASELINE, { store, slots: testSlots });
  const second = buildCandidate({ releaseId: "2026.12.16.1", releaseSequence: 5, releaseType: "ordinary" });
  for (const [k, v] of second.network) network.set(k, v);
  await stageCatalogUpdate(
    second.offer,
    { releaseId: "2026.12.15.1", releaseSequence: 4, source: "remote" },
    { store, slots: testSlots },
  );
  // Corrupt the current pointer: the backup (first activation) resolves.
  store.pointerCurrent = enc('{"activeReleaseId":"2026.12.16.1","releaseSequ');
  const recovered = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(recovered.source, "remote");
  assert.equal(recovered.baseline?.releaseId, "2026.12.15.1");
  // Corrupt the backup too: bundled is the final fallback.
  store.pointerPrevious = enc("garbage");
  const bundled = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(bundled.source, "bundled");
  assert.equal(bundled.baseline?.releaseSequence, 3);
});

test("a snapshot corrupted after activation fails re-verification and falls back", async () => {
  const { offer, network, files } = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  const store = new MemoryStore(network);
  await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  const corrupted = new Uint8Array(files["devices.json"]);
  corrupted[50] = corrupted[50] ^ 0xff;
  store.snapshots.get("2026.12.15.1")!.set("devices.json", corrupted);
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
});

test("an orphan snapshot without a pointer is never activated by existing", async () => {
  const { network, files } = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  const store = new MemoryStore(network);
  store.snapshots.set("2026.12.15.1", new Map(Object.entries(files)));
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
});

/* ---- Finding B (5.4.8.3 correction round): pointer preservation ---- */

const parsePtr = (bytes: Uint8Array | null): any =>
  bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null;

async function activateTwo(store: MemoryStore, network: Map<string, Uint8Array>) {
  const a = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  for (const [k, v] of a.network) network.set(k, v);
  await stageCatalogUpdate(a.offer, BUNDLED_BASELINE, { store, slots: testSlots });
  const b = buildCandidate({ releaseId: "2026.12.16.1", releaseSequence: 5, releaseType: "ordinary" });
  for (const [k, v] of b.network) network.set(k, v);
  const rb = await stageCatalogUpdate(
    b.offer,
    { releaseId: "2026.12.15.1", releaseSequence: 4, source: "remote" },
    { store, slots: testSlots },
  );
  assert.equal(rb.status, "activated", JSON.stringify(rb));
}

test("Finding B row 1: a valid current pointer is preserved as the backup", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  assert.equal(parsePtr(store.pointerCurrent)?.activeReleaseId, "2026.12.16.1");
  assert.equal(parsePtr(store.pointerPrevious)?.activeReleaseId, "2026.12.15.1");
});

test("Finding B row 2: a corrupt current pointer never overwrites the good backup during an update", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  const goodBackup = store.pointerPrevious;
  assert.ok(goodBackup);
  // Corrupt the current pointer; the resolver recovers via the backup.
  store.pointerCurrent = new TextEncoder().encode("}{ corrupt");
  const recovered = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(recovered.baseline?.releaseId, "2026.12.15.1");
  // A subsequent update (next sequence over the recovered baseline)
  // must leave the good backup byte-identical and name it as previous.
  const c = buildCandidate({ releaseId: "2026.12.17.1", releaseSequence: 5, releaseType: "ordinary" });
  for (const [k, v] of c.network) network.set(k, v);
  const rc = await stageCatalogUpdate(
    c.offer,
    { releaseId: "2026.12.15.1", releaseSequence: 4, source: "remote" },
    { store, slots: testSlots },
  );
  assert.equal(rc.status, "activated", JSON.stringify(rc));
  assert.deepEqual(store.pointerPrevious, goodBackup);
  assert.equal(parsePtr(store.pointerCurrent)?.activeReleaseId, "2026.12.17.1");
  assert.equal(parsePtr(store.pointerCurrent)?.previousReleaseId, "2026.12.15.1");
});

test("Finding B row 3: both pointers corrupt falls back to the bundled catalog", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  store.pointerCurrent = new TextEncoder().encode("}{ corrupt");
  store.pointerPrevious = new TextEncoder().encode("}{ also corrupt");
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
});

test("Finding B row 4: a backup naming a missing snapshot is rejected", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  store.snapshots.delete("2026.12.15.1"); // the backup's snapshot is gone
  store.pointerCurrent = new TextEncoder().encode("}{ corrupt");
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
});

test("Finding B row 5: a backup naming a corrupted snapshot is rejected", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  const dir = store.snapshots.get("2026.12.15.1")!;
  const devices = dir.get("devices.json")!;
  const mutated = new Uint8Array(devices);
  mutated[10] ^= 0xff;
  dir.set("devices.json", mutated);
  store.pointerCurrent = new TextEncoder().encode("}{ corrupt");
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
});

test("Finding B concurrency: a pointer changed after assessment refuses the commit, writing nothing", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  const currentBefore = store.pointerCurrent;
  const previousBefore = store.pointerPrevious;
  // A racing writer replaces the current pointer between the
  // pipeline's assessment and its commit: the wrapper swaps the
  // stored current pointer at the moment commit is attempted, and
  // the store's expected-hash check must refuse.
  class RacingStore extends MemoryStore {
    override async commitPointer(
      bytes: Uint8Array,
      preserve: boolean,
      expected: string | null,
    ): Promise<void> {
      this.pointerCurrent = enc('{"activeReleaseId":"2026.12.20.1","releaseSequence":9,"previousReleaseId":null}');
      return super.commitPointer(bytes, preserve, expected);
    }
  }
  const racing = new RacingStore(network);
  racing.snapshots = store.snapshots;
  racing.pointerCurrent = currentBefore;
  racing.pointerPrevious = previousBefore;
  const c = buildCandidate({ releaseId: "2026.12.17.1", releaseSequence: 6, releaseType: "ordinary" });
  for (const [k, v] of c.network) network.set(k, v);
  const rc = await stageCatalogUpdate(
    c.offer,
    { releaseId: "2026.12.16.1", releaseSequence: 5, source: "remote" },
    { store: racing, slots: testSlots },
  );
  assert.equal(rc.status, "rejected", JSON.stringify(rc));
  if (rc.status === "rejected") assert.match(rc.reason, /pointer commit failed/);
  // The racing pointer stands; the backup was NOT overwritten by a
  // stale judgment, and the candidate was never activated.
  assert.equal(parsePtr(racing.pointerCurrent)?.activeReleaseId, "2026.12.20.1");
  assert.deepEqual(racing.pointerPrevious, previousBefore);
});

/* ---- Phase 5.4.8.4: confirmation flow, rollback, restore ---- */

test("a confirmed removal-bearing release activates; a changed removal set is refused", async () => {
  const bc = { removedDevices: ["galaxy-a52"], removedBrowserVersions: [], removedTemplates: ["messenger-android-candidate-1"] };
  // Confirmed exactly as authenticated (order-insensitive as sets).
  const ok = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 100, releaseType: "removal-bearing", breakingChanges: bc });
  const s1 = new MemoryStore(ok.network);
  const r1 = await stageCatalogUpdate(ok.offer, BUNDLED_BASELINE, {
    store: s1,
    slots: testSlots,
    confirmedBreakingChanges: { removedDevices: ["galaxy-a52"], removedBrowserVersions: [], removedTemplates: ["messenger-android-candidate-1"] },
  });
  assert.equal(r1.status, "activated", JSON.stringify(r1));
  // One substituted entry versus what was confirmed → refusal.
  const changed = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 100, releaseType: "removal-bearing", breakingChanges: bc });
  const s2 = new MemoryStore(changed.network);
  const r2 = await stageCatalogUpdate(changed.offer, BUNDLED_BASELINE, {
    store: s2,
    slots: testSlots,
    confirmedBreakingChanges: { removedDevices: ["galaxy-a52", "pixel-8"], removedBrowserVersions: [], removedTemplates: ["messenger-android-candidate-1"] },
  });
  assert.equal(r2.status, "rejected", JSON.stringify(r2));
  if (r2.status === "rejected") assert.match(r2.reason, /changed since confirmation/);
  assert.equal(s2.pointerCurrent, null);
});

test("rollback swaps to the previous verified catalog, and a second rollback swaps back", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  const rb = await rollBackCatalog({ store, slots: testSlots });
  assert.equal(rb.status, "rolled-back", JSON.stringify(rb));
  if (rb.status === "rolled-back") assert.equal(rb.releaseId, "2026.12.15.1");
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.baseline?.releaseId, "2026.12.15.1");
  const rb2 = await rollBackCatalog({ store, slots: testSlots });
  assert.equal(rb2.status, "rolled-back", JSON.stringify(rb2));
  if (rb2.status === "rolled-back") assert.equal(rb2.releaseId, "2026.12.16.1");
});

test("rollback is unavailable without a verified previous catalog", async () => {
  const store = new MemoryStore(new Map());
  const rb = await rollBackCatalog({ store, slots: testSlots });
  assert.equal(rb.status, "unavailable");
});

test("restore bundled writes the authoritative marker, sweeps snapshots, and later updates still chain", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  const rr = await restoreBundledCatalog({ store });
  assert.equal(rr.status, "restored", JSON.stringify(rr));
  assert.deepEqual(await store.listSnapshots(), []);
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
  // A later ordinary update activates from the bundled baseline,
  // replacing the marker through the normal assessed commit.
  const c = buildCandidate({ releaseId: "2026.12.17.1", releaseSequence: 4, releaseType: "ordinary" });
  for (const [k, v] of c.network) network.set(k, v);
  const rc = await stageCatalogUpdate(c.offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(rc.status, "activated", JSON.stringify(rc));
  const after = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(after.baseline?.releaseId, "2026.12.17.1");
});

test("an authoritative bundled marker makes the resolver ignore a leftover remote backup", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateTwo(store, network);
  // Simulate interrupted restore cleanup: marker written, backup
  // pointer and snapshots still on disk.
  store.pointerCurrent = enc('{"source":"bundled"}');
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
});

/* ---- unified-catalog discovery update: unified staging ---- */

test("a unified release activates, stores the dataset with its sequence, and resolves with it", async () => {
  const { offer, network, files } = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    unified: true,
  });
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.deepEqual(r, { status: "activated", releaseId: "2026.12.15.1", releaseSequence: 4 });
  // Storage round-trip: the exact dataset bytes are in the snapshot.
  const stored = await store.readFile("snapshots", "2026.12.15.1", "unified-catalog.json");
  assert.deepEqual(stored, files["unified-catalog.json"]);
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "remote");
  assert.equal(resolved.result.ok, true);
  if (resolved.result.ok) {
    assert.equal(resolved.result.snapshot.unifiedCatalog.dataset.catalog_version, "2026.12.15.1");
    assert.equal(resolved.result.snapshot.artifacts.uaCatalog?.verifiedTemplates, 15);
    assert.equal(resolved.result.snapshot.artifacts.uaCatalog?.candidateTemplates, 7);
    assert.equal(resolved.result.snapshot.artifacts.uaCatalog?.deferredTemplates, 2);
  }
});

test("a unified release with a carried-forward data revision activates and resolves (the seq-6 shape)", async () => {
  // Unified catalog schema v1 version semantics (second corrective
  // ruling): the dataset's catalog_version is its release identity
  // (2026.12.15.1 here); the manifest's dataVersion is the DATA
  // REVISION, retained from the earlier release that first issued
  // the unchanged dataset. The two legitimately differ, and both
  // staging verification and stored-snapshot revalidation (the
  // resolve below) must accept the pair.
  const { offer, network } = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    unified: true,
    unifiedDataVersion: "2026.12.02.1",
  });
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "remote");
  assert.equal(resolved.result.ok, true, resolved.result.ok ? "" : resolved.result.error);
  if (resolved.result.ok) {
    assert.equal(resolved.result.snapshot.artifacts.uaCatalog?.dataVersion, "2026.12.02.1");
    assert.equal(resolved.result.snapshot.unifiedCatalog.dataset.catalog_version, "2026.12.15.1");
  }
});

test("a unified release whose manifest dataVersion is malformed is rejected", async () => {
  // The dataVersion equality is gone for schema v1, but its FORMAT
  // validation is retained: the manifest schema demands a
  // YYYY.MM.DD.N version value, and a malformed one fails the step
  // closed with the pointer untouched.
  const { offer, network } = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    unified: true,
    unifiedDataVersion: "not-a-version",
  });
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "rejected", JSON.stringify(r));
  if (r.status === "rejected") assert.match(r.reason, /dataVersion/);
  assert.equal(store.pointerCurrent, null);
  assert.deepEqual(await store.listSnapshots(), []);
});

test("manifest-first: the signed manifest alone decides the artifact set (v2.3.0 Stage 1)", async () => {
  // The step offer carries no shape at all; a manifest listing
  // uaCatalog activates WITH the dataset, because the manifest —
  // not any discovery-side asset list — is the authority.
  const { offer, network } = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    unified: true,
  });
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.result.ok, true);
  if (resolved.result.ok) assert.notEqual(resolved.result.snapshot.artifacts.uaCatalog, undefined);
});

test("a Tier-2 grouped release activates whole and resolves with its device count", async () => {
  const { offer, network } = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    grouped: true,
  });
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "activated", JSON.stringify(r));
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.result.ok, true);
  if (resolved.result.ok) {
    assert.equal(resolved.result.snapshot.artifacts.groupedIndex?.deviceCount, 3);
  }
});

test("a tampered or missing grouped index is rejected; a corrupted stored one falls back", async () => {
  const tampered = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    grouped: true,
    tamperGrouped: true,
  });
  const s1 = new MemoryStore(tampered.network);
  const r1 = await stageCatalogUpdate(tampered.offer, BUNDLED_BASELINE, { store: s1, slots: testSlots });
  assert.equal(r1.status, "rejected", JSON.stringify(r1));
  assert.equal(s1.pointerCurrent, null);

  const missing = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    grouped: true,
    omitGroupedFile: true,
  });
  const s2 = new MemoryStore(missing.network);
  const r2 = await stageCatalogUpdate(missing.offer, BUNDLED_BASELINE, { store: s2, slots: testSlots });
  assert.equal(r2.status, "rejected", JSON.stringify(r2));
  assert.equal(s2.pointerCurrent, null);

  // Stored grouped bytes corrupted after activation: the launch
  // resolver's native revalidation refuses the snapshot.
  const good = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    grouped: true,
  });
  const s3 = new MemoryStore(good.network);
  const r3 = await stageCatalogUpdate(good.offer, BUNDLED_BASELINE, { store: s3, slots: testSlots });
  assert.equal(r3.status, "activated", JSON.stringify(r3));
  const dir = s3.snapshots.get("2026.12.15.1")!;
  dir.set("devices.standard.json", enc(new TextDecoder().decode(dir.get("devices.standard.json")!).replace("Fixture 1", "Fixture Y")));
  const resolved = await resolveCatalog({ store: s3, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "bundled");
});

test("a unified release whose dataset cannot be downloaded is rejected", async () => {
  const { offer, network } = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    unified: true,
    omitUnifiedFile: true,
  });
  const store = new MemoryStore(network);
  const r = await stageCatalogUpdate(offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r.status, "rejected", JSON.stringify(r));
  if (r.status === "rejected") assert.match(r.reason, /catalog data download failed/);
  assert.equal(store.pointerCurrent, null);
});

test("a tampered unified dataset and a false internal checksum are both rejected", async () => {
  const tampered = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    unified: true,
    tamperUnified: true,
  });
  const s1 = new MemoryStore(tampered.network);
  const r1 = await stageCatalogUpdate(tampered.offer, BUNDLED_BASELINE, { store: s1, slots: testSlots });
  assert.equal(r1.status, "rejected", JSON.stringify(r1));
  if (r1.status === "rejected") assert.match(r1.reason, /snapshot validation failed/);
  assert.equal(s1.pointerCurrent, null);

  const badChecksum = buildCandidate({
    releaseId: "2026.12.15.1",
    releaseSequence: 4,
    releaseType: "ordinary",
    unified: true,
    badDatasetChecksum: true,
  });
  const s2 = new MemoryStore(badChecksum.network);
  const r2 = await stageCatalogUpdate(badChecksum.offer, BUNDLED_BASELINE, { store: s2, slots: testSlots });
  assert.equal(r2.status, "rejected", JSON.stringify(r2));
  if (r2.status === "rejected") assert.match(r2.reason, /snapshot validation failed/);
  assert.equal(s2.pointerCurrent, null);
});

async function activateLegacyThenUnified(store: MemoryStore, network: Map<string, Uint8Array>) {
  const legacy = buildCandidate({ releaseId: "2026.12.15.1", releaseSequence: 4, releaseType: "ordinary" });
  for (const [k, v] of legacy.network) network.set(k, v);
  const r1 = await stageCatalogUpdate(legacy.offer, BUNDLED_BASELINE, { store, slots: testSlots });
  assert.equal(r1.status, "activated", JSON.stringify(r1));
  const unified = buildCandidate({
    releaseId: "2026.12.16.1",
    releaseSequence: 5,
    releaseType: "ordinary",
    unified: true,
  });
  for (const [k, v] of unified.network) network.set(k, v);
  const r2 = await stageCatalogUpdate(
    unified.offer,
    { releaseId: "2026.12.15.1", releaseSequence: 4, source: "remote" },
    { store, slots: testSlots },
  );
  assert.equal(r2.status, "activated", JSON.stringify(r2));
}

test("rollback restores the previous sequence whole: unified presence follows the sequence", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateLegacyThenUnified(store, network);
  // Active = unified seq 5: the dataset is surfaced.
  const atFive = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(atFive.baseline?.releaseId, "2026.12.16.1");
  assert.equal(atFive.result.ok, true);
  if (atFive.result.ok) assert.notEqual(atFive.result.snapshot.unifiedCatalog, undefined);
  // Roll back to legacy seq 4: its state is restored exactly — no
  // unified dataset is retained from seq 5, while seq 5's stored set
  // remains on disk, inactive.
  const rb = await rollBackCatalog({ store, slots: testSlots });
  assert.equal(rb.status, "rolled-back", JSON.stringify(rb));
  const atFour = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(atFour.baseline?.releaseId, "2026.12.15.1");
  assert.equal(atFour.result.ok, true);
  if (atFour.result.ok) {
    assert.equal(atFour.result.snapshot.unifiedCatalog, undefined);
    assert.equal(atFour.result.snapshot.artifacts.uaCatalog, undefined);
  }
  assert.deepEqual(await store.listSnapshots(), ["2026.12.15.1", "2026.12.16.1"]);
  // A second rollback returns to seq 5 whole, dataset included.
  const rb2 = await rollBackCatalog({ store, slots: testSlots });
  assert.equal(rb2.status, "rolled-back", JSON.stringify(rb2));
  const backAtFive = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(backAtFive.baseline?.releaseId, "2026.12.16.1");
  assert.equal(backAtFive.result.ok, true);
  if (backAtFive.result.ok) assert.notEqual(backAtFive.result.snapshot.unifiedCatalog, undefined);
});

test("a corrupted unified file in the active snapshot falls back to the previous sequence whole", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateLegacyThenUnified(store, network);
  const dir = store.snapshots.get("2026.12.16.1")!;
  const dataset = dir.get("unified-catalog.json")!;
  const mutated = new Uint8Array(dataset);
  mutated[100] ^= 0xff;
  dir.set("unified-catalog.json", mutated);
  // No cross-sequence mixing: seq 5 is not served with seq 4's (or
  // its own) legacy files minus the dataset — the resolver walks to
  // the previous sequence and serves IT whole.
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.source, "remote");
  assert.equal(resolved.baseline?.releaseId, "2026.12.15.1");
  assert.equal(resolved.result.ok, true);
  if (resolved.result.ok) assert.equal(resolved.result.snapshot.unifiedCatalog, undefined);
});

test("a unified snapshot missing its dataset file fails re-verification and falls back", async () => {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  await activateLegacyThenUnified(store, network);
  store.snapshots.get("2026.12.16.1")!.delete("unified-catalog.json");
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.baseline?.releaseId, "2026.12.15.1");
});
