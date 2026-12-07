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
} from "./catalogStaging.ts";
import {
  tauriCatalogStore,
  tauriCheckHistoryStore,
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
import { runCatalogCatchUp, type CatchUpResult } from "./catalogCatchUp.ts";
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
  activationPhase: "idle" | "downloading" | "verifying" | "ready" | "verification-failed";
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
  cancelConfirmation: () => void;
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

/** Concurrent-check deduplication (v2.3.0 Stage 1): one in-flight
 *  check at a time; every caller shares its promise. */
let checkInFlight: Promise<void> | null = null;

/** Record a run's verification outcome in the native check
 *  history (v2.3.0 Stage 1): "verified" on activation, or the
 *  sanitized class of a verification rejection. Other outcomes
 *  leave the recorded result standing. */
async function recordVerificationOutcome(
  result: Exclude<CatchUpResult, { status: "confirmation-required" }>,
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

/** Fold a catch-up run's outcome into the check slice (v2.3.0
 *  Stage 1). Steps the run applied before stopping are reported
 *  as a pending change — they DID activate for the next launch —
 *  never silently absorbed. The confirmation-required outcome is
 *  handled by the callers (it differs between first run and
 *  confirmed run) and never reaches here. */
function applyCatchUpOutcome(
  result: Exclude<CatchUpResult, { status: "confirmation-required" }>,
  set: (partial: Partial<State>) => void,
  get: () => State,
  verificationFailed: boolean,
): void {
  if (result.status === "activated") {
    pendingChain = null;
    set({
      pendingChange: { kind: "activated", releaseId: result.releaseId },
      offerReleaseId: null,
      confirmation: null,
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
  pendingChain = null;
  if (result.status === "path-unavailable") {
    set({
      ...appliedChange,
      checkState: "path-unavailable",
      checkReason: CATALOG_PATH_UNAVAILABLE_MESSAGE,
      offerReleaseId: null,
      confirmation: null,
      activationPhase: "idle",
    });
    return;
  }
  set({
    ...appliedChange,
    actionError: result.reason,
    offerReleaseId: null,
    confirmation: null,
    activationPhase: verificationFailed ? "verification-failed" : "idle",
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
        pendingChain = null;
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
        set({
          checkState: "failed",
          checkReason: outcome.failure.reason,
          checkFailureKind: outcome.failure.kind,
          checkRetryAfterMs: outcome.failure.retryAfterMs,
          offerReleaseId: null,
        });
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
        set({
          checkState: "no-update",
          checkReason: null,
          offerReleaseId: null,
          lastSuccessfulCheckAt: attemptAt,
        });
        return;
      }
      if (outcome.status === "path-unavailable") {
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
    const chain = pendingChain;
    if (store === null || chain === null) return;
    if (get().pendingChange !== null) return;
    set({ actionError: null, activationPhase: "downloading" });
    const result = await runCatalogCatchUp(chain.steps.slice(chain.nextIndex), chain.baseline, {
      store,
      onPhase: (phase) => set({ activationPhase: phase }),
    });
    if (result.status === "confirmation-required") {
      // A removal-bearing step stops the chain for its own
      // authenticated confirmation; steps before it stay applied.
      pendingChain = {
        ...chain,
        nextIndex: chain.nextIndex + result.stepIndex,
        baseline: result.appliedBaseline,
      };
      set({
        confirmation: {
          releaseId: result.releaseId,
          releaseSequence: result.releaseSequence,
          breakingChanges: result.breakingChanges,
        },
        activationPhase: "idle",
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
    applyCatchUpOutcome(
      result,
      set,
      get,
      result.status === "failed" && verificationResultForRejection(result.reason) !== null,
    );
  },

  confirmUpdate: async (deps?: CatalogCheckDeps) => {
    const store: CatalogStore | null =
      deps?.store !== undefined ? deps.store : tauriCatalogStore();
    const chain = pendingChain;
    const confirmation = get().confirmation;
    if (store === null || chain === null || confirmation === null) return;
    set({ actionError: null, activationPhase: "downloading" });
    const result = await runCatalogCatchUp(chain.steps.slice(chain.nextIndex), chain.baseline, {
      store,
      onPhase: (phase) => set({ activationPhase: phase }),
      confirmedBreakingChanges: confirmation.breakingChanges,
    });
    if (result.status === "confirmation-required") {
      // A later step needs its own confirmation (or the confirmed
      // step's lists changed): the new authenticated lists replace
      // the old ones and need a fresh decision.
      pendingChain = {
        ...chain,
        nextIndex: chain.nextIndex + result.stepIndex,
        baseline: result.appliedBaseline,
      };
      set({
        confirmation: {
          releaseId: result.releaseId,
          releaseSequence: result.releaseSequence,
          breakingChanges: result.breakingChanges,
        },
        actionError: "review the removal lists before confirming",
        activationPhase: "idle",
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
    applyCatchUpOutcome(
      result,
      set,
      get,
      result.status === "failed" && verificationResultForRejection(result.reason) !== null,
    );
  },

  cancelConfirmation: () => {
    // Declining a removal-bearing step ends the chain: the steps
    // after it never apply. Steps already applied stay applied
    // (their pendingChange, when set, still stands).
    pendingChain = null;
    set({
      confirmation: null,
      actionError: null,
      offerReleaseId: null,
      ...(get().pendingChange === null ? { checkState: "no-update" as const } : {}),
    });
  },

  rollBack: async () => {
    const store = tauriCatalogStore();
    if (store === null || get().pendingChange !== null) return;
    set({ actionError: null });
    const result = await rollBackCatalog({ store });
    if (result.status === "rolled-back") {
      set({ pendingChange: { kind: "rolled-back", releaseId: result.releaseId } });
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
      set({ pendingChange: { kind: "restored", releaseId: null } });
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
