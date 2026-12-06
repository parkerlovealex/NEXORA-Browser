import { parseStrictJson } from "./catalogVerify.ts";
import type { DiscoverySource } from "./catalogUpdateDiscovery.ts";

/** v2.3.0 Stage 1 — native check-history bookkeeping.
 *
 *  The check record lives in the native catalog-store domain (the
 *  Rust store's check-history.json), not in webview localStorage:
 *  it survives webview resets and belongs to the same durable
 *  store as the catalog itself. It is bookkeeping ONLY — it never
 *  feeds a trust, sequence or activation decision, and a corrupt
 *  or missing record simply reads as an empty one; a healthy
 *  snapshot is never affected by it.
 *
 *  Fields (per the ruling): last attempted check, last successful
 *  check, last check outcome, retry-after timestamp, last
 *  verification result (a fixed sanitized vocabulary — never a raw
 *  error string), and the discovery source that produced the
 *  outcome. Migration from the legacy localStorage prefs adopts
 *  VALID existing timestamps only; it fabricates none. */

export type CatalogCheckOutcome =
  | "up-to-date"
  | "update-available"
  | "path-unavailable"
  | "failed";

export type CatalogVerificationResult =
  | "not-run"
  | "verified"
  | "signature-failed"
  | "manifest-mismatch";

export interface CatalogCheckHistory {
  version: 1;
  lastAttemptAt: number | null;
  lastSuccessfulCheckAt: number | null;
  lastOutcome: CatalogCheckOutcome | null;
  /** Epoch ms before which a rate-limited source should not be
   *  retried, when the last failure carried that information. */
  retryAfterAt: number | null;
  lastVerificationResult: CatalogVerificationResult;
  discoverySource: DiscoverySource | null;
}

export const CHECK_HISTORY_MAX_BYTES = 4096;

const OUTCOMES: readonly string[] = ["up-to-date", "update-available", "path-unavailable", "failed"];
const VERIFICATION_RESULTS: readonly string[] = [
  "not-run",
  "verified",
  "signature-failed",
  "manifest-mismatch",
];
const SOURCES: readonly string[] = ["pages", "raw", "api"];

export function emptyCheckHistory(): CatalogCheckHistory {
  return {
    version: 1,
    lastAttemptAt: null,
    lastSuccessfulCheckAt: null,
    lastOutcome: null,
    retryAfterAt: null,
    lastVerificationResult: "not-run",
    discoverySource: null,
  };
}

const validTimestamp = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

/** Parse a stored record. ANY deviation — malformed JSON,
 *  duplicate keys, wrong version, unknown vocabulary, an
 *  inconsistent field — yields the empty record: corrupt
 *  bookkeeping must never break a check or touch a snapshot. */
export function parseCheckHistory(bytes: Uint8Array | null): CatalogCheckHistory {
  if (bytes === null || bytes.length === 0 || bytes.length > CHECK_HISTORY_MAX_BYTES) {
    return emptyCheckHistory();
  }
  let value: unknown;
  try {
    value = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return emptyCheckHistory();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyCheckHistory();
  const r = value as Record<string, unknown>;
  if (r.version !== 1) return emptyCheckHistory();
  const outcome =
    r.lastOutcome === null || OUTCOMES.includes(r.lastOutcome as string)
      ? (r.lastOutcome as CatalogCheckOutcome | null)
      : undefined;
  const verification = VERIFICATION_RESULTS.includes(r.lastVerificationResult as string)
    ? (r.lastVerificationResult as CatalogVerificationResult)
    : undefined;
  const source =
    r.discoverySource === null || SOURCES.includes(r.discoverySource as string)
      ? (r.discoverySource as DiscoverySource | null)
      : undefined;
  if (outcome === undefined || verification === undefined || source === undefined) {
    return emptyCheckHistory();
  }
  return {
    version: 1,
    lastAttemptAt: validTimestamp(r.lastAttemptAt),
    lastSuccessfulCheckAt: validTimestamp(r.lastSuccessfulCheckAt),
    lastOutcome: outcome,
    retryAfterAt: validTimestamp(r.retryAfterAt),
    lastVerificationResult: verification,
    discoverySource: source,
  };
}

export function serializeCheckHistory(history: CatalogCheckHistory): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(history));
}

/** One-time migration from the legacy localStorage prefs: adopt
 *  the timestamps that are valid, fabricate none, and start every
 *  other field empty — the legacy record carried nothing else. */
export function migrateLegacyCheckPrefs(prefs: {
  lastAttemptAt: number | null;
  lastSuccessfulCheckAt: number | null;
}): CatalogCheckHistory {
  return {
    ...emptyCheckHistory(),
    lastAttemptAt: prefs.lastAttemptAt,
    lastSuccessfulCheckAt: prefs.lastSuccessfulCheckAt,
  };
}

/** Classify a staging rejection into the sanitized verification
 *  vocabulary. The reason strings classified here are the staging
 *  pipeline's own closed set (catalogStaging's reject sites); only
 *  the class is recorded — never the reason text, which can carry
 *  paths and transport detail. Returns null when the rejection is
 *  not a verification outcome (the recorded result then stands). */
export function verificationResultForRejection(reason: string): CatalogVerificationResult | null {
  if (reason.startsWith("signature verification failed")) return "signature-failed";
  if (
    reason === "downloaded manifest does not match the discovery pointer" ||
    reason === "signed manifest release id does not match the discovery tag" ||
    reason === "signed manifest sequence does not match the discovery source" ||
    reason === "signed manifest is not valid JSON" ||
    reason === "signed manifest artifact table is not recognized" ||
    reason === "grouped device index failed native validation" ||
    reason === "validated snapshot disagrees with the signed manifest" ||
    reason.startsWith("snapshot validation failed") ||
    reason.startsWith("catalog: catalog-manifest.json fails schema validation") ||
    reason.includes("exceeds the accepted size for its role")
  ) {
    return "manifest-mismatch";
  }
  return null;
}
