import {
  CATALOG_ASSET_CAPS,
  isValidCatalogAssetUrl,
  type CatalogAssetRole,
  type CatalogDiscoveryResult,
} from "./catalogDiscovery.ts";
import { parseStrictJson, verifySignedCatalogManifest } from "./catalogVerify.ts";
import { CATALOG_PUBLIC_KEY_SLOTS, type CatalogPublicKeySlot } from "./catalogKeys.ts";
import {
  fetchBundledCatalog,
  validateCatalogSnapshot,
  type CatalogLoadResult,
} from "./catalogLoader.ts";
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
  | { status: "rejected"; reason: string };

export interface StageDeps {
  store: CatalogStore;
  slots?: readonly CatalogPublicKeySlot[];
}

/** The shipped slot table is readonly; the verifier only reads it.
 *  This is the one place the two shapes meet. */
const slotList = (slots: readonly CatalogPublicKeySlot[]): CatalogPublicKeySlot[] =>
  slots as CatalogPublicKeySlot[];

type Offer = Extract<CatalogDiscoveryResult, { status: "offer" }>;

const RELEASE_ID_PATTERN = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;

interface CatalogPointer {
  activeReleaseId: string;
  releaseSequence: number;
  previousReleaseId: string | null;
}

function pointerBytes(pointer: CatalogPointer): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(pointer));
}

function parsePointer(bytes: Uint8Array): CatalogPointer | null {
  try {
    const value = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const p = value as Record<string, unknown>;
    if (typeof p.activeReleaseId !== "string" || !RELEASE_ID_PATTERN.test(p.activeReleaseId)) return null;
    if (typeof p.releaseSequence !== "number" || !Number.isSafeInteger(p.releaseSequence) || p.releaseSequence < 0) return null;
    if (p.previousReleaseId !== null && typeof p.previousReleaseId !== "string") return null;
    if (typeof p.previousReleaseId === "string" && !RELEASE_ID_PATTERN.test(p.previousReleaseId)) return null;
    return {
      activeReleaseId: p.activeReleaseId,
      releaseSequence: p.releaseSequence,
      previousReleaseId: p.previousReleaseId as string | null,
    };
  } catch {
    return null;
  }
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
  offer: Offer,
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

  // Step 1 — re-validate every URL at download time. The offer is
  // untrusted input; discovery's earlier validation is never relied on.
  const roles = Object.keys(CATALOG_ASSET_CAPS) as CatalogAssetRole[];
  for (const role of roles) {
    if (!isValidCatalogAssetUrl(offer.assets[role].downloadUrl)) {
      return reject(`asset ${offer.assets[role].name} has an unacceptable download URL`);
    }
  }

  // Step 2 — manifest and signature first, into isolated staging.
  try {
    for (const role of ["manifest", "signature"] as CatalogAssetRole[]) {
      const asset = offer.assets[role];
      await store.download(offer.catalogReleaseId, asset.name, asset.downloadUrl, CATALOG_ASSET_CAPS[role].maxBytes);
    }
  } catch {
    return reject("manifest download failed");
  }

  // Step 3 — signature verification with the accepted 5.4.8.1 verifier.
  let verified: Awaited<ReturnType<typeof verifySignedCatalogManifest>>;
  let manifestBytes: Uint8Array;
  try {
    manifestBytes = await store.readFile("staging", offer.catalogReleaseId, CATALOG_ASSET_CAPS.manifest.name);
    const sigBytes = await store.readFile("staging", offer.catalogReleaseId, CATALOG_ASSET_CAPS.signature.name);
    verified = await verifySignedCatalogManifest(manifestBytes, sigBytes, slotList(slots));
  } catch {
    return reject("staged manifest could not be read");
  }
  if (!verified.ok) return reject(`signature verification failed: ${verified.error}`);
  const manifest = verified.manifest;

  // Three-way identity: discovery tag == signed manifest == staging id
  // (the staging id is the offer's id by construction).
  if (manifest.catalogReleaseId !== offer.catalogReleaseId) {
    return reject("signed manifest release id does not match the discovery tag");
  }

  // Amendment C — exact sequence semantics, from validated manifest
  // data on both sides (the baseline comes from a validated manifest
  // too: the active snapshot's, or the bundled one — Amendment A).
  const expected = expectedCandidateSequence(verified.releaseType, baseline.releaseSequence);
  if (manifest.releaseSequence !== expected) {
    return reject(
      `release sequence ${manifest.releaseSequence} does not follow ${baseline.releaseSequence} for a ${verified.releaseType} release (expected ${expected})`,
    );
  }
  // Removal-bearing releases never activate silently: explicit user
  // confirmation arrives with the 5.4.8.4 UI, so this milestone fails
  // closed even for a perfectly signed, correctly sequenced one.
  if (verified.releaseType === "removal-bearing") {
    return reject("removal-bearing release requires explicit user confirmation");
  }

  // Step 4 — the data files, then the whole-snapshot validation core
  // (which checks every artifact's size and SHA-256 against the
  // signed manifest's own table, cross-file agreement and schemas).
  try {
    for (const role of ["desktop", "devices", "uaTemplates"] as CatalogAssetRole[]) {
      const asset = offer.assets[role];
      await store.download(offer.catalogReleaseId, asset.name, asset.downloadUrl, CATALOG_ASSET_CAPS[role].maxBytes);
    }
  } catch {
    return reject("catalog data download failed");
  }
  let snapshot: Awaited<ReturnType<typeof validateCatalogSnapshot>>;
  try {
    snapshot = await validateCatalogSnapshot({
      manifest: manifestBytes,
      desktop: await store.readFile("staging", offer.catalogReleaseId, CATALOG_ASSET_CAPS.desktop.name),
      devices: await store.readFile("staging", offer.catalogReleaseId, CATALOG_ASSET_CAPS.devices.name),
      uaTemplates: await store.readFile("staging", offer.catalogReleaseId, CATALOG_ASSET_CAPS.uaTemplates.name),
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
  try {
    await store.promote(offer.catalogReleaseId);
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
    if (!pointer) return null;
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
  pointer: CatalogPointer,
  slots: readonly CatalogPublicKeySlot[],
): Promise<CatalogLoadResult | null> {
  try {
    const id = pointer.activeReleaseId;
    const manifestBytes = await store.readFile("snapshots", id, CATALOG_ASSET_CAPS.manifest.name);
    const sigBytes = await store.readFile("snapshots", id, CATALOG_ASSET_CAPS.signature.name);
    const verified = await verifySignedCatalogManifest(manifestBytes, sigBytes, slotList(slots));
    if (!verified.ok) return null;
    if (verified.manifest.catalogReleaseId !== id) return null;
    if (verified.manifest.releaseSequence !== pointer.releaseSequence) return null;
    const validated = await validateCatalogSnapshot({
      manifest: manifestBytes,
      desktop: await store.readFile("snapshots", id, CATALOG_ASSET_CAPS.desktop.name),
      devices: await store.readFile("snapshots", id, CATALOG_ASSET_CAPS.devices.name),
      uaTemplates: await store.readFile("snapshots", id, CATALOG_ASSET_CAPS.uaTemplates.name),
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
