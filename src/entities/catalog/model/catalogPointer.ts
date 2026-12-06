import { parseStrictJson } from "./catalogVerify.ts";

/** v2.3.0 Stage 1 — the catalog discovery pointer.
 *
 *  A small static file on owner-controlled GitHub static hosting
 *  names the current catalog release. The pointer is DISCOVERY ONLY:
 *  it is not signed, it is never trusted, and nothing it says can
 *  make the app accept a catalog — the signed manifest remains the
 *  sole trust root and every verification step runs unchanged on
 *  whatever the pointer names. A forged or corrupted pointer can at
 *  worst point at a release whose manifest will not verify.
 *
 *  What the pointer buys is reachability: the hosts that serve it
 *  are CDNs, not the quota-limited GitHub API (60 unauthenticated
 *  requests per hour per source IP — the failure the owner's PC hit
 *  as "unexpected HTTP status 403"), and its bounded `history` list
 *  lets an older client compute the verified step-by-step catch-up
 *  chain instead of being offered a release its own sequence rule
 *  must reject. */

export const CATALOG_POINTER_PAGES_URL =
  "https://parkerlovealex.github.io/NEXORA/catalog-latest.json";
export const CATALOG_POINTER_RAW_URL =
  "https://raw.githubusercontent.com/parkerlovealex/NEXORA/catalog-pointer/catalog-latest.json";

/** The whole pointer must fit in 16 KiB — it is a name and a short
 *  history, never data. The native transport enforces the same cap
 *  on received bytes; this module enforces it again on the bytes it
 *  is handed, because a parser must not trust its transport. */
export const MAX_POINTER_BYTES = 16 * 1024;

export const POINTER_SCHEMA_VERSION = 1;

/** The history bound: at most the 32 most recent prior releases.
 *  A client older than the window cannot establish a verified path
 *  from the pointer alone and takes the bounded archival path (or
 *  fails closed) — see catalogUpdateDiscovery.ts. */
export const POINTER_HISTORY_MAX = 32;

/** Clock-skew allowance for the publishedAt sanity check. */
const PUBLISHED_AT_SKEW_MS = 5 * 60 * 1000;

export interface CatalogPointerHistoryEntry {
  releaseSequence: number;
  catalogReleaseId: string;
  releaseTag: string;
}

export interface CatalogPointer {
  schemaVersion: 1;
  catalogReleaseId: string;
  releaseSequence: number;
  releaseTag: string;
  publishedAt: string;
  /** A pre-check only: the manifest's size and SHA-256 as published.
   *  Compared against the downloaded manifest's actual bytes before
   *  signature verification — a mismatch fails the step closed. It
   *  authenticates nothing; the signature does that. */
  manifest: { file: string; sizeBytes: number; sha256: string };
  history: CatalogPointerHistoryEntry[];
}

const RELEASE_ID_PATTERN = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function isCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}

function isReleaseId(v: unknown): v is string {
  if (typeof v !== "string" || !RELEASE_ID_PATTERN.test(v)) return false;
  const [y, m, d] = v.split(".").map(Number);
  return isCalendarDate(y, m, d);
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function hasExactlyKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => k in v);
}

const POINTER_KEYS = [
  "schemaVersion",
  "catalogReleaseId",
  "releaseSequence",
  "releaseTag",
  "publishedAt",
  "manifest",
  "history",
] as const;
const MANIFEST_KEYS = ["file", "sizeBytes", "sha256"] as const;
const HISTORY_KEYS = ["releaseSequence", "catalogReleaseId", "releaseTag"] as const;

/** Strictly validate a parsed pointer value. Returns an error
 *  string, or null when the value is a well-formed pointer. Every
 *  rule here is a shape rule: unknown keys, a tag that disagrees
 *  with its release id, a history that is not strictly descending —
 *  each rejects the whole pointer, and a rejected pointer never
 *  falls back to another discovery source (fallback is for
 *  transport failure, not validation failure). */
export function validateCatalogPointer(value: unknown, nowMs: number): string | null {
  if (!isObj(value)) return "pointer is not an object";
  if (!hasExactlyKeys(value, POINTER_KEYS)) return "pointer carries unexpected or missing fields";
  if (value.schemaVersion !== POINTER_SCHEMA_VERSION) return "pointer schemaVersion is not supported";
  if (!isReleaseId(value.catalogReleaseId)) return "pointer catalogReleaseId is malformed";
  if (
    typeof value.releaseSequence !== "number" ||
    !Number.isSafeInteger(value.releaseSequence) ||
    value.releaseSequence < 1
  ) {
    return "pointer releaseSequence is malformed";
  }
  if (value.releaseTag !== `catalog-${value.catalogReleaseId}`) {
    return "pointer releaseTag does not match its catalogReleaseId";
  }
  if (typeof value.publishedAt !== "string") return "pointer publishedAt is malformed";
  const publishedMs = Date.parse(value.publishedAt);
  if (!Number.isFinite(publishedMs)) return "pointer publishedAt is malformed";
  if (publishedMs - nowMs > PUBLISHED_AT_SKEW_MS) return "pointer publishedAt is in the future";

  const manifest = value.manifest;
  if (!isObj(manifest)) return "pointer manifest block is malformed";
  if (!hasExactlyKeys(manifest, MANIFEST_KEYS)) return "pointer manifest block carries unexpected or missing fields";
  if (manifest.file !== "catalog-manifest.json") return "pointer manifest file is unexpected";
  if (
    typeof manifest.sizeBytes !== "number" ||
    !Number.isSafeInteger(manifest.sizeBytes) ||
    manifest.sizeBytes <= 0 ||
    manifest.sizeBytes > 64 * 1024
  ) {
    return "pointer manifest sizeBytes is malformed";
  }
  if (typeof manifest.sha256 !== "string" || !SHA256_PATTERN.test(manifest.sha256)) {
    return "pointer manifest sha256 is malformed";
  }

  const history = value.history;
  if (!Array.isArray(history)) return "pointer history is malformed";
  if (history.length > POINTER_HISTORY_MAX) return "pointer history exceeds its bound";
  let previousSequence = value.releaseSequence;
  const seenIds = new Set<string>([value.catalogReleaseId]);
  for (const entry of history) {
    if (!isObj(entry)) return "pointer history entry is malformed";
    if (!hasExactlyKeys(entry, HISTORY_KEYS)) return "pointer history entry carries unexpected or missing fields";
    if (!isReleaseId(entry.catalogReleaseId)) return "pointer history entry catalogReleaseId is malformed";
    if (
      typeof entry.releaseSequence !== "number" ||
      !Number.isSafeInteger(entry.releaseSequence) ||
      entry.releaseSequence < 1
    ) {
      return "pointer history entry releaseSequence is malformed";
    }
    if (entry.releaseTag !== `catalog-${entry.catalogReleaseId}`) {
      return "pointer history entry releaseTag does not match its catalogReleaseId";
    }
    if (entry.releaseSequence >= previousSequence) {
      return "pointer history is not strictly descending below the latest release";
    }
    if (seenIds.has(entry.catalogReleaseId)) return "pointer history repeats a release";
    seenIds.add(entry.catalogReleaseId);
    previousSequence = entry.releaseSequence;
  }
  return null;
}

export type CatalogPointerParse =
  | { ok: true; pointer: CatalogPointer }
  | { ok: false; error: string };

/** Parse and validate raw pointer bytes: size cap, fatal UTF-8,
 *  strict JSON (duplicate keys rejected), exact schema. */
export function parseCatalogPointer(bytes: Uint8Array, nowMs: number): CatalogPointerParse {
  if (bytes.length === 0) return { ok: false, error: "pointer is empty" };
  if (bytes.length > MAX_POINTER_BYTES) return { ok: false, error: "pointer exceeds its size cap" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, error: "pointer is not valid UTF-8" };
  }
  let value: unknown;
  try {
    value = parseStrictJson(text);
  } catch {
    return { ok: false, error: "pointer is not valid strict JSON" };
  }
  const error = validateCatalogPointer(value, nowMs);
  if (error !== null) return { ok: false, error };
  return { ok: true, pointer: value as CatalogPointer };
}

/** Asset locations are DERIVED from the release tag, never carried
 *  by the pointer: the deterministic release-download URL on
 *  github.com, a host the Rust transport already allowlists and
 *  re-validates on every redirect hop. */
export function catalogReleaseAssetUrl(releaseTag: string, fileName: string): string {
  return `https://github.com/parkerlovealex/NEXORA/releases/download/${releaseTag}/${fileName}`;
}

/** The pointer's manifest pre-check: the downloaded manifest bytes
 *  must be exactly the size and hash the pointer published. A cheap
 *  early failure — the signature verification that follows remains
 *  the only authenticity judgment. */
export function pointerManifestPrecheck(
  pointer: Pick<CatalogPointer, "manifest">,
  manifestBytes: Uint8Array,
  manifestSha256: string,
): string | null {
  if (manifestBytes.length !== pointer.manifest.sizeBytes) {
    return "downloaded manifest size does not match the pointer";
  }
  if (manifestSha256 !== pointer.manifest.sha256) {
    return "downloaded manifest hash does not match the pointer";
  }
  return null;
}
