import type { CatalogBaseline, CatalogStepOffer, StagedCatalogStep } from "./catalogStaging.ts";
import { parseStrictJson, type CatalogBreakingChanges } from "./catalogVerify.ts";

/** v2.3.0 Stage 6C — the durable staged-update record.
 *
 *  A downloaded-and-verified catalog chain waits in the staging
 *  area until the user approves activation. This record is what
 *  lets that READY state survive an app restart: which chain was
 *  staged, against which active baseline, with each step's
 *  authenticated identity (and removal lists, when the step is
 *  removal-bearing).
 *
 *  The record is bookkeeping, never authority: restoring it only
 *  re-presents the staged chain for approval. Commit re-verifies
 *  every staged byte from disk (manifest signature, artifact
 *  hashes, whole-snapshot validation, sequence rule, removal-list
 *  equality) before the pointer can move, so a tampered record or
 *  tampered staging can at worst produce a refused activation —
 *  never a trusted one. A record that does not parse strictly, or
 *  whose baseline no longer matches the resolved active catalog,
 *  is discarded by the caller. */

export interface CatalogStagedRecord {
  version: 1;
  baseline: CatalogBaseline;
  steps: StagedCatalogStep[];
  stagedAt: number;
}

const RELEASE_ID_PATTERN = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;

export function serializeStagedRecord(record: CatalogStagedRecord): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(record));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseBaseline(v: unknown): CatalogBaseline | null {
  if (!isRecord(v)) return null;
  if (typeof v.releaseId !== "string" || !RELEASE_ID_PATTERN.test(v.releaseId)) return null;
  if (typeof v.releaseSequence !== "number" || !Number.isSafeInteger(v.releaseSequence) || v.releaseSequence < 0) return null;
  if (v.source !== "remote" && v.source !== "bundled") return null;
  return { releaseId: v.releaseId, releaseSequence: v.releaseSequence, source: v.source };
}

function parseOffer(v: unknown): CatalogStepOffer | null {
  if (!isRecord(v)) return null;
  if (typeof v.releaseTag !== "string" || v.releaseTag.length === 0 || v.releaseTag.length > 200) return null;
  if (typeof v.catalogReleaseId !== "string" || !RELEASE_ID_PATTERN.test(v.catalogReleaseId)) return null;
  if (typeof v.manifestUrl !== "string" || typeof v.signatureUrl !== "string") return null;
  if (
    v.declaredSequence !== null &&
    (typeof v.declaredSequence !== "number" || !Number.isSafeInteger(v.declaredSequence))
  ) {
    return null;
  }
  let manifestPrecheck: CatalogStepOffer["manifestPrecheck"] = null;
  if (v.manifestPrecheck !== null) {
    if (!isRecord(v.manifestPrecheck)) return null;
    const { sizeBytes, sha256 } = v.manifestPrecheck;
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return null;
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
    manifestPrecheck = { sizeBytes, sha256 };
  }
  return {
    releaseTag: v.releaseTag,
    catalogReleaseId: v.catalogReleaseId,
    manifestUrl: v.manifestUrl,
    signatureUrl: v.signatureUrl,
    declaredSequence: v.declaredSequence as number | null,
    manifestPrecheck,
  };
}

function parseBreakingChanges(v: unknown): CatalogBreakingChanges | null | undefined {
  if (v === null) return null;
  if (!isRecord(v)) return undefined;
  const list = (x: unknown): string[] | null =>
    Array.isArray(x) && x.every((i) => typeof i === "string") ? (x as string[]) : null;
  const removedDevices = list(v.removedDevices);
  const removedBrowserVersions = list(v.removedBrowserVersions);
  const removedTemplates = list(v.removedTemplates);
  if (removedDevices === null || removedBrowserVersions === null || removedTemplates === null) {
    return undefined;
  }
  return { removedDevices, removedBrowserVersions, removedTemplates };
}

function parseStep(v: unknown): StagedCatalogStep | null {
  if (!isRecord(v)) return null;
  const offer = parseOffer(v.offer);
  if (offer === null) return null;
  if (typeof v.releaseId !== "string" || v.releaseId !== offer.catalogReleaseId) return null;
  if (typeof v.releaseSequence !== "number" || !Number.isSafeInteger(v.releaseSequence) || v.releaseSequence < 0) return null;
  if (typeof v.releaseType !== "string" || v.releaseType.length === 0) return null;
  const breakingChanges = parseBreakingChanges(v.breakingChanges);
  if (breakingChanges === undefined) return null;
  // A removal-bearing step must carry its authenticated lists; an
  // ordinary step must not invent any.
  if (v.releaseType === "removal-bearing" && breakingChanges === null) return null;
  return {
    offer,
    releaseId: v.releaseId,
    releaseSequence: v.releaseSequence,
    releaseType: v.releaseType,
    breakingChanges,
  };
}

/** Strict parse: any deviation reads as "no staged record" — the
 *  caller discards the staging it named rather than guessing. */
export function parseStagedRecord(bytes: Uint8Array): CatalogStagedRecord | null {
  try {
    const value = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(value) || value.version !== 1) return null;
    const baseline = parseBaseline(value.baseline);
    if (baseline === null) return null;
    if (!Array.isArray(value.steps) || value.steps.length === 0 || value.steps.length > 64) return null;
    const steps: StagedCatalogStep[] = [];
    let previousSequence = baseline.releaseSequence;
    for (const raw of value.steps) {
      const step = parseStep(raw);
      if (step === null) return null;
      // Sequences strictly advance along the chain.
      if (step.releaseSequence <= previousSequence) return null;
      previousSequence = step.releaseSequence;
      steps.push(step);
    }
    if (typeof value.stagedAt !== "number" || !Number.isFinite(value.stagedAt) || value.stagedAt <= 0) return null;
    return { version: 1, baseline, steps, stagedAt: value.stagedAt };
  } catch {
    return null;
  }
}
