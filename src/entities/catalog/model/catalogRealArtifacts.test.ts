import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  loadCatalogSnapshot,
  parseManifestTable,
  validateCatalogSnapshot,
  type CatalogFiles,
  type GroupedIndexAttestation,
} from "./catalogLoader.ts";
import { catalogRead } from "./catalogRead.ts";
import { verifySignedCatalogManifest } from "./catalogVerify.ts";
import { catalogReleaseAssetUrl } from "./catalogPointer.ts";
import {
  resolveCatalog,
  rollBackCatalog,
  stageCatalogUpdate,
  type CatalogBaseline,
  type CatalogStepOffer,
} from "./catalogStaging.ts";
import { runCatalogCatchUp } from "./catalogCatchUp.ts";
import type { CatalogStore, CatalogStoreArea } from "./catalogRemoteStore.ts";

/** Real-artifact regression suite (v2.3.0 Stage 1, second
 *  corrective ruling — the expanded regression closure).
 *
 *  Two consecutive Stage 1 defects passed every synthetic fixture
 *  and failed only against the REAL published catalog releases:
 *  the fixtures were built from the validators' own assumptions,
 *  so the divergent real shapes were unrepresentable in them.
 *  This suite therefore runs the PRODUCTION pipeline — manifest
 *  signature verification, whole-snapshot validation, staging,
 *  activation, stored-snapshot revalidation, rollback, forward
 *  update — against the ACTUAL published sequence 4, 5 and 6
 *  releases of parkerlovealex/NEXORA, byte for byte as clients
 *  download them. Nothing here rewrites a published value to
 *  satisfy a validator, and no role is skipped.
 *
 *  The grouped index's attestation is NOT produced by this file:
 *  it is written by the native Rust validator
 *  (grouped_validation_real_artifact_attestation_out in
 *  catalog_store.rs) over the same pinned bytes, in the same CI
 *  run (workflow catalog-real-artifacts). This suite binds that
 *  attestation to the signed manifest entry and to the stored
 *  bytes before the pipeline may consume it — the same three-way
 *  agreement the production store enforces.
 *
 *  Gating: the suite runs only when NEXORA_REAL_CATALOG_DIR names
 *  the directory the workflow populated:
 *    <dir>/<releaseId>/catalog-manifest.json, catalog-manifest.sig
 *    and every artifact the release's manifest lists, plus
 *    <dir>/attestation-seq6.json from the native validator.
 *  Without the variable every test registers as skipped, so the
 *  ordinary unit run is unaffected. */

const REAL_DIR = process.env.NEXORA_REAL_CATALOG_DIR;
const skipReason: string | false =
  REAL_DIR === undefined ? "NEXORA_REAL_CATALOG_DIR is not set" : false;

function realTest(name: string, fn: () => Promise<void>): void {
  test(`real-artifact: ${name}`, { skip: skipReason }, fn);
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

const SEQ4 = "2026.12.02.1";
const SEQ5 = "2026.12.05.1";
const SEQ6 = "2026.12.05.2";
const RELEASES = [
  { id: SEQ4, sequence: 4 },
  { id: SEQ5, sequence: 5 },
  { id: SEQ6, sequence: 6 },
] as const;

/** The published manifests, pinned by SHA-256: the trust root of
 *  this suite. The workflow re-pins the same values before running
 *  (and the grouped index below); every other expectation in the
 *  suite is taken from these signature-verified manifests. */
const MANIFEST_SHA256: Record<string, string> = {
  [SEQ4]: "43fad701fe914234bebcb8912b1a6b5750a60018c3bc423d2857912c28404ee0",
  [SEQ5]: "993cc457c6791e3f1034bd388799f203086d54aac8182a2a76d89aea46722f9d",
  [SEQ6]: "0909f5254a04826e04c8c97fea9932203ac8483ba2ffc0bab5db12521ce90ad8",
};
const GROUPED_SIZE = 68_926_996;
const GROUPED_SHA256 = "96ad0529366e41681980131d673bbc77acabaa05ef0c47ea12a547bcc6774519";
const GROUPED_DEVICE_COUNT = 92_864;

function realPath(...parts: string[]): string {
  if (REAL_DIR === undefined) throw new Error("unreachable: the suite is skipped");
  return join(REAL_DIR, ...parts);
}

function readReal(...parts: string[]): Uint8Array {
  return new Uint8Array(readFileSync(realPath(...parts)));
}

interface RealRelease {
  id: string;
  sequence: number;
  manifestBytes: Uint8Array;
  sigBytes: Uint8Array;
  /** Every file of the release, by file name: the manifest, the
   *  signature envelope and exactly the artifacts the manifest
   *  lists. */
  files: Map<string, Uint8Array>;
}

function loadRelease(id: string, sequence: number): RealRelease {
  const manifestBytes = readReal(id, "catalog-manifest.json");
  assert.equal(
    sha256(manifestBytes),
    MANIFEST_SHA256[id],
    `${id}: the downloaded manifest must match its published pin`,
  );
  const sigBytes = readReal(id, "catalog-manifest.sig");
  const table = parseManifestTable(JSON.parse(new TextDecoder().decode(manifestBytes)));
  assert.ok(table !== null, `${id}: the real manifest's table must parse`);
  const files = new Map<string, Uint8Array>();
  files.set("catalog-manifest.json", manifestBytes);
  files.set("catalog-manifest.sig", sigBytes);
  for (const entry of Object.values(table.artifacts)) {
    const bytes = readReal(id, entry.file);
    assert.equal(bytes.length, entry.sizeBytes, `${id}/${entry.file}: size vs signed manifest`);
    assert.equal(sha256(bytes), entry.sha256, `${id}/${entry.file}: SHA-256 vs signed manifest`);
    files.set(entry.file, bytes);
  }
  return { id, sequence, manifestBytes, sigBytes, files };
}

function loadAttestation(): GroupedIndexAttestation {
  const att = JSON.parse(
    new TextDecoder().decode(readReal("attestation-seq6.json")),
  ) as GroupedIndexAttestation;
  // The attestation must be the native validator's word on the
  // pinned published bytes — bound here to the pins themselves.
  assert.equal(att.sizeBytes, GROUPED_SIZE, "attestation size vs the published pin");
  assert.equal(att.sha256, GROUPED_SHA256, "attestation SHA-256 vs the published pin");
  assert.equal(att.deviceCount, GROUPED_DEVICE_COUNT, "attestation device count");
  return att;
}

function snapshotFiles(rel: RealRelease, attestation: GroupedIndexAttestation | null): CatalogFiles {
  const table = parseManifestTable(JSON.parse(new TextDecoder().decode(rel.manifestBytes)))!;
  const files: CatalogFiles = {
    manifest: rel.manifestBytes,
    desktop: rel.files.get(table.artifacts.desktop.file)!,
    devices: rel.files.get(table.artifacts.devices.file)!,
    uaTemplates: rel.files.get(table.artifacts.uaTemplates.file)!,
  };
  if (table.artifacts.uaCatalog !== undefined) {
    files.uaCatalog = rel.files.get(table.artifacts.uaCatalog.file)!;
  }
  if (table.artifacts.groupedIndex !== undefined) {
    assert.ok(attestation !== null, `${rel.id}: a grouped release needs the native attestation`);
    // Bind the attestation to THIS release's signed manifest entry
    // before the validation core may see it.
    assert.equal(attestation.sizeBytes, table.artifacts.groupedIndex.sizeBytes);
    assert.equal(attestation.sha256, table.artifacts.groupedIndex.sha256);
    files.groupedIndex = attestation;
  }
  return files;
}

/** A CatalogStore over the real release files. Downloads resolve
 *  from the release-asset URL map (the workflow downloaded the
 *  bytes; the URLs are the production derivation), and the grouped
 *  validation mirrors the native command's contract — measured
 *  size + SHA-256 of the stored bytes and the manifest expectation
 *  must both agree with the native attestation — while the
 *  structural validation itself was performed by the Rust
 *  validator that produced the attestation. Pointer semantics
 *  mirror the Rust store exactly as the staging suite's in-memory
 *  store does. */
class RealStore implements CatalogStore {
  staging = new Map<string, Map<string, Uint8Array>>();
  snapshots = new Map<string, Map<string, Uint8Array>>();
  pointerCurrent: Uint8Array | null = null;
  pointerPrevious: Uint8Array | null = null;
  private network: Map<string, Uint8Array>;
  private attestation: GroupedIndexAttestation;
  constructor(network: Map<string, Uint8Array>, attestation: GroupedIndexAttestation) {
    this.network = network;
    this.attestation = attestation;
  }
  /** Test-only network surgery for the negative cases: replace
   *  the bytes a URL serves, or remove the URL entirely. */
  setNetworkBytes(url: string, bytes: Uint8Array | null): void {
    if (bytes === null) this.network.delete(url);
    else this.network.set(url, bytes);
  }
  async download(releaseId: string, fileName: string, url: string, maxBytes: number): Promise<number> {
    const bytes = this.network.get(url);
    if (bytes === undefined) throw new Error("network 404");
    if (bytes.length > maxBytes) throw new Error("over cap");
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set(fileName, bytes);
    return bytes.length;
  }
  async downloadGroupedIndex(releaseId: string, url: string, _totalStagingBytes: number): Promise<number> {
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
  ): Promise<GroupedIndexAttestation | null> {
    const dir = (area === "staging" ? this.staging : this.snapshots).get(releaseId);
    const bytes = dir?.get("devices.standard.json");
    if (bytes === undefined) return null;
    if (bytes.length !== expected.sizeBytes) return null;
    if (sha256(bytes) !== expected.sha256) return null;
    if (this.attestation.sizeBytes !== expected.sizeBytes) return null;
    if (this.attestation.sha256 !== expected.sha256) return null;
    return this.attestation;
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
    this.pointerCurrent = new TextEncoder().encode('{"source":"bundled"}');
    this.pointerPrevious = null;
  }
  async discard(area: CatalogStoreArea, releaseId: string): Promise<void> {
    (area === "staging" ? this.staging : this.snapshots).delete(releaseId);
  }
  async listSnapshots(): Promise<string[]> {
    return [...this.snapshots.keys()].sort();
  }
}

function networkFor(releases: RealRelease[]): Map<string, Uint8Array> {
  const network = new Map<string, Uint8Array>();
  for (const rel of releases) {
    const tag = `catalog-${rel.id}`;
    for (const [name, bytes] of rel.files) {
      network.set(catalogReleaseAssetUrl(tag, name), bytes);
    }
  }
  return network;
}

function offerFor(rel: RealRelease): CatalogStepOffer {
  const tag = `catalog-${rel.id}`;
  return {
    releaseTag: tag,
    catalogReleaseId: rel.id,
    manifestUrl: catalogReleaseAssetUrl(tag, "catalog-manifest.json"),
    signatureUrl: catalogReleaseAssetUrl(tag, "catalog-manifest.sig"),
    declaredSequence: rel.sequence,
    // Only the latest step carries the pointer's manifest
    // pre-check in production (the pointer's history entries name
    // releases, not manifest hashes); its values here are the
    // published pointer's own record for sequence 6.
    manifestPrecheck:
      rel.id === SEQ6 ? { sizeBytes: 1583, sha256: MANIFEST_SHA256[SEQ6] } : null,
  };
}

const noBundled = async () => {
  throw new Error("the bundled fallback must not be consulted in this suite");
};

/* ---- The published snapshots, whole -------------------------------- */

for (const { id, sequence } of RELEASES) {
  realTest(`published sequence ${sequence} snapshot passes signature verification and complete snapshot validation`, async () => {
    const rel = loadRelease(id, sequence);
    const verified = await verifySignedCatalogManifest(rel.manifestBytes, rel.sigBytes);
    assert.equal(verified.ok, true, verified.ok ? "" : verified.error);
    if (verified.ok) {
      assert.equal(verified.manifest.catalogReleaseId, id);
      assert.equal(verified.manifest.releaseSequence, sequence);
    }
    const attestation = id === SEQ6 ? loadAttestation() : null;
    const res = await validateCatalogSnapshot(snapshotFiles(rel, attestation));
    assert.equal(res.ok, true, res.ok ? "" : res.error);
    if (res.ok) {
      assert.equal(res.snapshot.releaseId, id);
      assert.equal(res.snapshot.releaseSequence, sequence);
      if (id === SEQ6) {
        // The second defect's exact shape, now accepted on its
        // merits: release identity 2026.12.05.2, data revision
        // 2026.12.05.1, and the grouped index attested whole.
        assert.equal(res.snapshot.artifacts.uaCatalog?.dataVersion, SEQ5);
        assert.equal(res.snapshot.unifiedCatalog.dataset.catalog_version, SEQ6);
        assert.equal(res.snapshot.artifacts.groupedIndex?.deviceCount, GROUPED_DEVICE_COUNT);
      }
    }
  });
}

/* ---- The complete production pipeline over the real releases ------- */

realTest("real 4→5→6 catch-up: staging, activation, stored revalidation, rollback, forward update", async () => {
  const releases = RELEASES.map(({ id, sequence }) => loadRelease(id, sequence));
  const attestation = loadAttestation();
  const store = new RealStore(networkFor(releases), attestation);
  const bundledBaseline: CatalogBaseline = {
    releaseId: "2026.11.28.3",
    releaseSequence: 3,
    source: "bundled",
  };
  // The whole chain, one verified step at a time, exactly as the
  // installed app's Download-and-activate runs it. Production key
  // slots (the deps default) verify the real signatures.
  const chain = await runCatalogCatchUp(releases.map(offerFor), bundledBaseline, { store });
  assert.equal(chain.status, "activated", JSON.stringify(chain));
  if (chain.status === "activated") {
    assert.equal(chain.appliedSteps, 3);
    assert.equal(chain.releaseId, SEQ6);
    assert.equal(chain.releaseSequence, 6);
  }
  // Stored-snapshot revalidation after the fact (the launch
  // resolver's full re-verification, grouped attestation included).
  const atSix = await resolveCatalog({ store, loadBundled: noBundled });
  assert.equal(atSix.source, "remote");
  assert.equal(atSix.baseline?.releaseId, SEQ6);
  assert.equal(atSix.result.ok, true, atSix.result.ok ? "" : atSix.result.error);
  if (atSix.result.ok) {
    assert.equal(atSix.result.snapshot.artifacts.groupedIndex?.deviceCount, GROUPED_DEVICE_COUNT);
  }
  // Rollback to sequence 5, re-resolved whole.
  const rb = await rollBackCatalog({ store });
  assert.equal(rb.status, "rolled-back", JSON.stringify(rb));
  if (rb.status === "rolled-back") assert.equal(rb.releaseId, SEQ5);
  const atFive = await resolveCatalog({ store, loadBundled: noBundled });
  assert.equal(atFive.baseline?.releaseId, SEQ5);
  assert.equal(atFive.result.ok, true, atFive.result.ok ? "" : atFive.result.error);
  if (atFive.result.ok) assert.equal(atFive.result.snapshot.artifacts.groupedIndex, undefined);
  // Forward update to sequence 6 again: the stored snapshot is
  // re-verified and re-activated (never blindly trusted).
  const fwd = await stageCatalogUpdate(offerFor(releases[2]), atFive.baseline!, { store });
  assert.equal(fwd.status, "activated", JSON.stringify(fwd));
  const backAtSix = await resolveCatalog({ store, loadBundled: noBundled });
  assert.equal(backAtSix.baseline?.releaseId, SEQ6);
  assert.equal(backAtSix.result.ok, true, backAtSix.result.ok ? "" : backAtSix.result.error);
});

/* ---- Negatives over the real bytes --------------------------------- */

function freshStoreAtSeq5(releases: RealRelease[]): RealStore {
  return new RealStore(networkFor(releases), loadAttestation());
}

const SEQ5_BASELINE: CatalogBaseline = { releaseId: SEQ5, releaseSequence: 5, source: "remote" };

realTest("a tampered real artifact is rejected by its manifest hash", async () => {
  const releases = RELEASES.map(({ id, sequence }) => loadRelease(id, sequence));
  const store = freshStoreAtSeq5(releases);
  const rel6 = releases[2];
  const tampered = new Uint8Array(rel6.files.get("desktop-catalog.json")!);
  tampered[100] ^= 0xff;
  store.setNetworkBytes(catalogReleaseAssetUrl(`catalog-${SEQ6}`, "desktop-catalog.json"), tampered);
  const r = await stageCatalogUpdate(offerFor(rel6), SEQ5_BASELINE, { store });
  assert.equal(r.status, "rejected", JSON.stringify(r));
  if (r.status === "rejected") assert.match(r.reason, /hash does not match/);
  assert.equal(store.pointerCurrent, null);
});

realTest("a corrupted real signature envelope is rejected", async () => {
  const releases = RELEASES.map(({ id, sequence }) => loadRelease(id, sequence));
  const store = freshStoreAtSeq5(releases);
  const rel6 = releases[2];
  const sig = new Uint8Array(rel6.sigBytes);
  sig[60] ^= 0xff; // inside the base64 signature: still an envelope, never valid
  store.setNetworkBytes(catalogReleaseAssetUrl(`catalog-${SEQ6}`, "catalog-manifest.sig"), sig);
  const r = await stageCatalogUpdate(offerFor(rel6), SEQ5_BASELINE, { store });
  assert.equal(r.status, "rejected", JSON.stringify(r));
  if (r.status === "rejected") assert.match(r.reason, /signature verification failed/);
  assert.equal(store.pointerCurrent, null);
});

realTest("a missing required real artifact is rejected", async () => {
  const releases = RELEASES.map(({ id, sequence }) => loadRelease(id, sequence));
  const store = freshStoreAtSeq5(releases);
  store.setNetworkBytes(catalogReleaseAssetUrl(`catalog-${SEQ6}`, "ua_templates.json"), null);
  const r = await stageCatalogUpdate(offerFor(releases[2]), SEQ5_BASELINE, { store });
  assert.equal(r.status, "rejected", JSON.stringify(r));
  if (r.status === "rejected") assert.match(r.reason, /catalog data download failed/);
  assert.equal(store.pointerCurrent, null);
});

realTest("a missing real grouped index is rejected", async () => {
  const releases = RELEASES.map(({ id, sequence }) => loadRelease(id, sequence));
  const store = freshStoreAtSeq5(releases);
  store.setNetworkBytes(catalogReleaseAssetUrl(`catalog-${SEQ6}`, "devices.standard.json"), null);
  const r = await stageCatalogUpdate(offerFor(releases[2]), SEQ5_BASELINE, { store });
  assert.equal(r.status, "rejected", JSON.stringify(r));
  assert.equal(store.pointerCurrent, null);
});

realTest("snapshot validation rejects a wrong grouped attestation and a tampered unified dataset", async () => {
  const rel6 = loadRelease(SEQ6, 6);
  const attestation = loadAttestation();
  const files = snapshotFiles(rel6, attestation);
  const wrongAtt: GroupedIndexAttestation = { ...attestation, sha256: "0".repeat(64) };
  const bad1 = await validateCatalogSnapshot({ ...files, groupedIndex: wrongAtt });
  assert.equal(bad1.ok, false);
  if (!bad1.ok) assert.match(bad1.error, /devices\.standard\.json hash does not match/);

  const tampered = new Uint8Array(files.uaCatalog!);
  tampered[200] ^= 0xff;
  const bad2 = await validateCatalogSnapshot({ ...files, uaCatalog: tampered });
  assert.equal(bad2.ok, false);
  if (!bad2.ok) assert.match(bad2.error, /unified-catalog\.json hash does not match/);
});

/* ---- The CatalogRead facade over the real snapshots (Stage 2A) ---- */

function bundledBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`../../../../public/catalog/${name}`, import.meta.url)));
}

realTest("CatalogRead facade: one release per facade across catch-up, rollback and the bundled fallback", async () => {
  const releases = RELEASES.map(({ id, sequence }) => loadRelease(id, sequence));
  const attestation = loadAttestation();
  const store = new RealStore(networkFor(releases), attestation);
  const bundledBaseline: CatalogBaseline = {
    releaseId: "2026.11.28.3",
    releaseSequence: 3,
    source: "bundled",
  };
  const chain = await runCatalogCatchUp(releases.map(offerFor), bundledBaseline, { store });
  assert.equal(chain.status, "activated", JSON.stringify(chain));

  // Sequence 6 active: the facade serves the unified dataset of
  // THIS release, and the legacy plane of the SAME release.
  const atSix = await resolveCatalog({ store, loadBundled: noBundled });
  assert.equal(atSix.result.ok, true, atSix.result.ok ? "" : atSix.result.error);
  if (!atSix.result.ok) return;
  const read6 = catalogRead(atSix.result.snapshot);
  assert.equal(read6.releaseId, SEQ6);
  assert.equal(read6.releaseSequence, 6);
  assert.equal(read6.hasUnifiedDataset(), true);
  assert.equal(read6.unifiedCatalogVersion(), SEQ6);
  assert.deepEqual(read6.datasetCounts(), {
    verified: 15,
    candidate: 7,
    deferred: 2,
    totalKnownCombinations: 24,
  });
  const classes = read6.templateClassifications();
  assert.equal(classes?.length, 24);
  assert.equal(classes?.filter((e) => e.classification === "verified").length, 15);
  assert.equal(classes?.filter((e) => e.classification === "candidate").length, 7);
  assert.equal(classes?.filter((e) => e.classification === "deferred").length, 2);
  assert.equal(read6.templateClassification("tpl.windows.chrome"), "verified");
  assert.equal(read6.templateClassification("tpl.ipad.safari"), "deferred");
  assert.equal(read6.templateClassification("tpl.ipad.chrome"), "deferred");
  assert.equal(read6.templateClassification("cand.android.edge"), "candidate");
  assert.equal(read6.operatingSystems()?.length, 6);
  assert.equal(read6.browserDefinitions()?.length, 6);
  assert.equal(read6.platformTokens()?.length, 8);
  assert.ok(read6.versionMapping("tpl.windows.chrome"));
  assert.ok((read6.tokenSequence("tpl.windows.chrome") ?? []).length > 0);
  assert.equal(
    read6.templateProvenance("tpl.windows.chrome")?.source_observation.observation_verification_status,
    "verified",
  );
  const refs = read6.referenceObservations();
  assert.equal(refs?.webgl.length, 9);
  assert.equal(refs?.screen.length, 15);
  assert.equal(refs?.hardware.length, 17);
  assert.equal(read6.hasGroupedIndex(), true);
  assert.equal(read6.groupedIndexDeviceCount(), GROUPED_DEVICE_COUNT);
  // The legacy plane of the same facade, from the same release.
  assert.equal(read6.uaTemplateRecords().length, atSix.result.snapshot.counts.templates);
  assert.ok(read6.desktopPlatform("windows"));

  // Whole-snapshot rollback: the facade follows to sequence 5 —
  // its unified dataset is sequence 5's own, never sequence 6's.
  const rb = await rollBackCatalog({ store });
  assert.equal(rb.status, "rolled-back", JSON.stringify(rb));
  const atFive = await resolveCatalog({ store, loadBundled: noBundled });
  assert.equal(atFive.result.ok, true, atFive.result.ok ? "" : atFive.result.error);
  if (!atFive.result.ok) return;
  const read5 = catalogRead(atFive.result.snapshot);
  assert.equal(read5.releaseId, SEQ5);
  assert.equal(read5.unifiedCatalogVersion(), SEQ5);
  assert.deepEqual(read5.datasetCounts(), {
    verified: 15,
    candidate: 7,
    deferred: 2,
    totalKnownCombinations: 24,
  });
  assert.equal(read5.hasGroupedIndex(), false);
  assert.equal(read5.groupedIndexDeviceCount(), null);

  // Rollback to sequence 4: a fresh store whose catch-up stops at
  // sequence 5, so its rollback lands on sequence 4 — a legacy-only
  // snapshot, where the unified plane is absent and the legacy
  // plane keeps working. (Rollback follows the pointer pair; the
  // store above would roll forward to 6 again, by design.)
  const store45 = new RealStore(networkFor(releases), attestation);
  const chain45 = await runCatalogCatchUp(releases.slice(0, 2).map(offerFor), bundledBaseline, { store: store45 });
  assert.equal(chain45.status, "activated", JSON.stringify(chain45));
  const rb4 = await rollBackCatalog({ store: store45 });
  assert.equal(rb4.status, "rolled-back", JSON.stringify(rb4));
  if (rb4.status === "rolled-back") assert.equal(rb4.releaseId, SEQ4);
  const atFour = await resolveCatalog({ store: store45, loadBundled: noBundled });
  assert.equal(atFour.result.ok, true, atFour.result.ok ? "" : atFour.result.error);
  if (!atFour.result.ok) return;
  const read4 = catalogRead(atFour.result.snapshot);
  assert.equal(read4.releaseId, SEQ4);
  assert.equal(read4.hasUnifiedDataset(), false);
  assert.equal(read4.unifiedCatalogVersion(), null);
  assert.equal(read4.templateClassifications(), null);
  assert.ok(read4.uaTemplateRecords().length > 0);
  assert.ok(read4.desktopPlatform("windows"));

  // The bundled fallback: an empty store resolves to the pinned
  // bundled catalog, and the facade over it is legacy-only.
  const empty = new RealStore(new Map(), attestation);
  const bundled = await resolveCatalog({
    store: empty,
    loadBundled: () =>
      loadCatalogSnapshot({
        manifest: bundledBytes("catalog-manifest.json"),
        desktop: bundledBytes("desktop-catalog.json"),
        devices: bundledBytes("devices.json"),
        uaTemplates: bundledBytes("ua_templates.json"),
      }),
  });
  assert.equal(bundled.source, "bundled");
  assert.equal(bundled.result.ok, true, bundled.result.ok ? "" : bundled.result.error);
  if (!bundled.result.ok) return;
  const readB = catalogRead(bundled.result.snapshot);
  assert.equal(readB.releaseSequence, 3);
  assert.equal(readB.hasUnifiedDataset(), false);
  assert.equal(readB.templateClassifications(), null);
  assert.ok(readB.uaTemplateRecords().length > 0);
});
