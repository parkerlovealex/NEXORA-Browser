import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeJson } from "./catalogVerify.ts";
import type { CatalogPublicKeySlot } from "./catalogKeys.ts";
import type {
  CatalogStagedStore,
  CatalogStore,
  CatalogStoreArea,
} from "./catalogRemoteStore.ts";
import {
  resolveCatalog,
  type CatalogBaseline,
  type CatalogStepOffer,
} from "./catalogStaging.ts";
import { runCatalogCommitChain, runCatalogDownloadChain } from "./catalogCatchUp.ts";
import { parseStagedRecord, serializeStagedRecord } from "./catalogStagedRecord.ts";
import { useCatalogStore } from "./catalogStore.ts";
import type { DiscoveryInvokeReply } from "./catalogDiscovery.ts";
import type { UpdateDiscoveryDeps } from "./catalogUpdateDiscovery.ts";

/** v2.3.0 Stage 6C — the download-first lifecycle suite.
 *  Downloading is not activation; verification is not approval;
 *  approval is not installation. Candidates are real signed
 *  snapshots (bundled data re-identified, re-hashed, re-signed
 *  with a throwaway key) judged by the production pipeline. */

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
  tamperSignature?: boolean;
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
      note: "Signed test candidate (6C lifecycle suite).",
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
  const sig = sign(null, msg, pair.privateKey);
  if (spec.tamperSignature) sig[0] = sig[0] ^ 0xff;
  const envelope = enc(
    JSON.stringify({ key_id: "rt-key", algorithm: "ed25519", signature: sig.toString("base64") }),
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
    declaredSequence: spec.releaseSequence,
    manifestPrecheck: {
      sizeBytes: files["catalog-manifest.json"].length,
      sha256: sha256(files["catalog-manifest.json"]),
    },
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
  network: Map<string, Uint8Array>;
  constructor(network: Map<string, Uint8Array>) {
    this.network = network;
  }
  async download(releaseId: string, fileName: string, url: string, maxBytes: number): Promise<number> {
    const bytes = this.network.get(url);
    if (bytes === undefined) throw new Error("network 404");
    if (bytes.length > maxBytes) throw new Error("over cap");
    if (!this.staging.has(releaseId)) this.staging.set(releaseId, new Map());
    this.staging.get(releaseId)!.set(fileName, new Uint8Array(bytes));
    return bytes.length;
  }
  async downloadGroupedIndex(): Promise<number> {
    throw new Error("no grouped index in this suite");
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

class MemoryStagedStore implements CatalogStagedStore {
  record: Uint8Array | null = null;
  async readStagedRecord(): Promise<Uint8Array | null> {
    return this.record;
  }
  async writeStagedRecord(bytes: Uint8Array): Promise<void> {
    this.record = new Uint8Array(bytes);
  }
  async clearStagedRecord(): Promise<void> {
    this.record = null;
  }
}

const BUNDLED: CatalogBaseline = { releaseId: "2026.11.28.3", releaseSequence: 3, source: "bundled" };
const bundledStub = async () =>
  ({ ok: true, snapshot: { releaseId: "2026.11.28.3", releaseSequence: 3 } }) as any;
const ID4 = "2026.12.15.1";
const ID5 = "2026.12.16.1";
const ID100 = "2026.12.20.1";
const REMOVALS = {
  removedDevices: ["device-x"],
  removedBrowserVersions: [],
  removedTemplates: [],
};

function setup() {
  const network = new Map<string, Uint8Array>();
  const store = new MemoryStore(network);
  const add = (c: ReturnType<typeof buildCandidate>) => {
    for (const [k, v] of c.network) network.set(k, v);
    return c;
  };
  return { store, network, add };
}

test("6C: download stages verified without touching the active catalog; approval commits", async () => {
  const { store, add } = setup();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  const dl = await runCatalogDownloadChain([c4.offer, c5.offer], BUNDLED, { store, slots: testSlots });
  assert.equal(dl.status, "staged", JSON.stringify(dl));
  // Downloading is not activation.
  assert.equal(store.pointerCurrent, null);
  assert.deepEqual(await store.listSnapshots(), []);
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.baseline?.releaseSequence, 3);
  if (dl.status !== "staged") return;
  const commit = await runCatalogCommitChain(dl.steps, BUNDLED, { store, slots: testSlots });
  assert.equal(commit.status, "activated", JSON.stringify(commit));
  const after = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(after.baseline?.releaseSequence, 5);
});

test("6C: invalid signature and invalid artifact hash are rejected at download", async () => {
  const { store, add } = setup();
  const badSig = add(
    buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary", tamperSignature: true }),
  );
  const r1 = await runCatalogDownloadChain([badSig.offer], BUNDLED, { store, slots: testSlots });
  assert.equal(r1.status, "failed");
  assert.equal(store.pointerCurrent, null);
  assert.equal(store.staging.size, 0);

  const s2 = setup();
  const badHash = s2.add(
    buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary", tamperDevices: true }),
  );
  const r2 = await runCatalogDownloadChain([badHash.offer], BUNDLED, { store: s2.store, slots: testSlots });
  assert.equal(r2.status, "failed");
  assert.equal(s2.store.pointerCurrent, null);
  assert.equal(s2.store.staging.size, 0);
});

test("6C: missing catch-up step and interrupted download preserve the previous state", async () => {
  const { store, add, network } = setup();
  const c5 = add(buildCandidate({ releaseId: ID5, releaseSequence: 5, releaseType: "ordinary" }));
  // Sequence 5 cannot follow 3: no activation, nothing staged.
  const gap = await runCatalogDownloadChain([c5.offer], BUNDLED, { store, slots: testSlots });
  assert.equal(gap.status, "failed");
  assert.equal(store.pointerCurrent, null);
  assert.equal(store.staging.size, 0);

  // Interrupted: step 2's devices file is unreachable mid-chain.
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  network.delete(
    `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${ID5}/devices.json`,
  );
  const cut = await runCatalogDownloadChain([c4.offer, c5.offer], BUNDLED, { store, slots: testSlots });
  assert.equal(cut.status, "failed");
  assert.equal(store.pointerCurrent, null);
  // The partial chain is voided whole — never presented as ready.
  assert.equal(store.staging.size, 0);
});

test("6C: a staged artifact corrupted while waiting is rejected at commit", async () => {
  const { store, add } = setup();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const dl = await runCatalogDownloadChain([c4.offer], BUNDLED, { store, slots: testSlots });
  assert.equal(dl.status, "staged");
  if (dl.status !== "staged") return;
  const staged = store.staging.get(ID4)!;
  const devices = new Uint8Array(staged.get("devices.json")!);
  devices[100] = devices[100] ^ 0xff;
  staged.set("devices.json", devices);
  const commit = await runCatalogCommitChain(dl.steps, BUNDLED, { store, slots: testSlots });
  assert.equal(commit.status, "failed");
  assert.equal(store.pointerCurrent, null);
  assert.equal(store.staging.size, 0);
});

test("6C: removal-bearing step stages with its lists; commit needs separate confirmation", async () => {
  const { store, add } = setup();
  const c100 = add(
    buildCandidate({
      releaseId: ID100,
      releaseSequence: 100,
      releaseType: "removal-bearing",
      breakingChanges: REMOVALS,
    }),
  );
  const dl = await runCatalogDownloadChain([c100.offer], BUNDLED, { store, slots: testSlots });
  assert.equal(dl.status, "staged", JSON.stringify(dl));
  if (dl.status !== "staged") return;
  assert.deepEqual(dl.steps[0].breakingChanges, REMOVALS);
  assert.equal(store.pointerCurrent, null);
  // Approval of activation alone is not removal confirmation.
  const unconfirmed = await runCatalogCommitChain(dl.steps, BUNDLED, { store, slots: testSlots });
  assert.equal(unconfirmed.status, "confirmation-required");
  assert.equal(store.pointerCurrent, null);
  // Staging survives the stop: the confirmed run needs no download.
  assert.equal(store.staging.size, 1);
  const confirmed = await runCatalogCommitChain(dl.steps, BUNDLED, {
    store,
    slots: testSlots,
    confirmedBreakingChanges: REMOVALS,
  });
  assert.equal(confirmed.status, "activated", JSON.stringify(confirmed));
});

test("6C: staged record round-trips and strict parse rejects tampering", async () => {
  const { add } = setup();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const record = {
    version: 1 as const,
    baseline: BUNDLED,
    steps: [
      {
        offer: c4.offer,
        releaseId: ID4,
        releaseSequence: 4,
        releaseType: "ordinary",
        breakingChanges: null,
      },
    ],
    stagedAt: 1234567890,
  };
  const parsed = parseStagedRecord(serializeStagedRecord(record));
  assert.deepEqual(parsed, record);
  const tampered = JSON.parse(new TextDecoder().decode(serializeStagedRecord(record)));
  tampered.steps[0].releaseSequence = 3; // does not advance past baseline
  assert.equal(parseStagedRecord(enc(JSON.stringify(tampered))), null);
  const noLists = JSON.parse(new TextDecoder().decode(serializeStagedRecord(record)));
  noLists.steps[0].releaseType = "removal-bearing"; // lists missing
  assert.equal(parseStagedRecord(enc(JSON.stringify(noLists))), null);
  assert.equal(parseStagedRecord(enc("{not json")), null);
});

/* ---- store-level lifecycle: discovery → staged → approval ---- */

const pointerReply = (c: ReturnType<typeof buildCandidate>, sequence: number): DiscoveryInvokeReply => {
  const manifest = c.files["catalog-manifest.json"];
  const pointer = {
    schemaVersion: 1,
    catalogReleaseId: c.offer.catalogReleaseId,
    releaseSequence: sequence,
    releaseTag: c.offer.releaseTag,
    publishedAt: new Date().toISOString(),
    manifest: { file: "catalog-manifest.json", sizeBytes: manifest.length, sha256: sha256(manifest) },
    history: [],
  };
  return {
    status: 200,
    body: Array.from(enc(JSON.stringify(pointer))),
    retryAfter: null,
    rateLimitReset: null,
    rateLimitRemaining: null,
  };
};

const discoveryFor = (reply: DiscoveryInvokeReply): UpdateDiscoveryDeps => ({
  fetchPointer: async () => reply,
  fetchApiLatest: async () => {
    throw new Error("no api");
  },
  fetchReleaseList: async () => ({ status: 404, body: [], retryAfter: null, rateLimitReset: null, rateLimitRemaining: null }),
});

function resetStore() {
  useCatalogStore.setState({
    snapshot: null,
    baseline: { ...BUNDLED },
    source: "bundled",
    loaded: true,
    loading: false,
    loadError: null,
    checkState: "never",
    activationPhase: "idle",
    stagedUpdate: null,
    checkReason: null,
    checkFailureKind: null,
    checkRetryAfterMs: null,
    offerReleaseId: null,
    confirmation: null,
    pendingChange: null,
    actionError: null,
  });
}

test("6C store: check downloads to staged-ready; approval activates; restart restores staged", async () => {
  const { store, add } = setup();
  const stagedStore = new MemoryStagedStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const deps = {
    store,
    discovery: discoveryFor(pointerReply(c4, 4)),
    stagedStore,
    slots: testSlots,
    historyStore: null,
  };
  resetStore();
  await useCatalogStore.getState().checkNow(deps);
  let s = useCatalogStore.getState();
  assert.equal(s.activationPhase, "staged");
  assert.equal(s.stagedUpdate?.releaseId, ID4);
  // Active catalog unchanged; pointer untouched.
  assert.equal(s.baseline?.releaseSequence, 3);
  assert.equal(store.pointerCurrent, null);
  assert.notEqual(stagedStore.record, null);

  // Simulated restart: fresh store state, load() restores staged.
  resetStore();
  useCatalogStore.setState({ loaded: false });
  await useCatalogStore.getState().load({ store, stagedStore, loadBundled: bundledStub });
  s = useCatalogStore.getState();
  assert.equal(s.activationPhase, "staged");
  assert.equal(s.stagedUpdate?.releaseId, ID4);
  assert.equal(s.baseline?.releaseSequence, 3);

  // Approval commits; takes effect next launch (pendingChange).
  await useCatalogStore.getState().activateUpdate(deps);
  s = useCatalogStore.getState();
  assert.equal(s.pendingChange?.kind, "activated");
  assert.equal(s.stagedUpdate, null);
  assert.equal(stagedStore.record, null);
  const resolved = await resolveCatalog({ store, slots: testSlots, loadBundled: bundledStub });
  assert.equal(resolved.baseline?.releaseSequence, 4);
});

test("6C store: decline discards staged; withdrawn offer invalidates; failed check preserves", async () => {
  const { store, add } = setup();
  const stagedStore = new MemoryStagedStore();
  const c4 = add(buildCandidate({ releaseId: ID4, releaseSequence: 4, releaseType: "ordinary" }));
  const deps = {
    store,
    discovery: discoveryFor(pointerReply(c4, 4)),
    stagedStore,
    slots: testSlots,
    historyStore: null,
  };
  resetStore();
  await useCatalogStore.getState().checkNow(deps);
  assert.equal(useCatalogStore.getState().stagedUpdate?.releaseId, ID4);

  // Offline/failed check: staged survives.
  const offline: UpdateDiscoveryDeps = {
    fetchPointer: async () => {
      throw new Error("offline");
    },
    fetchApiLatest: async () => {
      throw new Error("offline");
    },
    fetchReleaseList: async () => {
      throw new Error("offline");
    },
  };
  await useCatalogStore.getState().checkNow({ ...deps, discovery: offline });
  assert.equal(useCatalogStore.getState().stagedUpdate?.releaseId, ID4);
  assert.equal(store.pointerCurrent, null);

  // Decline: active unchanged, staging and record gone.
  await useCatalogStore.getState().discardStaged(deps);
  assert.equal(useCatalogStore.getState().stagedUpdate, null);
  assert.equal(stagedStore.record, null);
  assert.equal(store.staging.size, 0);
  assert.equal(store.pointerCurrent, null);

  // Re-stage, then the pointer withdraws the offer (up-to-date).
  await useCatalogStore.getState().checkNow(deps);
  assert.equal(useCatalogStore.getState().stagedUpdate?.releaseId, ID4);
  const bundledPointer: DiscoveryInvokeReply = {
    status: 200,
    body: Array.from(
      enc(
        JSON.stringify({
          schemaVersion: 1,
          catalogReleaseId: "2026.11.28.3",
          releaseSequence: 3,
          releaseTag: "catalog-2026.11.28.3",
          publishedAt: new Date().toISOString(),
          manifest: { file: "catalog-manifest.json", sizeBytes: 100, sha256: "a".repeat(64) },
          history: [],
        }),
      ),
    ),
    retryAfter: null,
    rateLimitReset: null,
    rateLimitRemaining: null,
  };
  await useCatalogStore.getState().checkNow({ ...deps, discovery: discoveryFor(bundledPointer) });
  const s = useCatalogStore.getState();
  assert.equal(s.checkState, "no-update");
  assert.equal(s.stagedUpdate, null);
  assert.equal(stagedStore.record, null);
  assert.equal(store.staging.size, 0);
});

test("6F.4 D4 store: cancelling removal confirmation keeps staging; Discard is separate", async () => {
  const { store, add } = setup();
  const stagedStore = new MemoryStagedStore();
  const c100 = add(
    buildCandidate({
      releaseId: ID100,
      releaseSequence: 100,
      releaseType: "removal-bearing",
      breakingChanges: REMOVALS,
    }),
  );
  const deps = {
    store,
    discovery: discoveryFor(pointerReply(c100, 100)),
    stagedStore,
    slots: testSlots,
    historyStore: null,
  };
  resetStore();
  await useCatalogStore.getState().checkNow(deps);
  let s = useCatalogStore.getState();
  assert.equal(s.activationPhase, "staged");
  assert.equal(s.stagedUpdate?.releaseId, ID100);
  assert.equal(s.stagedUpdate?.removalReleaseId, ID100);
  assert.notEqual(stagedStore.record, null);
  // stagedAt is re-stamped when the record is re-persisted on the
  // confirmation stop; identity is baseline + remaining steps.
  const recordIdentity = () => {
    const r = parseStagedRecord(stagedStore.record!);
    assert.notEqual(r, null);
    return { baseline: r!.baseline, steps: r!.steps };
  };
  const recordBefore = recordIdentity();

  // Activate stops at the separate removal confirmation.
  await useCatalogStore.getState().activateUpdate(deps);
  s = useCatalogStore.getState();
  assert.equal(s.confirmation?.releaseId, ID100);
  assert.deepEqual(s.confirmation?.breakingChanges, REMOVALS);
  assert.equal(store.pointerCurrent, null);

  // Cancel = decline only: dialog closes, active unchanged, and
  // the staged chain, its record and the staging files all stay.
  useCatalogStore.getState().cancelConfirmation();
  s = useCatalogStore.getState();
  assert.equal(s.confirmation, null);
  assert.equal(s.activationPhase, "staged");
  assert.equal(s.checkState, "available");
  assert.equal(s.offerReleaseId, ID100);
  assert.equal(s.stagedUpdate?.releaseId, ID100);
  assert.equal(s.stagedUpdate?.removalReleaseId, ID100);
  assert.equal(s.baseline?.releaseSequence, 3);
  assert.equal(store.pointerCurrent, null);
  assert.equal(store.staging.size, 1);
  assert.deepEqual(recordIdentity(), recordBefore);

  // Activating again re-presents the same confirmation from the
  // kept staging (no re-download), and Cancel keeps it again.
  await useCatalogStore.getState().activateUpdate(deps);
  s = useCatalogStore.getState();
  assert.equal(s.confirmation?.releaseId, ID100);
  useCatalogStore.getState().cancelConfirmation();
  s = useCatalogStore.getState();
  assert.equal(s.confirmation, null);
  assert.equal(s.stagedUpdate?.releaseId, ID100);
  assert.deepEqual(recordIdentity(), recordBefore);

  // Discard is the separate explicit action that drops staging.
  await useCatalogStore.getState().discardStaged(deps);
  s = useCatalogStore.getState();
  assert.equal(s.stagedUpdate, null);
  assert.equal(stagedStore.record, null);
  assert.equal(store.staging.size, 0);
  assert.equal(store.pointerCurrent, null);
});
