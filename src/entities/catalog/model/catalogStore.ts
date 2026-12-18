import { useEffect, useMemo } from "react";
import { create } from "zustand";
import type { CatalogLoadResult, CatalogSnapshot } from "./catalogLoader.ts";
import { catalogRead, type CatalogRead } from "./catalogRead.ts";
import {
  resolveCatalog,
  rollBackCatalog,
  restoreBundledCatalog,
  type CatalogBaseline,
  type CatalogStepOffer,
  type StagedCatalogStep,
} from "./catalogStaging.ts";
import {
  parseStagedRecord,
  serializeStagedRecord,
  type CatalogStagedRecord,
} from "./catalogStagedRecord.ts";
import type { CatalogPublicKeySlot } from "./catalogKeys.ts";
import {
  tauriCatalogStore,
  tauriCheckHistoryStore,
  tauriStagedStore,
  type CatalogStagedStore,
  tauriDiscoveryFetcher,
  tauriPointerFetcher,
  tauriReleaseListFetcher,
  type CatalogCheckHistoryStore,
  type CatalogStore,
} from "./catalogRemoteStore.ts";
import {
  migrateLegacyCheckPrefs,
  parseCheckHistory,
  serializeCheckHistory,
  verificationResultForRejection,
  type CatalogCheckHistory,
} from "./catalogCheckHistory.ts";
import {
  CATALOG_PATH_UNAVAILABLE_MESSAGE,
  discoverCatalogUpdate,
  type UpdateDiscoveryDeps,
} from "./catalogUpdateDiscovery.ts";
import {
  runCatalogCommitChain,
  runCatalogDownloadChain,
  type CommitChainResult,
} from "./catalogCatchUp.ts";
import type { DiscoveryFailure } from "./catalogDiscovery.ts";
import type { CatalogBreakingChanges } from "./catalogVerify.ts";

/// The active catalog, resolved once per app run. Resolution prefers
/// a fully re-verified remote snapshot (Phase 5.4.8.3) and falls back
/// to the bundled catalog with its build pins; a catalog that fails
/// its checks loads as null: catalog features stay unavailable and
/// every other part of the app keeps working. Mirrors the GPU-compat
/// store's shape: nothing waits on the load — the snapshot arrives
/// and consumers re-render.
///
/// Phase 5.4.8.4 adds the Settings → About Catalog slice: update
/// checks, activation, rollback and restore. Two Amendment B rules
/// govern it: activation-class actions take effect at the NEXT
/// launch, so they never touch the snapshot/baseline resolved above —
/// they record a pending change for the UI to report; and nothing
/// here verifies anything itself — discovery, the staging pipeline
/// and the resolver remain the only judges.

/* ---------------- check bookkeeping (Amendments D + E) ----------------
 * UI bookkeeping only, persisted in localStorage: lastAttemptAt
 * drives the 24-hour startup throttle (failed attempts count, so a
 * broken network cannot cause a retry every launch);
 * lastSuccessfulCheckAt is what the section displays. Neither value
 * ever influences a catalog trust or activation decision. */

const CHECK_PREFS_KEY = "nexora-catalog-check";
export const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface CatalogCheckPrefs {
  lastAttemptAt: number | null;
  lastSuccessfulCheckAt: number | null;
}

interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): KeyValueStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readCheckPrefs(
  storage: KeyValueStorage | null = browserStorage(),
): CatalogCheckPrefs {
  const empty: CatalogCheckPrefs = { lastAttemptAt: null, lastSuccessfulCheckAt: null };
  if (!storage) return empty;
  try {
    const raw = storage.getItem(CHECK_PREFS_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const num = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
    return {
      lastAttemptAt: num(parsed.lastAttemptAt),
      lastSuccessfulCheckAt: num(parsed.lastSuccessfulCheckAt),
    };
  } catch {
    return empty;
  }
}

export function writeCheckPrefs(
  prefs: CatalogCheckPrefs,
  storage: KeyValueStorage | null = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(CHECK_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* bookkeeping must never break a check */
  }
}

export function shouldAutoCheck(now: number, prefs: CatalogCheckPrefs): boolean {
  return prefs.lastAttemptAt === null || now - prefs.lastAttemptAt >= AUTO_CHECK_INTERVAL_MS;
}

export type CatalogCheckState =
  | "never"
  | "checking"
  | "no-update"
  | "available"
  | "failed"
  /** v2.3.0 Stage 1: discovery succeeded but no verified update
   *  path from the active catalog could be established. A distinct
   *  state — not a failure — carrying the ruled user-facing
   *  sentence in checkReason. */
  | "path-unavailable";

/** Check/activation inputs, injectable for tests. Production passes
 *  nothing: the Tauri store and the native discovery transports. */
export interface CatalogCheckDeps {
  store?: CatalogStore | null;
  discovery?: UpdateDiscoveryDeps;
  historyStore?: CatalogCheckHistoryStore | null;
  /** The durable staged-record transport (Stage 6C), injectable
   *  for tests; production uses the native staged store. */
  stagedStore?: CatalogStagedStore | null;
  /** Test-only key slots; production always uses the shipped
   *  production slots. */
  slots?: readonly CatalogPublicKeySlot[];
}

/** The native check-history record, loaded once per session
 *  (v2.3.0 Stage 1). Bookkeeping only — see catalogCheckHistory. */
let checkHistoryCache: CatalogCheckHistory | null = null;

async function ensureCheckHistory(deps?: CatalogCheckDeps): Promise<CatalogCheckHistory> {
  if (checkHistoryCache !== null) return checkHistoryCache;
  const hs = deps?.historyStore !== undefined ? deps.historyStore : tauriCheckHistoryStore();
  let native: CatalogCheckHistory | null = null;
  if (hs !== null) {
    try {
      const bytes = await hs.readCheckHistory();
      if (bytes !== null) native = parseCheckHistory(bytes);
    } catch {
      native = null;
    }
  }
  if (
    native !== null &&
    (native.lastAttemptAt !== null || native.lastSuccessfulCheckAt !== null || native.lastOutcome !== null)
  ) {
    checkHistoryCache = native;
    return native;
  }
  // No usable native record: migrate the legacy localStorage
  // prefs (valid timestamps only, nothing fabricated) and persist
  // the migrated record as the native one.
  const migrated = migrateLegacyCheckPrefs(readCheckPrefs());
  checkHistoryCache = migrated;
  if (hs !== null) {
    try {
      await hs.writeCheckHistory(serializeCheckHistory(migrated));
    } catch {
      /* bookkeeping must never break a check */
    }
  }
  return migrated;
}

async function persistCheckHistory(
  next: CatalogCheckHistory,
  deps?: CatalogCheckDeps,
): Promise<void> {
  checkHistoryCache = next;
  const hs = deps?.historyStore !== undefined ? deps.historyStore : tauriCheckHistoryStore();
  if (hs !== null) {
    try {
      await hs.writeCheckHistory(serializeCheckHistory(next));
    } catch {
      /* bookkeeping must never break a check */
    }
  }
  // Mirror the two legacy timestamps, so a downgrade to the
  // localStorage era keeps its bookkeeping. The native record is
  // authoritative whenever it exists; this flows one way only.
  writeCheckPrefs({
    lastAttemptAt: next.lastAttemptAt,
    lastSuccessfulCheckAt: next.lastSuccessfulCheckAt,
  });
}

function productionDiscoveryDeps(): UpdateDiscoveryDeps | null {
  const fetchPointer = tauriPointerFetcher();
  const fetchApiLatest = tauriDiscoveryFetcher();
  const fetchReleaseList = tauriReleaseListFetcher();
  if (fetchPointer === null || fetchApiLatest === null || fetchReleaseList === null) {
    return null;
  }
  return { fetchPointer, fetchApiLatest, fetchReleaseList };
}

/* ------------------------------- store ------------------------------- */

export interface CatalogPendingChange {
  kind: "activated" | "rolled-back" | "restored";
  releaseId: string | null;
}

export interface CatalogConfirmation {
  releaseId: string;
  releaseSequence: number;
  breakingChanges: CatalogBreakingChanges;
}

/** Resolution inputs for load(), injectable for tests. Production
 *  passes nothing: the Tauri store (null outside the app) and the
 *  resolver's own bundled loader. */
export interface CatalogLoadDeps {
  store?: CatalogStore | null;
  loadBundled?: () => Promise<CatalogLoadResult>;
  stagedStore?: CatalogStagedStore | null;
}

type State = {
  snapshot: CatalogSnapshot | null;
  baseline: CatalogBaseline | null;
  source: "remote" | "bundled" | "none" | null;
  loaded: boolean;
  loading: boolean;
  /** Why resolution produced no catalog, when it did (Phase
   *  5.4.8.6 fix): the resolver's own error, kept so the Catalog
   *  section can show it instead of silent ellipses. Null when a
   *  catalog resolved — and before the first load. */
  loadError: string | null;
  load: (deps?: CatalogLoadDeps) => Promise<void>;

  checkState: CatalogCheckState;
  /** The activation pipeline's presentation phase (v2.3.0
   *  Stage 1): drives the Downloading / Verifying / Update ready /
   *  Verification failed status states. */
  activationPhase:
    | "idle"
    | "downloading"
    | "verifying"
    | "staged"
    | "ready"
    | "verification-failed";
  /** Stage 6C: a downloaded-and-verified chain waiting for the
   *  user's activation approval. The active catalog is unchanged
   *  while this is set; approval commits it, and the commit takes
   *  effect at the next launch (pendingChange). */
  stagedUpdate: {
    releaseId: string;
    releaseSequence: number;
    stepCount: number;
    /** The first removal-bearing step awaiting its separate
     *  confirmation, when the staged chain contains one. */
    removalReleaseId: string | null;
  } | null;
  checkReason: string | null;
  /** The classified failure behind a "failed" check (v2.3.0
   *  Stage 1): drives the Temporarily rate limited / Network
   *  unavailable / Verification failed presentation. */
  checkFailureKind: DiscoveryFailure["kind"] | null;
  checkRetryAfterMs: number | null;
  offerReleaseId: string | null;
  lastSuccessfulCheckAt: number | null;
  confirmation: CatalogConfirmation | null;
  pendingChange: CatalogPendingChange | null;
  actionError: string | null;
  checkNow: (deps?: CatalogCheckDeps) => Promise<void>;
  activateUpdate: (deps?: CatalogCheckDeps) => Promise<void>;
  confirmUpdate: (deps?: CatalogCheckDeps) => Promise<void>;
  /** Decline the removal confirmation for now: close the dialog,
   *  keep the staged chain and its record; Discard is separate. */
  cancelConfirmation: () => void;
  /** Decline the staged update entirely: discard the staged
   *  chain and its record; the active catalog is unchanged. */
  discardStaged: (deps?: CatalogCheckDeps) => Promise<void>;
  rollBack: () => Promise<void>;
  restoreBundled: () => Promise<void>;
};

/** The discovered catch-up chain behind offerReleaseId, kept in
 *  memory only (never persisted, never trusted beyond the
 *  pipeline). nextIndex/baseline advance as steps apply, so a
 *  removal-bearing step's confirmation resumes exactly where the
 *  chain stopped. */
interface PendingChain {
  steps: CatalogStepOffer[];
  nextIndex: number;
  baseline: CatalogBaseline;
  latestReleaseId: string;
}

let pendingChain: PendingChain | null = null;

/** Stage 6C: the downloaded-and-verified chain awaiting approval.
 *  nextIndex/baseline advance as commit steps apply, mirroring
 *  PendingChain; the durable record mirrors the REMAINING steps
 *  against the applied baseline, so a restart mid-chain restores
 *  exactly what is still awaiting approval. */
interface StagedChain {
  steps: StagedCatalogStep[];
  nextIndex: number;
  baseline: CatalogBaseline;
}

let stagedChain: StagedChain | null = null;

function stagedStoreFor(deps?: CatalogCheckDeps): CatalogStagedStore | null {
  return deps?.stagedStore !== undefined ? deps.stagedStore : tauriStagedStore();
}

function stagedSummary(chain: StagedChain): State["stagedUpdate"] {
  const remaining = chain.steps.slice(chain.nextIndex);
  if (remaining.length === 0) return null;
  const latest = remaining[remaining.length - 1];
  const removal = remaining.find((s) => s.releaseType === "removal-bearing");
  return {
    releaseId: latest.releaseId,
    releaseSequence: latest.releaseSequence,
    stepCount: remaining.length,
    removalReleaseId: removal ? removal.releaseId : null,
  };
}

/** Persist the staged chain's remaining steps. Bookkeeping only:
 *  a failed write leaves the in-memory staged state standing for
 *  this session; the next launch simply finds no record. */
async function persistStagedRecord(deps?: CatalogCheckDeps): Promise<void> {
  const ss = stagedStoreFor(deps);
  if (ss === null || stagedChain === null) return;
  const record: CatalogStagedRecord = {
    version: 1,
    baseline: stagedChain.baseline,
    steps: stagedChain.steps.slice(stagedChain.nextIndex),
    stagedAt: Date.now(),
  };
  try {
    await ss.writeStagedRecord(serializeStagedRecord(record));
  } catch {
    /* bookkeeping must never break the pipeline */
  }
}

async function clearStagedRecord(deps?: CatalogCheckDeps): Promise<void> {
  const ss = stagedStoreFor(deps);
  if (ss === null) return;
  try {
    await ss.clearStagedRecord();
  } catch {
    /* bookkeeping must never break the pipeline */
  }
}

/** Discard the staged chain (remaining steps) and its record.
 *  The active catalog is never touched. */
async function discardStagedChain(
  store: CatalogStore | null,
  deps?: CatalogCheckDeps,
): Promise<void> {
  const chain = stagedChain;
  stagedChain = null;
  if (chain !== null && store !== null) {
    for (const step of chain.steps.slice(chain.nextIndex)) {
      try {
        await store.discard("staging", step.releaseId);
      } catch {
        // Best-effort; leftover staging is never read.
      }
    }
  }
  await clearStagedRecord(deps);
}

/** Concurrent-check deduplication (v2.3.0 Stage 1): one in-flight
 *  check at a time; every caller shares its promise. */
let checkInFlight: Promise<void> | null = null;

/** Record a commit run's verification outcome in the native
 *  check history: "verified" on activation, or the sanitized
 *  class of a verification rejection. */
async function recordVerificationOutcome(
  result: Exclude<CommitChainResult, { status: "confirmation-required" }>,
  deps?: CatalogCheckDeps,
): Promise<void> {
  const vr =
    result.status === "activated"
      ? ("verified" as const)
      : result.status === "failed"
        ? verificationResultForRejection(result.reason)
        : null;
  if (vr === null) return;
  const history = await ensureCheckHistory(deps);
  await persistCheckHistory({ ...history, lastVerificationResult: vr }, deps);
}

/** Fold a commit run's outcome into the check slice (Stage 6C).
 *  Steps applied before stopping are reported as a pending
 *  change — they DID activate for the next launch. The
 *  confirmation-required outcome is handled by the callers. */
async function applyCommitOutcome(
  result: Exclude<CommitChainResult, { status: "confirmation-required" }>,
  set: (partial: Partial<State>) => void,
  get: () => State,
  verificationFailed: boolean,
  deps?: CatalogCheckDeps,
): Promise<void> {
  if (result.status === "activated") {
    stagedChain = null;
    pendingChain = null;
    await clearStagedRecord(deps);
    set({
      pendingChange: { kind: "activated", releaseId: result.releaseId },
      offerReleaseId: null,
      confirmation: null,
      stagedUpdate: null,
      activationPhase: "ready",
    });
    return;
  }
  const sessionSequence = get().baseline?.releaseSequence ?? null;
  const appliedChange =
    result.appliedBaseline.releaseSequence !== sessionSequence
      ? {
          pendingChange: {
            kind: "activated" as const,
            releaseId: result.appliedBaseline.releaseId,
          },
        }
      : {};
  // The commit failed: the staged remainder was judged at commit
  // and refused (or the pointer commit failed). The staged chain
  // is void — a fresh check re-discovers and re-downloads.
  const store: CatalogStore | null =
    deps?.store !== undefined ? deps.store : tauriCatalogStore();
  await discardStagedChain(store, deps);
  pendingChain = null;
  set({
    ...appliedChange,
    actionError: result.reason,
    offerReleaseId: null,
    confirmation: null,
    stagedUpdate: null,
    activationPhase: verificationFailed ? "verification-failed" : "idle",
  });
}

/** Background download of a discovered chain (Stage 6C): stages
 *  and verifies every step while the active catalog stays
 *  untouched, then presents the chain as READY for approval.
 *  Downloading is not activation; nothing here moves the
 *  pointer. A superseded staged chain is discarded first; a
 *  chain already staged at the same latest release is kept
 *  as-is (no re-download). */
async function downloadDiscoveredChain(
  chain: PendingChain,
  set: (partial: Partial<State>) => void,
  deps?: CatalogCheckDeps,
): Promise<void> {
  const store: CatalogStore | null =
    deps?.store !== undefined ? deps.store : tauriCatalogStore();
  if (store === null) return;
  if (
    stagedChain !== null &&
    stagedSummary(stagedChain)?.releaseId === chain.latestReleaseId &&
    stagedChain.baseline.releaseSequence === chain.baseline.releaseSequence
  ) {
    set({ activationPhase: "staged", stagedUpdate: stagedSummary(stagedChain) });
    return;
  }
  await discardStagedChain(store, deps);
  set({ activationPhase: "downloading", stagedUpdate: null });
  const result = await runCatalogDownloadChain(chain.steps, chain.baseline, {
    store,
    slots: deps?.slots,
    onPhase: (phase) => set({ activationPhase: phase }),
  });
  if (result.status === "staged") {
    stagedChain = { steps: result.steps, nextIndex: 0, baseline: chain.baseline };
    await persistStagedRecord(deps);
    set({ activationPhase: "staged", stagedUpdate: stagedSummary(stagedChain) });
    return;
  }
  if (result.status === "path-unavailable") {
    pendingChain = null;
    set({
      checkState: "path-unavailable",
      checkReason: CATALOG_PATH_UNAVAILABLE_MESSAGE,
      offerReleaseId: null,
      activationPhase: "idle",
    });
    return;
  }
  // Download/verification failed: the offer stands for a retry,
  // the active catalog is exactly as it was.
  set({
    actionError: result.reason,
    activationPhase:
      verificationResultForRejection(result.reason) !== null ? "verification-failed" : "idle",
  });
}

export const useCatalogStore = create<State>((set, get) => ({
  snapshot: null,
  baseline: null,
  source: null,
  loaded: false,
  loading: false,
  loadError: null,

  load: async (deps?: CatalogLoadDeps) => {
    if (get().loading || get().loaded) return;
    set({ loading: true });
    try {
      const resolved = await resolveCatalog({
        store: deps?.store !== undefined ? deps.store : tauriCatalogStore(),
        loadBundled: deps?.loadBundled,
      });
      set({
        snapshot: resolved.result.ok ? resolved.result.snapshot : null,
        baseline: resolved.baseline,
        source: resolved.source,
        loadError: resolved.result.ok ? null : resolved.result.error,
        loaded: true,
      });
    } catch (e) {
      set({
        snapshot: null,
        baseline: null,
        source: "none",
        loadError: e instanceof Error ? e.message : String(e),
        loaded: true,
      });
    } finally {
      set({ loading: false });
    }
    // Stage 6C: restore a staged-but-unapproved chain across the
    // restart. The record is bookkeeping only — it re-presents
    // the chain for approval; commit re-verifies every staged
    // byte. A record whose baseline no longer matches the
    // resolved active catalog (activated meanwhile, rolled back,
    // restored) or whose staging is gone is discarded, never
    // presented.
    {
      const store: CatalogStore | null =
        deps?.store !== undefined ? deps.store : tauriCatalogStore();
      const ss = deps?.stagedStore !== undefined ? deps.stagedStore : tauriStagedStore();
      const baseline = get().baseline;
      if (store !== null && ss !== null && baseline !== null) {
        try {
          const bytes = await ss.readStagedRecord();
          const record = bytes !== null ? parseStagedRecord(bytes) : null;
          if (record !== null) {
            const matchesBaseline =
              record.baseline.releaseId === baseline.releaseId &&
              record.baseline.releaseSequence === baseline.releaseSequence;
            let stagingPresent = matchesBaseline;
            if (stagingPresent) {
              for (const step of record.steps) {
                try {
                  await store.readFile("staging", step.releaseId, "catalog-manifest.json");
                } catch {
                  stagingPresent = false;
                  break;
                }
              }
            }
            if (stagingPresent) {
              stagedChain = { steps: record.steps, nextIndex: 0, baseline: record.baseline };
              pendingChain = {
                steps: record.steps.map((s) => s.offer),
                nextIndex: 0,
                baseline: record.baseline,
                latestReleaseId: record.steps[record.steps.length - 1].releaseId,
              };
              set({
                checkState: "available",
                activationPhase: "staged",
                stagedUpdate: stagedSummary(stagedChain),
                offerReleaseId: record.steps[record.steps.length - 1].releaseId,
              });
            } else {
              stagedChain = {
                steps: record.steps,
                nextIndex: 0,
                baseline: record.baseline,
              };
              await discardStagedChain(store, { stagedStore: ss });
            }
          }
        } catch {
          /* a staged record must never break launch resolution */
        }
      }
    }
    // Startup check, throttled to one attempt per 24 hours
    // (Amendment D). Silent: the outcome lands in the check slice
    // and is visible in Settings → About Catalog; nothing pops up.
    // The throttle reads the native check-history record (v2.3.0
    // Stage 1), migrated from the legacy prefs on first use.
    const store = tauriCatalogStore();
    if (store !== null) {
      const history = await ensureCheckHistory();
      if (shouldAutoCheck(Date.now(), history)) {
        void get().checkNow();
      }
    }
  },

  checkState: "never",
  activationPhase: "idle",
  stagedUpdate: null,
  checkReason: null,
  checkFailureKind: null,
  checkRetryAfterMs: null,
  offerReleaseId: null,
  lastSuccessfulCheckAt: readCheckPrefs().lastSuccessfulCheckAt,
  confirmation: null,
  pendingChange: null,
  actionError: null,

  checkNow: async (deps?: CatalogCheckDeps) => {
    if (checkInFlight !== null) return checkInFlight;
    const run = (async () => {
      const store: CatalogStore | null =
        deps?.store !== undefined ? deps.store : tauriCatalogStore();
      if (store === null || get().pendingChange !== null) return;
      const discovery = deps?.discovery ?? productionDiscoveryDeps();
      if (discovery === null) return;
      const baseline = get().baseline;
      const history = await ensureCheckHistory(deps);
      const attemptAt = Date.now();
      await persistCheckHistory({ ...history, lastAttemptAt: attemptAt }, deps);
      set({ checkState: "checking", checkReason: null, checkFailureKind: null, checkRetryAfterMs: null, actionError: null, activationPhase: "idle" });
      // Discovery orchestration (v2.3.0 Stage 1): pointer first
      // (Pages, then the raw mirror), the API as one bounded
      // fallback — all over the native transports; the webview
      // fetch is CSP-blocked in the installed app and is never a
      // discovery path.
      const outcome = await discoverCatalogUpdate(
        baseline !== null
          ? { releaseId: baseline.releaseId, releaseSequence: baseline.releaseSequence }
          : null,
        discovery,
      );
      if (outcome.status === "failed") {
        // A failed check (offline, rate-limited) never destroys a
        // staged chain: it stays ready for approval, and the
        // failure is recorded in history only.
        if (stagedChain === null) pendingChain = null;
        await persistCheckHistory(
          {
            ...history,
            lastAttemptAt: attemptAt,
            lastOutcome: "failed",
            retryAfterAt:
              outcome.failure.kind === "rate-limited" && outcome.failure.retryAfterMs !== null
                ? attemptAt + outcome.failure.retryAfterMs
                : null,
            discoverySource: outcome.source,
          },
          deps,
        );
        if (stagedChain !== null) {
          set({
            checkState: "available",
            activationPhase: "staged",
            stagedUpdate: stagedSummary(stagedChain),
            offerReleaseId: stagedSummary(stagedChain)?.releaseId ?? null,
          });
        } else {
          set({
            checkState: "failed",
            checkReason: outcome.failure.reason,
            checkFailureKind: outcome.failure.kind,
            checkRetryAfterMs: outcome.failure.retryAfterMs,
            offerReleaseId: null,
          });
        }
        return;
      }
      // Every non-failure outcome means the check itself completed.
      await persistCheckHistory(
        {
          ...history,
          lastAttemptAt: attemptAt,
          lastSuccessfulCheckAt: attemptAt,
          lastOutcome:
            outcome.status === "up-to-date"
              ? "up-to-date"
              : outcome.status === "path-unavailable"
                ? "path-unavailable"
                : "update-available",
          retryAfterAt: null,
          discoverySource: outcome.source,
        },
        deps,
      );
      if (outcome.status === "up-to-date") {
        pendingChain = null;
        // The pointer no longer offers anything ahead of the
        // active catalog: a staged chain is withdrawn and must
        // not remain approvable.
        if (stagedChain !== null) await discardStagedChain(store, deps);
        set({
          checkState: "no-update",
          checkReason: null,
          offerReleaseId: null,
          stagedUpdate: null,
          activationPhase: "idle",
          lastSuccessfulCheckAt: attemptAt,
        });
        return;
      }
      if (outcome.status === "path-unavailable") {
        // Like a failed check, this never strands a staged chain:
        // it was verified against this baseline when staged and
        // commit re-verifies it.
        if (stagedChain !== null) {
          set({
            checkState: "available",
            activationPhase: "staged",
            stagedUpdate: stagedSummary(stagedChain),
            offerReleaseId: stagedSummary(stagedChain)?.releaseId ?? null,
            lastSuccessfulCheckAt: attemptAt,
          });
          return;
        }
        pendingChain = null;
        set({
          checkState: "path-unavailable",
          checkReason: CATALOG_PATH_UNAVAILABLE_MESSAGE,
          offerReleaseId: null,
          lastSuccessfulCheckAt: attemptAt,
        });
        return;
      }
      // A chain: activation still needs the baseline the chain was
      // planned against; without one (no catalog resolved at all)
      // there is nothing sound to advance from.
      pendingChain =
        baseline !== null
          ? {
              steps: outcome.steps,
              nextIndex: 0,
              baseline,
              latestReleaseId: outcome.latestReleaseId,
            }
          : null;
      set({
        checkState: "available",
        checkReason: null,
        offerReleaseId: outcome.latestReleaseId,
        lastSuccessfulCheckAt: attemptAt,
      });
      // Stage 6C download-first: discovery starts the background
      // download + verification immediately. The chain lands
      // STAGED/READY; the active catalog is unchanged until the
      // user separately approves activation.
      if (pendingChain !== null) {
        await downloadDiscoveredChain(pendingChain, set, deps);
      }
    })();
    checkInFlight = run;
    try {
      await run;
    } finally {
      if (checkInFlight === run) checkInFlight = null;
    }
  },

  activateUpdate: async (deps?: CatalogCheckDeps) => {
    const store: CatalogStore | null =
      deps?.store !== undefined ? deps.store : tauriCatalogStore();
    if (store === null) return;
    if (get().pendingChange !== null) return;
    // Approval acts only on a staged, verified chain (Stage 6C).
    // With nothing staged, this action is the download retry: it
    // stages the discovered chain and stops at READY — approval
    // remains a separate, explicit tap.
    if (stagedChain === null) {
      if (pendingChain === null) return;
      set({ actionError: null });
      await downloadDiscoveredChain(pendingChain, set, deps);
      return;
    }
    const chain = stagedChain;
    set({ actionError: null, activationPhase: "verifying" });
    const result = await runCatalogCommitChain(chain.steps.slice(chain.nextIndex), chain.baseline, {
      store,
      slots: deps?.slots,
      onPhase: (phase) => set({ activationPhase: phase }),
    });
    if (result.status === "confirmation-required") {
      // A removal-bearing step stops the commit for its own
      // authenticated confirmation; steps before it stay applied,
      // the remainder stays staged (record updated to match).
      stagedChain = {
        ...chain,
        nextIndex: chain.nextIndex + result.stepIndex,
        baseline: result.appliedBaseline,
      };
      await persistStagedRecord(deps);
      set({
        confirmation: {
          releaseId: result.releaseId,
          releaseSequence: result.releaseSequence,
          breakingChanges: result.breakingChanges,
        },
        activationPhase: "staged",
        stagedUpdate: stagedSummary(stagedChain),
        ...(result.appliedBaseline.releaseSequence !== chain.baseline.releaseSequence
          ? {
              pendingChange: {
                kind: "activated" as const,
                releaseId: result.appliedBaseline.releaseId,
              },
            }
          : {}),
      });
      return;
    }
    await recordVerificationOutcome(result, deps);
    await applyCommitOutcome(
      result,
      set,
      get,
      result.status === "failed" && verificationResultForRejection(result.reason) !== null,
      deps,
    );
  },

  confirmUpdate: async (deps?: CatalogCheckDeps) => {
    const store: CatalogStore | null =
      deps?.store !== undefined ? deps.store : tauriCatalogStore();
    const chain = stagedChain;
    const confirmation = get().confirmation;
    if (store === null || chain === null || confirmation === null) return;
    set({ actionError: null, activationPhase: "verifying" });
    const result = await runCatalogCommitChain(chain.steps.slice(chain.nextIndex), chain.baseline, {
      store,
      slots: deps?.slots,
      onPhase: (phase) => set({ activationPhase: phase }),
      confirmedBreakingChanges: confirmation.breakingChanges,
    });
    if (result.status === "confirmation-required") {
      // A later step needs its own confirmation (or the confirmed
      // step's lists changed): the new authenticated lists replace
      // the old ones and need a fresh decision.
      stagedChain = {
        ...chain,
        nextIndex: chain.nextIndex + result.stepIndex,
        baseline: result.appliedBaseline,
      };
      await persistStagedRecord(deps);
      set({
        confirmation: {
          releaseId: result.releaseId,
          releaseSequence: result.releaseSequence,
          breakingChanges: result.breakingChanges,
        },
        actionError: "review the removal lists before confirming",
        activationPhase: "staged",
        stagedUpdate: stagedSummary(stagedChain),
        ...(result.appliedBaseline.releaseSequence !== chain.baseline.releaseSequence
          ? {
              pendingChange: {
                kind: "activated" as const,
                releaseId: result.appliedBaseline.releaseId,
              },
            }
          : {}),
      });
      return;
    }
    await recordVerificationOutcome(result, deps);
    await applyCommitOutcome(
      result,
      set,
      get,
      result.status === "failed" && verificationResultForRejection(result.reason) !== null,
      deps,
    );
  },

  cancelConfirmation: () => {
    // Cancel on the removal confirmation declines for now only:
    // the dialog closes, the active catalog is unchanged, and the
    // staged chain, its record and the offer all stay — the card
    // returns to staged-ready, Activate re-presents the same
    // confirmation, and Discard remains the separate explicit
    // action that drops staging. Steps already applied stay
    // applied (their pendingChange, when set, still stands).
    if (get().confirmation === null) return;
    set({
      confirmation: null,
      actionError: null,
      activationPhase: "staged",
    });
  },

  discardStaged: async (deps?: CatalogCheckDeps) => {
    // Declining activation: the staged chain and its record are
    // discarded; the active catalog is unchanged.
    const store: CatalogStore | null =
      deps?.store !== undefined ? deps.store : tauriCatalogStore();
    await discardStagedChain(store, deps);
    pendingChain = null;
    set({
      stagedUpdate: null,
      offerReleaseId: null,
      confirmation: null,
      actionError: null,
      activationPhase: "idle",
      ...(get().pendingChange === null ? { checkState: "no-update" as const } : {}),
    });
  },

  rollBack: async () => {
    const store = tauriCatalogStore();
    if (store === null || get().pendingChange !== null) return;
    set({ actionError: null });
    const result = await rollBackCatalog({ store });
    if (result.status === "rolled-back") {
      // The baseline is changing: any staged chain planned
      // against the old one is void.
      await discardStagedChain(store);
      pendingChain = null;
      set({
        pendingChange: { kind: "rolled-back", releaseId: result.releaseId },
        stagedUpdate: null,
        offerReleaseId: null,
        activationPhase: "idle",
      });
    } else {
      set({ actionError: result.reason });
    }
  },

  restoreBundled: async () => {
    const store = tauriCatalogStore();
    if (store === null || get().pendingChange !== null) return;
    set({ actionError: null });
    const result = await restoreBundledCatalog({ store });
    if (result.status === "restored") {
      await discardStagedChain(store);
      pendingChain = null;
      set({
        pendingChange: { kind: "restored", releaseId: null },
        stagedUpdate: null,
        offerReleaseId: null,
        activationPhase: "idle",
      });
    } else {
      set({ actionError: result.reason });
    }
  },
}));

/** The active snapshot for a component: triggers the one-time load and
 *  returns the snapshot once it lands (null until then, and null when
 *  the catalog failed validation). */
export function useBundledCatalog(): CatalogSnapshot | null {
  const snapshot = useCatalogStore((s) => s.snapshot);
  const load = useCatalogStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return snapshot;
}

/** The CatalogRead facade over the active snapshot (v2.3.0
 *  Stage 2A): the single read interface catalog consumers use.
 *  Null exactly when useBundledCatalog is null; the facade is
 *  rebuilt only when the resolved snapshot changes, so every read
 *  a consumer makes in a session resolves from the one release the
 *  resolver settled on — rollback and fallback included, since
 *  they decide which snapshot that is. */
export function useCatalogRead(): CatalogRead | null {
  const snapshot = useBundledCatalog();
  return useMemo(() => (snapshot === null ? null : catalogRead(snapshot)), [snapshot]);
}
