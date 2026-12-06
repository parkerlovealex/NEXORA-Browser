import {
  CATALOG_MANIFEST_ASSET,
  CATALOG_SIGNATURE_ASSET,
  isValidCatalogAssetUrl,
} from "./catalogDiscovery.ts";
import {
  parseStrictJson,
  verifySignedCatalogManifest,
  type CatalogBreakingChanges,
} from "./catalogVerify.ts";
import { CATALOG_PUBLIC_KEY_SLOTS, type CatalogPublicKeySlot } from "./catalogKeys.ts";
import {
  CATALOG_ARTIFACT_ROLES,
  fetchBundledCatalog,
  parseManifestTable,
  validateCatalogSnapshot,
  type CatalogLoadResult,
  type GroupedIndexAttestation,
} from "./catalogLoader.ts";
import { validateManifestSchema } from "./catalogSchema.ts";
import { catalogReleaseAssetUrl, pointerManifestPrecheck } from "./catalogPointer.ts";
import type { CatalogStore } from "./catalogRemoteStore.ts";

/** Phase 5.4.8.3 — secure staging, activation and launch resolution.
 *
 *  The pipeline turns an untrusted 5.4.8.2 discovery offer into a
 *  staged, fully verified snapshot and only then swaps the active
 *  pointer (Amendment D ordering: download → verify signature →
 *  verify hashes/sizes → validate the whole snapshot → promote →
 *  preserve previous pointer → atomic pointer swap → garbage-collect,
 *  with the last three steps executed inside the Rust store's ordered
 *  operations). Activation takes effect at the NEXT launch: the
 *  running session keeps the snapshot it resolved at startup.
 *
 *  The launch resolver is the only reader of the pointer, and it
 *  trusts nothing it reads: a pointed snapshot is re-verified end to
 *  end (signature, artifact hashes, whole-snapshot validation,
 *  identity and sequence agreement with the pointer) before use,
 *  and any failure walks the recovery chain — current pointer,
 *  last-known-good pointer backup, bundled catalog. */

export interface CatalogBaseline {
  releaseId: string;
  releaseSequence: number;
  source: "remote" | "bundled";
}

export type StageResult =
  | { status: "activated"; releaseId: string; releaseSequence: number }
  | {
      status: "confirmation-required";
      releaseId: string;
      releaseSequence: number;
      breakingChanges: CatalogBreakingChanges;
    }
  | {
      status: "rejected";
      reason: string;
      /** Machine-readable rejection class for the one distinction
       *  callers must make without reading prose (v2.3.0 Stage 1):
       *  "sequence" marks the sequence-rule rejection — for an
       *  undeclared (archival) step it means the update path could
       *  not be established, which the catch-up runner reports as
       *  path-unavailable rather than as a verification failure. */
      code?: "sequence";
    };

export interface StageDeps {
  store: CatalogStore;
  slots?: readonly CatalogPublicKeySlot[];
  /** Progress phases for the caller's status display (v2.3.0
   *  Stage 1): "verifying" fires when the downloads are complete
   *  and whole-snapshot validation begins. Purely presentational —
   *  the pipeline's decisions never depend on it. */
  onPhase?: (phase: "verifying") => void;
  /** Phase 5.4.8.4: the removal lists the user explicitly confirmed
   *  for a removal-bearing release, taken from a prior
   *  confirmation-required outcome. The pipeline re-verifies the
   *  manifest on the confirmed run and refuses if the authenticated
   *  removal sets differ from these in any entry. Absent/null means
   *  no confirmation has been given. */
  confirmedBreakingChanges?: CatalogBreakingChanges | null;
}

/** The shipped slot table is readonly; the verifier only reads it.
 *  This is the one place the two shapes meet. */
const slotList = (slots: readonly CatalogPublicKeySlot[]): CatalogPublicKeySlot[] =>
  slots as CatalogPublicKeySlot[];

/** One chain step's discovery facts (v2.3.0 Stage 1). Produced by
 *  pointer discovery, API discovery or the archival recovery path;
 *  consumed by stageCatalogUpdate. The manifest and signature URLs
 *  are the only download addresses discovery hands over — every
 *  data artifact is addressed deterministically from the release
 *  tag at staging time and authorized by the signature-verified
 *  manifest's own artifact table (manifest-first discovery). */
export interface CatalogStepOffer {
  releaseTag: string;
  catalogReleaseId: string;
  manifestUrl: string;
  signatureUrl: string;
  /** The sequence the DISCOVERY source declared (pointer history
   *  or API metadata). Unauthenticated — but the signed manifest
   *  must agree with it, or the step is rejected. Null when the
   *  source declared none. */
  declaredSequence: number | null;
  /** The pointer's manifest size/SHA-256 pre-check, when the step
   *  came from the pointer. A consistency check only — never
   *  authentication; the signature decides. */
  manifestPrecheck: { sizeBytes: number; sha256: string } | null;
}

const RELEASE_ID_PATTERN = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;

interface CatalogPointer {
  activeReleaseId: string;
  releaseSequence: number;
  previousReleaseId: string | null;
}

function pointerBytes(pointer: CatalogPointer): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(pointer));
}

/** What a pointer file can declare: a remote activation (the
 *  5.4.8.3 shape, unchanged) or the authoritative bundled-state
 *  marker written by the 5.4.8.4 restore operation (Amendment A:
 *  {"source":"bundled"} and nothing else). */
type ParsedPointer =
  | { kind: "remote"; activeReleaseId: string; releaseSequence: number; previousReleaseId: string | null }
  | { kind: "bundled" };

function parsePointer(bytes: Uint8Array): ParsedPointer | null {
  try {
    const value = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const p = value as Record<string, unknown>;
    if (p.source === "bundled" && Object.keys(p).length === 1) return { kind: "bundled" };
    if (typeof p.activeReleaseId !== "string" || !RELEASE_ID_PATTERN.test(p.activeReleaseId)) return null;
    if (typeof p.releaseSequence !== "number" || !Number.isSafeInteger(p.releaseSequence) || p.releaseSequence < 0) return null;
    if (p.previousReleaseId !== null && typeof p.previousReleaseId !== "string") return null;
    if (typeof p.previousReleaseId === "string" && !RELEASE_ID_PATTERN.test(p.previousReleaseId)) return null;
    return {
      kind: "remote",
      activeReleaseId: p.activeReleaseId,
      releaseSequence: p.releaseSequence,
      previousReleaseId: p.previousReleaseId as string | null,
    };
  } catch {
    return null;
  }
}

/** Removal sets compare as SETS (Phase 5.4.8.4): ordering may be
 *  normalized, but no entry may be added, removed or substituted. */
function breakingChangesEqual(
  a: CatalogBreakingChanges,
  b: CatalogBreakingChanges,
): boolean {
  const sameSet = (x: string[], y: string[]): boolean => {
    const sx = [...x].sort();
    const sy = [...y].sort();
    return sx.length === sy.length && sx.every((v, i) => v === sy[i]);
  };
  return (
    sameSet(a.removedDevices, b.removedDevices) &&
    sameSet(a.removedBrowserVersions, b.removedBrowserVersions) &&
    sameSet(a.removedTemplates, b.removedTemplates)
  );
}

/** The sequence a candidate must carry, per the established release
 *  rules (Amendment C): ordinary releases advance by exactly one;
 *  removal-bearing releases land on the smallest multiple of 100
 *  greater than the predecessor. */
export function expectedCandidateSequence(releaseType: string, activeSequence: number): number {
  if (releaseType === "removal-bearing") {
    return (Math.floor(activeSequence / 100) + 1) * 100;
  }
  return activeSequence + 1;
}

export async function stageCatalogUpdate(
  offer: CatalogStepOffer,
  baseline: CatalogBaseline,
  deps: StageDeps,
): Promise<StageResult> {
  const { store } = deps;
  const slots = deps.slots ?? CATALOG_PUBLIC_KEY_SLOTS;
  const reject = async (reason: string): Promise<StageResult> => {
    try {
      await store.discard("staging", offer.catalogReleaseId);
    } catch {
      // Cleanup is best-effort; leftover staging is never read.
    }
    return { status: "rejected", reason };
  };

  // Step 1 — re-validate the two discovery URLs at download time.
  // The offer is untrusted input; discovery's earlier validation is
  // never relied on. Data-artifact URLs are not discovery's at all:
  // they are derived from the release tag below, after the manifest
  // is verified, and re-validated the same way.
  if (!isValidCatalogAssetUrl(offer.manifestUrl)) {
    return reject(`asset ${CATALOG_MANIFEST_ASSET.name} has an unacceptable download URL`);
  }
  if (!isValidCatalogAssetUrl(offer.signatureUrl)) {
    return reject(`asset ${CATALOG_SIGNATURE_ASSET.name} has an unacceptable download URL`);
  }

  // Step 2 — manifest and signature first, into isolated staging.
  try {
    await store.download(offer.catalogReleaseId, CATALOG_MANIFEST_ASSET.name, offer.manifestUrl, CATALOG_MANIFEST_ASSET.maxBytes);
    await store.download(offer.catalogReleaseId, CATALOG_SIGNATURE_ASSET.name, offer.signatureUrl, CATALOG_SIGNATURE_ASSET.maxBytes);
  } catch {
    return reject("manifest download failed");
  }

  // Step 3 — signature verification with the accepted 5.4.8.1 verifier.
  let verified: Awaited<ReturnType<typeof verifySignedCatalogManifest>>;
  let manifestBytes: Uint8Array;
  try {
    manifestBytes = await store.readFile("staging", offer.catalogReleaseId, CATALOG_MANIFEST_ASSET.name);
    const sigBytes = await store.readFile("staging", offer.catalogReleaseId, CATALOG_SIGNATURE_ASSET.name);
    verified = await verifySignedCatalogManifest(manifestBytes, sigBytes, slotList(slots));
  } catch {
    return reject("staged manifest could not be read");
  }
  // The pointer's manifest pre-check (v2.3.0 Stage 1): when the step
  // came from the pointer, the downloaded manifest must be the one
  // the pointer named (size + SHA-256). A mismatch means the
  // release changed under the pointer — rejected here, before any
  // trust decision; the signature remains the only authentication.
  if (offer.manifestPrecheck !== null) {
    const digest = await sha256Hex(manifestBytes);
    const precheckError = pointerManifestPrecheck(
      {
        manifest: {
          file: CATALOG_MANIFEST_ASSET.name,
          sizeBytes: offer.manifestPrecheck.sizeBytes,
          sha256: offer.manifestPrecheck.sha256,
        },
      },
      manifestBytes,
      digest,
    );
    if (precheckError !== null) return reject("downloaded manifest does not match the discovery pointer");
  }
  if (!verified.ok) return reject(`signature verification failed: ${verified.error}`);
  const manifest = verified.manifest;

  // Three-way identity: discovery tag == signed manifest == staging id
  // (the staging id is the offer's id by construction).
  if (manifest.catalogReleaseId !== offer.catalogReleaseId) {
    return reject("signed manifest release id does not match the discovery tag");
  }

  // Pointer/manifest agreement (v2.3.0 Stage 1): when the discovery
  // source declared a sequence, the signed manifest must carry the
  // same one. The pointer is never authenticated data — but a
  // disagreement means the release moved under the discovery
  // metadata, and the step fails closed rather than guessing.
  if (offer.declaredSequence !== null && manifest.releaseSequence !== offer.declaredSequence) {
    return reject("signed manifest sequence does not match the discovery source");
  }

  // The verified manifest's own artifact table (v2.3.0 Stage 1):
  // the manifest schema runs first (it recognizes groupedIndex and
  // its tier metadata exactly as the seq-6 manifest uses them), then
  // the role registry parses the table — unknown roles and
  // unsupported schema versions have already failed closed by here
  // or fail now. The download list below comes from THIS table and
  // from nothing else; unreferenced release assets never download.
  let manifestJson: any;
  try {
    manifestJson = parseStrictJson(new TextDecoder().decode(manifestBytes));
  } catch {
    return reject("signed manifest is not valid JSON");
  }
  const manifestSchemaError = validateManifestSchema(manifestJson);
  if (manifestSchemaError) return reject(manifestSchemaError);
  const table = parseManifestTable(manifestJson);
  if (table === null) return reject("signed manifest artifact table is not recognized");

  // Amendment C — exact sequence semantics, from validated manifest
  // data on both sides (the baseline comes from a validated manifest
  // too: the active snapshot's, or the bundled one — Amendment A).
  const expected = expectedCandidateSequence(verified.releaseType, baseline.releaseSequence);
  if (manifest.releaseSequence !== expected) {
    try {
      await store.discard("staging", offer.catalogReleaseId);
    } catch {
      // Cleanup is best-effort; leftover staging is never read.
    }
    return {
      status: "rejected",
      reason: `release sequence ${manifest.releaseSequence} does not follow ${baseline.releaseSequence} for a ${verified.releaseType} release (expected ${expected})`,
      code: "sequence",
    };
  }
  // Removal-bearing releases never activate silently (5.4.8.4): with
  // no confirmation on this run, the outcome is confirmation-required
  // carrying the AUTHENTICATED removal lists, and staging is
  // discarded — the confirmed run re-downloads and re-verifies
  // everything. With confirmation, the re-verified removal sets must
  // equal the confirmed sets exactly; any difference means the
  // manifest changed and fresh confirmation is required.
  if (verified.releaseType === "removal-bearing") {
    const confirmed = deps.confirmedBreakingChanges ?? null;
    if (confirmed === null) {
      try {
        await store.discard("staging", offer.catalogReleaseId);
      } catch {
        // Cleanup is best-effort; leftover staging is never read.
      }
      return {
        status: "confirmation-required",
        releaseId: manifest.catalogReleaseId,
        releaseSequence: manifest.releaseSequence,
        breakingChanges: verified.breakingChanges!,
      };
    }
    if (!verified.breakingChanges || !breakingChangesEqual(verified.breakingChanges, confirmed)) {
      return reject("the removal lists changed since confirmation; fresh confirmation is required");
    }
  }

  // Step 4 — the data files, exactly as the verified manifest's
  // table lists them, then the whole-snapshot validation core
  // (which checks every artifact's size and SHA-256 against the
  // signed manifest's own table, cross-file agreement and schemas).
  // In-memory roles download through the bounded IPC path under
  // their registry caps; the grouped index streams natively with a
  // disk-space precheck over the COMPLETE staging total, and is
  // then structurally validated natively, whole-document, before
  // it can be part of any snapshot (blocking amendment).
  const artifactTotal =
    manifestBytes.length +
    table.artifacts.desktop.sizeBytes +
    table.artifacts.devices.sizeBytes +
    table.artifacts.uaTemplates.sizeBytes +
    (table.artifacts.uaCatalog?.sizeBytes ?? 0) +
    (table.artifacts.groupedIndex?.sizeBytes ?? 0);
  let groupedAttestation: GroupedIndexAttestation | null = null;
  try {
    for (const role of ["desktop", "devices", "uaTemplates", "uaCatalog"] as const) {
      const entry = table.artifacts[role];
      if (entry === undefined) continue;
      const spec = CATALOG_ARTIFACT_ROLES[role];
      if (entry.sizeBytes > spec.maxBytes) {
        return reject(`catalog artifact ${entry.file} exceeds the accepted size for its role`);
      }
      const url = catalogReleaseAssetUrl(offer.releaseTag, entry.file);
      if (!isValidCatalogAssetUrl(url)) {
        return reject(`asset ${entry.file} has an unacceptable download URL`);
      }
      await store.download(offer.catalogReleaseId, entry.file, url, spec.maxBytes);
    }
    const giEntry = table.artifacts.groupedIndex;
    if (giEntry !== undefined) {
      const spec = CATALOG_ARTIFACT_ROLES.groupedIndex;
      if (giEntry.sizeBytes > spec.maxBytes) {
        return reject(`catalog artifact ${giEntry.file} exceeds the accepted size for its role`);
      }
      const url = catalogReleaseAssetUrl(offer.releaseTag, giEntry.file);
      if (!isValidCatalogAssetUrl(url)) {
        return reject(`asset ${giEntry.file} has an unacceptable download URL`);
      }
      await store.downloadGroupedIndex(offer.catalogReleaseId, url, artifactTotal);
      groupedAttestation = await store.validateGroupedIndex("staging", offer.catalogReleaseId, {
        sizeBytes: giEntry.sizeBytes,
        sha256: giEntry.sha256,
        schemaVersion: giEntry.schemaVersion,
      });
      if (groupedAttestation === null) {
        return reject("grouped device index failed native validation");
      }
    }
  } catch {
    return reject("catalog data download failed");
  }
  deps.onPhase?.("verifying");
  let snapshot: Awaited<ReturnType<typeof validateCatalogSnapshot>>;
  try {
    snapshot = await validateCatalogSnapshot({
      manifest: manifestBytes,
      desktop: await store.readFile("staging", offer.catalogReleaseId, table.artifacts.desktop.file),
      devices: await store.readFile("staging", offer.catalogReleaseId, table.artifacts.devices.file),
      uaTemplates: await store.readFile("staging", offer.catalogReleaseId, table.artifacts.uaTemplates.file),
      ...(table.artifacts.uaCatalog !== undefined
        ? { uaCatalog: await store.readFile("staging", offer.catalogReleaseId, table.artifacts.uaCatalog.file) }
        : {}),
      ...(groupedAttestation !== null ? { groupedIndex: groupedAttestation } : {}),
    });
  } catch {
    return reject("staged snapshot could not be read");
  }
  if (!snapshot.ok) return reject(`snapshot validation failed: ${snapshot.error}`);
  if (
    snapshot.snapshot.releaseId !== manifest.catalogReleaseId ||
    snapshot.snapshot.releaseSequence !== manifest.releaseSequence
  ) {
    return reject("validated snapshot disagrees with the signed manifest");
  }

  // Step 5 — promotion, then the ordered pointer swap (the Rust store
  // preserves the previous pointer before replacing the current one
  // when the pipeline's Finding B assessment says it is verified-good).
  // A failure here leaves at worst an orphan snapshot, which is never
  // activated merely by existing.
  //
  // A snapshot for this release may already be on disk — the
  // forward update after an explicit rollback is exactly that case
  // (v2.3.0 Stage 1): promotion never overwrites a snapshot, so the
  // stored one is judged first. If it fully re-verifies as this
  // step's release, it IS the snapshot this step would promote —
  // the duplicate staging is discarded and the swap proceeds. If
  // it does not re-verify, it is corrupt or foreign: it is
  // discarded and the freshly verified staging is promoted in its
  // place. The pointer only ever lands on a snapshot that passed
  // full verification in this process.
  try {
    const existingIds = await store.listSnapshots();
    if (existingIds.includes(offer.catalogReleaseId)) {
      const stored = await loadRemoteSnapshot(
        store,
        {
          kind: "remote",
          activeReleaseId: offer.catalogReleaseId,
          releaseSequence: manifest.releaseSequence,
          previousReleaseId: null,
        },
        slots,
      );
      if (stored !== null) {
        try {
          await store.discard("staging", offer.catalogReleaseId);
        } catch {
          // Best-effort; leftover staging is never read.
        }
      } else {
        try {
          await store.discard("snapshots", offer.catalogReleaseId);
        } catch {
          // Best-effort; promotion below still refuses a survivor.
        }
        await store.promote(offer.catalogReleaseId);
      }
    } else {
      await store.promote(offer.catalogReleaseId);
    }
  } catch {
    return reject("snapshot promotion failed");
  }
  // Finding B assessment, immediately before the commit: the
  // current pointer is preserved as the new backup only if it
  // parses AND its snapshot fully re-verifies. If the current
  // pointer is corrupt but the existing backup is good, the backup
  // survives untouched and is named as the new pointer's previous —
  // a successful update must never destroy the ability to recover
  // from an older failure.
  const assessed = await assessPointerState(store, slots);
  const pointer: CatalogPointer = {
    activeReleaseId: offer.catalogReleaseId,
    releaseSequence: manifest.releaseSequence,
    previousReleaseId: assessed.previousReleaseId,
  };
  try {
    await store.commitPointer(pointerBytes(pointer), assessed.preserveCurrent, assessed.expectedCurrentSha256);
  } catch {
    return { status: "rejected", reason: "pointer commit failed" };
  }

  // Step 6 — garbage collection, only after the new pointer is
  // durably committed: keep the active snapshot and the rollback
  // target, discard everything older. Best-effort by design.
  try {
    const keep = new Set([pointer.activeReleaseId, pointer.previousReleaseId].filter(Boolean) as string[]);
    for (const id of await store.listSnapshots()) {
      if (!keep.has(id)) await store.discard("snapshots", id);
    }
  } catch {
    // A failed sweep leaves extra snapshots on disk, never bad state.
  }

  return { status: "activated", releaseId: pointer.activeReleaseId, releaseSequence: pointer.releaseSequence };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Finding B assessment (see the call site): returns which existing
 *  pointer, if any, is a fully verified last-known-good — plus the
 *  SHA-256 of the exact current-pointer bytes assessed, which the
 *  store checks again at commit time (optimistic concurrency: if
 *  the pointer changed after this assessment, the commit is
 *  refused and the update must be re-attempted, never committed on
 *  a stale judgment). */
async function assessPointerState(
  store: CatalogStore,
  slots: readonly CatalogPublicKeySlot[],
): Promise<{
  preserveCurrent: boolean;
  previousReleaseId: string | null;
  expectedCurrentSha256: string | null;
}> {
  const verifiedId = async (raw: Uint8Array | null): Promise<string | null> => {
    if (!raw) return null;
    const pointer = parsePointer(raw);
    if (!pointer || pointer.kind !== "remote") return null;
    const snapshot = await loadRemoteSnapshot(store, pointer, slots);
    return snapshot ? pointer.activeReleaseId : null;
  };
  let rawCurrent: Uint8Array | null = null;
  try {
    rawCurrent = await store.readPointer("current");
  } catch {
    /* unreadable — treated as no certifiable current pointer */
  }
  const expectedCurrentSha256 = rawCurrent ? await sha256Hex(rawCurrent) : null;
  // An authoritative bundled marker as the current pointer settles
  // the assessment on its own (Amendment A): the user declared the
  // bundled state, so no remote snapshot is a last-known-good for
  // this commit, and any leftover backup is not consulted.
  if (rawCurrent) {
    const current = parsePointer(rawCurrent);
    if (current?.kind === "bundled") {
      return { preserveCurrent: false, previousReleaseId: null, expectedCurrentSha256 };
    }
  }
  try {
    const currentId = await verifiedId(rawCurrent);
    if (currentId) {
      return { preserveCurrent: true, previousReleaseId: currentId, expectedCurrentSha256 };
    }
    const backupId = await verifiedId(await store.readPointer("previous"));
    if (backupId) {
      return { preserveCurrent: false, previousReleaseId: backupId, expectedCurrentSha256 };
    }
  } catch {
    /* an unreadable store cannot certify any pointer as good */
  }
  return { preserveCurrent: false, previousReleaseId: null, expectedCurrentSha256 };
}

/** Read and fully re-verify the snapshot a pointer names. Any failure
 *  — missing files, bad signature, hash mismatch, validation failure,
 *  disagreement with the pointer — returns null. */
async function loadRemoteSnapshot(
  store: CatalogStore,
  pointer: Extract<ParsedPointer, { kind: "remote" }>,
  slots: readonly CatalogPublicKeySlot[],
): Promise<CatalogLoadResult | null> {
  try {
    const id = pointer.activeReleaseId;
    const manifestBytes = await store.readFile("snapshots", id, CATALOG_MANIFEST_ASSET.name);
    const sigBytes = await store.readFile("snapshots", id, CATALOG_SIGNATURE_ASSET.name);
    const verified = await verifySignedCatalogManifest(manifestBytes, sigBytes, slotList(slots));
    if (!verified.ok) return null;
    if (verified.manifest.catalogReleaseId !== id) return null;
    if (verified.manifest.releaseSequence !== pointer.releaseSequence) return null;
    // The verified manifest's table alone decides which files this
    // snapshot consists of (v2.3.0 Stage 1): only the listed files
    // are read (a missing one fails the load through the catch
    // below), and a manifest that lists no optional artifact never
    // surfaces one — so activating or rolling back to an older
    // sequence restores exactly its own state. A stored grouped
    // index is RE-VALIDATED natively (hash + whole-document
    // structure) before it is trusted again.
    const table = parseManifestTable(parseStrictJson(new TextDecoder().decode(manifestBytes)));
    if (table === null) return null;
    let groupedAttestation: GroupedIndexAttestation | null = null;
    if (table.artifacts.groupedIndex !== undefined) {
      groupedAttestation = await store.validateGroupedIndex("snapshots", id, {
        sizeBytes: table.artifacts.groupedIndex.sizeBytes,
        sha256: table.artifacts.groupedIndex.sha256,
        schemaVersion: table.artifacts.groupedIndex.schemaVersion,
      });
      if (groupedAttestation === null) return null;
    }
    const validated = await validateCatalogSnapshot({
      manifest: manifestBytes,
      desktop: await store.readFile("snapshots", id, table.artifacts.desktop.file),
      devices: await store.readFile("snapshots", id, table.artifacts.devices.file),
      uaTemplates: await store.readFile("snapshots", id, table.artifacts.uaTemplates.file),
      ...(table.artifacts.uaCatalog !== undefined
        ? { uaCatalog: await store.readFile("snapshots", id, table.artifacts.uaCatalog.file) }
        : {}),
      ...(groupedAttestation !== null ? { groupedIndex: groupedAttestation } : {}),
    });
    if (!validated.ok) return null;
    if (validated.snapshot.releaseId !== id || validated.snapshot.releaseSequence !== pointer.releaseSequence) {
      return null;
    }
    return validated;
  } catch {
    return null;
  }
}

export interface ResolvedCatalog {
  result: CatalogLoadResult;
  baseline: CatalogBaseline | null;
  source: "remote" | "bundled" | "none";
}

/** Launch resolution: current pointer → last-known-good pointer →
 *  bundled catalog. The bundled path (with its build pins) is the
 *  unchanged final fallback, and its validated manifest supplies the
 *  baseline sequence whenever no remote snapshot is active. */
export async function resolveCatalog(deps: {
  store: CatalogStore | null;
  slots?: readonly CatalogPublicKeySlot[];
  loadBundled?: () => Promise<CatalogLoadResult>;
}): Promise<ResolvedCatalog> {
  const slots = deps.slots ?? CATALOG_PUBLIC_KEY_SLOTS;
  const loadBundled = deps.loadBundled ?? fetchBundledCatalog;
  if (deps.store !== null) {
    for (const which of ["current", "previous"] as const) {
      try {
        const raw = await deps.store.readPointer(which);
        if (raw === null) continue;
        const pointer = parsePointer(raw);
        if (pointer === null) continue;
        // The bundled-state marker is authoritative (Amendment A):
        // as the current pointer it ends resolution immediately —
        // a leftover remote backup is never consulted. (As the
        // backup it simply means the fallback below, the bundled
        // catalog, which the loop reaches on its own.)
        if (pointer.kind === "bundled") {
          if (which === "current") break;
          continue;
        }
        const remote = await loadRemoteSnapshot(deps.store, pointer, slots);
        if (remote !== null && remote.ok) {
          return {
            result: remote,
            baseline: {
              releaseId: pointer.activeReleaseId,
              releaseSequence: pointer.releaseSequence,
              source: "remote",
            },
            source: "remote",
          };
        }
      } catch {
        // An unreadable store is just another route to the fallback.
      }
    }
  }
  const bundled = await loadBundled();
  return {
    result: bundled,
    baseline: bundled.ok
      ? {
          releaseId: bundled.snapshot.releaseId,
          releaseSequence: bundled.snapshot.releaseSequence,
          source: "bundled",
        }
      : null,
    source: bundled.ok ? "bundled" : "none",
  };
}

/* ---- Phase 5.4.8.4: recovery operations (Settings → About Catalog) ---- */

export type RollbackResult =
  | { status: "rolled-back"; releaseId: string; releaseSequence: number }
  | { status: "unavailable"; reason: string };

/** Explicit rollback to the previous verified catalog. The backup
 *  pointer's snapshot is fully re-verified first; the swap itself
 *  goes through the same assessed, hash-guarded commit as an
 *  activation, with the currently active release preserved as the
 *  new backup — so a second rollback undoes the first. Takes effect
 *  at the next launch (Amendment B); the running session's resolved
 *  snapshot is never touched. */
export async function rollBackCatalog(deps: StageDeps): Promise<RollbackResult> {
  const { store } = deps;
  const slots = deps.slots ?? CATALOG_PUBLIC_KEY_SLOTS;
  let rawPrevious: Uint8Array | null = null;
  try {
    rawPrevious = await store.readPointer("previous");
  } catch {
    /* unreadable */
  }
  if (!rawPrevious) return { status: "unavailable", reason: "no previous catalog is recorded" };
  const previous = parsePointer(rawPrevious);
  if (!previous || previous.kind !== "remote") {
    return { status: "unavailable", reason: "no previous catalog is recorded" };
  }
  const snapshot = await loadRemoteSnapshot(store, previous, slots);
  if (!snapshot || !snapshot.ok) {
    return { status: "unavailable", reason: "the previous catalog failed verification" };
  }
  const assessed = await assessPointerState(store, slots);
  if (!assessed.preserveCurrent) {
    // Rolling back only makes sense from a verified active remote
    // catalog; when the current pointer is not verified-good, the
    // launch resolver already falls back on its own.
    return { status: "unavailable", reason: "the active catalog is not in a state that can roll back" };
  }
  const pointer: CatalogPointer = {
    activeReleaseId: previous.activeReleaseId,
    releaseSequence: previous.releaseSequence,
    previousReleaseId: assessed.previousReleaseId,
  };
  try {
    await store.commitPointer(pointerBytes(pointer), true, assessed.expectedCurrentSha256);
  } catch {
    return { status: "unavailable", reason: "the rollback could not be committed" };
  }
  return {
    status: "rolled-back",
    releaseId: previous.activeReleaseId,
    releaseSequence: previous.releaseSequence,
  };
}

export type RestoreResult = { status: "restored" } | { status: "failed"; reason: string };

/** Restore the bundled catalog (Amendment A): the Rust store writes
 *  the authoritative bundled-state marker atomically; afterwards the
 *  stored snapshots are swept (best-effort — leftovers are inert
 *  orphans the resolver never activates). Takes effect at the next
 *  launch (Amendment B). */
export async function restoreBundledCatalog(deps: { store: CatalogStore }): Promise<RestoreResult> {
  const { store } = deps;
  try {
    await store.restoreBundled();
  } catch {
    return { status: "failed", reason: "the bundled state could not be written" };
  }
  try {
    for (const id of await store.listSnapshots()) {
      await store.discard("snapshots", id);
    }
  } catch {
    // Orphans are inert; the marker already governs resolution.
  }
  return { status: "restored" };
}
