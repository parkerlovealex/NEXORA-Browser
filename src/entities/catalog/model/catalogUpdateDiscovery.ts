import {
  classifyDiscoveryHttp,
  discoverCatalogRelease,
  discoveryReplyBytes,
  discoveryReplyHeaders,
  type DiscoveryFailure,
  type DiscoveryFetcher,
  type DiscoveryInvokeReply,
} from "./catalogDiscovery.ts";
import {
  catalogReleaseAssetUrl,
  parseCatalogPointer,
  type CatalogPointer,
} from "./catalogPointer.ts";
import { parseStrictJson } from "./catalogVerify.ts";

/** v2.3.0 Stage 1 — update discovery orchestration.
 *
 *  One check asks, in order:
 *    1. the pointer on GitHub Pages (primary),
 *    2. the same pointer via the raw mirror (only when the primary
 *       produced no pointer document — a transport failure or a
 *       non-200; a pointer that ARRIVES but fails validation fails
 *       the check closed and no other source is tried),
 *    3. the GitHub REST API, ONE bounded attempt (only when both
 *       static sources produced no pointer document).
 *
 *  The outcome is one of: up-to-date, a concrete catch-up chain of
 *  step offers, path-unavailable (the chain cannot be established —
 *  a distinct, honest state, not a failure), or failed with a
 *  classified reason. Discovery downloads nothing but the pointer
 *  and metadata; the signed manifest remains the sole trust root
 *  and every step's agreement with it is enforced at activation. */

export interface CatalogStepOffer {
  releaseTag: string;
  catalogReleaseId: string;
  manifestUrl: string;
  signatureUrl: string;
  /** The sequence the pointer declares for this step, or null when
   *  no pointer declared it (API / archival steps). A declared
   *  sequence must agree with the step's verified manifest at
   *  activation; an undeclared one is judged by the sequence rule
   *  alone. */
  declaredSequence: number | null;
  /** The pointer's manifest pre-check — carried only by the
   *  pointer's latest step, the one entry the pointer describes in
   *  full. */
  manifestPrecheck: { sizeBytes: number; sha256: string } | null;
}

export type DiscoverySource = "pages" | "raw" | "api";

export type UpdateDiscoveryOutcome =
  | { status: "up-to-date"; source: DiscoverySource }
  | {
      status: "chain";
      source: DiscoverySource;
      steps: CatalogStepOffer[];
      latestReleaseId: string;
    }
  | { status: "path-unavailable"; source: DiscoverySource; reason: string }
  | { status: "failed"; source: DiscoverySource; failure: DiscoveryFailure };

/** The user-facing sentence for the path-unavailable state, exactly
 *  as specified: the existing catalog stays active and nothing was
 *  changed. */
export const CATALOG_PATH_UNAVAILABLE_MESSAGE =
  "A verified update path from your current catalog is unavailable. Your existing catalog remains active.";

export interface UpdateDiscoveryDeps {
  /** Native pointer fetch; a rejection is a transport failure. */
  fetchPointer: (source: "pages" | "raw") => Promise<DiscoveryInvokeReply>;
  /** The API discovery fetcher (native transport in production). */
  fetchApiLatest: DiscoveryFetcher;
  /** Native release-list fetch for bounded archival recovery; a
   *  rejection or non-200 simply means no archival path. */
  fetchReleaseList: () => Promise<DiscoveryInvokeReply>;
  now?: () => number;
}

export interface ActiveCatalogRef {
  releaseId: string;
  releaseSequence: number;
}

const stepOffer = (
  releaseTag: string,
  catalogReleaseId: string,
  declaredSequence: number | null,
  manifestPrecheck: CatalogStepOffer["manifestPrecheck"],
): CatalogStepOffer => ({
  releaseTag,
  catalogReleaseId,
  manifestUrl: catalogReleaseAssetUrl(releaseTag, "catalog-manifest.json"),
  signatureUrl: catalogReleaseAssetUrl(releaseTag, "catalog-manifest.sig"),
  declaredSequence,
  manifestPrecheck,
});

const nextRemovalSequence = (s: number): number => (Math.floor(s / 100) + 1) * 100;

/** Plan the chain from a validated pointer. The arithmetic mirrors
 *  the sequence rule the staging pipeline enforces from verified
 *  manifests (expectedCandidateSequence): from any sequence, the
 *  next release is either the next integer (ordinary) or the next
 *  multiple of 100 (removal-bearing). A window of history that
 *  cannot connect the active sequence to the latest by those steps
 *  has a gap — the chain is NOT plannable from the pointer alone. */
export function planChainFromPointer(
  pointer: CatalogPointer,
  active: ActiveCatalogRef | null,
): { kind: "up-to-date" } | { kind: "chain"; steps: CatalogStepOffer[] } | { kind: "gap" } {
  if (active !== null && pointer.releaseSequence <= active.releaseSequence) {
    // A stale or replayed pointer names nothing newer: it can
    // never downgrade the active catalog.
    return { kind: "up-to-date" };
  }
  const latestStep = stepOffer(
    pointer.releaseTag,
    pointer.catalogReleaseId,
    pointer.releaseSequence,
    { sizeBytes: pointer.manifest.sizeBytes, sha256: pointer.manifest.sha256 },
  );
  if (active === null) return { kind: "chain", steps: [latestStep] };
  const ascending = [...pointer.history]
    .filter((h) => h.releaseSequence > active.releaseSequence)
    .sort((a, b) => a.releaseSequence - b.releaseSequence);
  const steps: CatalogStepOffer[] = ascending.map((h) =>
    stepOffer(h.releaseTag, h.catalogReleaseId, h.releaseSequence, null),
  );
  steps.push(latestStep);
  let current = active.releaseSequence;
  for (const step of steps) {
    const declared = step.declaredSequence!;
    if (declared !== current + 1 && declared !== nextRemovalSequence(current)) {
      return { kind: "gap" };
    }
    current = declared;
  }
  return { kind: "chain", steps };
}

const TAG_PATTERN = /^catalog-(\d{4}\.\d{2}\.\d{2}\.\d+)$/;

/** Bounded archival recovery: ONE release-list fetch, from which
 *  the intermediate releases between the active catalog and the
 *  latest are taken in publication order. Their sequences are not
 *  known here — each step's verified manifest is judged by the
 *  sequence rule at activation, and any break fails closed to
 *  path-unavailable there. Returns null when no archival path can
 *  even be attempted. */
async function archivalSteps(
  deps: UpdateDiscoveryDeps,
  active: ActiveCatalogRef | null,
  latestStep: CatalogStepOffer,
): Promise<CatalogStepOffer[] | null> {
  let reply: DiscoveryInvokeReply;
  try {
    reply = await deps.fetchReleaseList();
  } catch {
    return null;
  }
  if (reply.status !== 200) return null;
  let list: unknown;
  try {
    list = parseStrictJson(
      new TextDecoder("utf-8", { fatal: true }).decode(discoveryReplyBytes(reply)),
    );
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const entries: { id: string; tag: string; publishedMs: number }[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    if (r.draft !== false || r.prerelease !== false) continue;
    if (typeof r.tag_name !== "string") continue;
    const match = TAG_PATTERN.exec(r.tag_name);
    if (match === null) continue;
    const publishedMs = typeof r.published_at === "string" ? Date.parse(r.published_at) : NaN;
    if (!Number.isFinite(publishedMs)) continue;
    entries.push({ id: match[1], tag: r.tag_name, publishedMs });
  }
  entries.sort((a, b) => a.publishedMs - b.publishedMs || a.tag.localeCompare(b.tag));
  const steps: CatalogStepOffer[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.id === latestStep.catalogReleaseId) continue;
    if (active !== null && entry.id === active.releaseId) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    steps.push(stepOffer(entry.tag, entry.id, null, null));
  }
  steps.push(latestStep);
  return steps;
}

type PointerAttempt =
  | { kind: "ok"; pointer: CatalogPointer }
  | { kind: "invalid"; error: string }
  | { kind: "unavailable"; failure: DiscoveryFailure };

async function attemptPointer(
  source: "pages" | "raw",
  deps: UpdateDiscoveryDeps,
  nowMs: number,
): Promise<PointerAttempt> {
  let reply: DiscoveryInvokeReply;
  try {
    reply = await deps.fetchPointer(source);
  } catch {
    return {
      kind: "unavailable",
      failure: { kind: "transport", reason: "pointer request failed", retryAfterMs: null },
    };
  }
  if (reply.status !== 200) {
    // No pointer document arrived (the file is not published yet,
    // the host is down): the source is unavailable, which is a
    // transport-class outcome — the next source may be tried. A
    // document that DOES arrive is judged below, and its failure
    // is final.
    return {
      kind: "unavailable",
      failure: classifyDiscoveryHttp(reply.status, discoveryReplyHeaders(reply), nowMs),
    };
  }
  const parsed = parseCatalogPointer(discoveryReplyBytes(reply), nowMs);
  if (!parsed.ok) return { kind: "invalid", error: parsed.error };
  return { kind: "ok", pointer: parsed.pointer };
}

async function planWithArchivalFallback(
  deps: UpdateDiscoveryDeps,
  active: ActiveCatalogRef | null,
  latestStep: CatalogStepOffer,
  source: DiscoverySource,
): Promise<UpdateDiscoveryOutcome> {
  const steps = await archivalSteps(deps, active, latestStep);
  if (steps === null) {
    return { status: "path-unavailable", source, reason: CATALOG_PATH_UNAVAILABLE_MESSAGE };
  }
  return { status: "chain", source, steps, latestReleaseId: latestStep.catalogReleaseId };
}

/** Discovery "none" reasons that mean the check succeeded and
 *  there is simply nothing to offer (Amendment E semantics,
 *  preserved from the API-only era). */
const NO_UPDATE_REASONS = new Set([
  "latest release is not a catalog release",
  "latest release is a draft or prerelease",
]);

export async function discoverCatalogUpdate(
  active: ActiveCatalogRef | null,
  deps: UpdateDiscoveryDeps,
): Promise<UpdateDiscoveryOutcome> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const failures: DiscoveryFailure[] = [];

  for (const source of ["pages", "raw"] as const) {
    const attempt = await attemptPointer(source, deps, nowMs);
    if (attempt.kind === "ok") {
      const plan = planChainFromPointer(attempt.pointer, active);
      if (plan.kind === "up-to-date") return { status: "up-to-date", source };
      if (plan.kind === "chain") {
        return {
          status: "chain",
          source,
          steps: plan.steps,
          latestReleaseId: attempt.pointer.catalogReleaseId,
        };
      }
      // A gap in the pointer's own history window: bounded
      // archival recovery, then fail closed.
      const latestStep = stepOffer(
        attempt.pointer.releaseTag,
        attempt.pointer.catalogReleaseId,
        attempt.pointer.releaseSequence,
        {
          sizeBytes: attempt.pointer.manifest.sizeBytes,
          sha256: attempt.pointer.manifest.sha256,
        },
      );
      return planWithArchivalFallback(deps, active, latestStep, source);
    }
    if (attempt.kind === "invalid") {
      // An invalid pointer fails closed: fallback exists for
      // transport failure, never to route around a validation
      // failure.
      return {
        status: "failed",
        source,
        failure: { kind: "validation", reason: attempt.error, retryAfterMs: null },
      };
    }
    failures.push(attempt.failure);
  }

  // Both static sources produced no pointer document: ONE bounded
  // API attempt.
  const apiResult = await discoverCatalogRelease(deps.fetchApiLatest);
  if (apiResult.status === "offer") {
    if (active !== null && apiResult.catalogReleaseId === active.releaseId) {
      return { status: "up-to-date", source: "api" };
    }
    const latestStep = stepOffer(apiResult.releaseTag, apiResult.catalogReleaseId, null, null);
    // The API names only the latest release and no sequence is
    // known for it: with the archival list, intermediates join the
    // chain; without it, the latest step alone is the chain and
    // the sequence rule judges it at activation (a gap there fails
    // closed to path-unavailable, never to a silent skip).
    const steps = await archivalSteps(deps, active, latestStep);
    return {
      status: "chain",
      source: "api",
      steps: steps ?? [latestStep],
      latestReleaseId: latestStep.catalogReleaseId,
    };
  }
  if (apiResult.failure.kind === "validation" && NO_UPDATE_REASONS.has(apiResult.reason)) {
    return { status: "up-to-date", source: "api" };
  }
  failures.push(apiResult.failure);
  // Report the most actionable failure: a rate limit names its own
  // remedy; otherwise the API attempt's classification stands.
  const rateLimited = failures.find((f) => f.kind === "rate-limited");
  return {
    status: "failed",
    source: "api",
    failure: rateLimited ?? apiResult.failure,
  };
}
