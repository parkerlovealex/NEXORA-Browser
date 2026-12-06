import { useEffect } from "react";
import { create } from "zustand";
import type { CatalogLoadResult, CatalogSnapshot } from "./catalogLoader.ts";
import {
  resolveCatalog,
  rollBackCatalog,
  restoreBundledCatalog,
  stageCatalogUpdate,
  type CatalogBaseline,
  type CatalogStepOffer,
} from "./catalogStaging.ts";
import {
  tauriCatalogStore,
  tauriDiscoveryFetcher,
  type CatalogStore,
} from "./catalogRemoteStore.ts";
import {
  discoverCatalogRelease,
  type CatalogDiscoveryResult,
} from "./catalogDiscovery.ts";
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

export type CatalogCheckState = "never" | "checking" | "no-update" | "available" | "failed";

/** Discovery "none" reasons that mean the check itself succeeded and
 *  there is simply no catalog release to offer (Amendment E). Every
 *  other "none" is a failed check whose reason is kept for
 *  troubleshooting. */
const NO_UPDATE_REASONS = new Set([
  "latest release is not a catalog release",
  "latest release is a draft or prerelease",
]);

export function mapDiscoveryToCheck(
  result: CatalogDiscoveryResult,
  activeReleaseId: string | null,
): { state: CatalogCheckState; offer: CatalogStepOffer | null; reason: string | null } {
  if (result.status === "offer") {
    if (activeReleaseId !== null && result.catalogReleaseId === activeReleaseId) {
      return { state: "no-update", offer: null, reason: null };
    }
    // Amendment C: the offer is a candidate ID only. Its sequence and
    // type are authenticated later, inside the staging pipeline.
    // (v2.3.0 Stage 1: adapted to the step offer — the API path
    // declares no sequence and carries no pointer pre-check.)
    return {
      state: "available",
      offer: {
        releaseTag: result.releaseTag,
        catalogReleaseId: result.catalogReleaseId,
        manifestUrl: result.assets.manifest.downloadUrl,
        signatureUrl: result.assets.signature.downloadUrl,
        declaredSequence: null,
        manifestPrecheck: null,
      },
      reason: null,
    };
  }
  if (NO_UPDATE_REASONS.has(result.reason)) {
    return { state: "no-update", offer: null, reason: null };
  }
  return { state: "failed", offer: null, reason: result.reason };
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
  checkReason: string | null;
  offerReleaseId: string | null;
  lastSuccessfulCheckAt: number | null;
  confirmation: CatalogConfirmation | null;
  pendingChange: CatalogPendingChange | null;
  actionError: string | null;
  checkNow: () => Promise<void>;
  activateUpdate: () => Promise<void>;
  confirmUpdate: () => Promise<void>;
  cancelConfirmation: () => void;
  rollBack: () => Promise<void>;
  restoreBundled: () => Promise<void>;
};

/** The full discovery offer behind offerReleaseId, kept in memory
 *  only (never persisted, never trusted beyond the pipeline). */
let pendingOffer: CatalogStepOffer | null = null;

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
    const store = tauriCatalogStore();
    if (store !== null && shouldAutoCheck(Date.now(), readCheckPrefs())) {
      void get().checkNow();
    }
  },

  checkState: "never",
  checkReason: null,
  offerReleaseId: null,
  lastSuccessfulCheckAt: readCheckPrefs().lastSuccessfulCheckAt,
  confirmation: null,
  pendingChange: null,
  actionError: null,

  checkNow: async () => {
    const store: CatalogStore | null = tauriCatalogStore();
    if (store === null || get().checkState === "checking" || get().pendingChange !== null) return;
    const baseline = get().baseline;
    const prefs = readCheckPrefs();
    const attemptAt = Date.now();
    writeCheckPrefs({ ...prefs, lastAttemptAt: attemptAt });
    set({ checkState: "checking", checkReason: null, actionError: null });
    // Production discovery always takes the native transport
    // (Phase 5.4.8.6 fix): the webview fetch is CSP-blocked in the
    // installed app. The store check above already returned when
    // no Tauri store exists, so the native fetcher is present on
    // every path that reaches here; the throwing stand-in keeps
    // that guarantee structural rather than assumed — discovery
    // has no webview-fetch fallback.
    const fetcher =
      tauriDiscoveryFetcher() ??
      (async () => {
        throw new Error("catalog discovery requires the native transport");
      });
    const result = await discoverCatalogRelease(fetcher);
    const mapped = mapDiscoveryToCheck(result, baseline?.releaseId ?? null);
    if (mapped.state === "failed") {
      set({ checkState: "failed", checkReason: mapped.reason, offerReleaseId: null });
      pendingOffer = null;
      return;
    }
    writeCheckPrefs({ lastAttemptAt: attemptAt, lastSuccessfulCheckAt: attemptAt });
    pendingOffer = mapped.offer;
    set({
      checkState: mapped.state,
      checkReason: null,
      offerReleaseId: mapped.offer?.catalogReleaseId ?? null,
      lastSuccessfulCheckAt: attemptAt,
    });
  },

  activateUpdate: async () => {
    const store = tauriCatalogStore();
    const baseline = get().baseline;
    if (store === null || baseline === null || pendingOffer === null) return;
    if (get().pendingChange !== null) return;
    set({ actionError: null });
    const result = await stageCatalogUpdate(pendingOffer, baseline, { store });
    if (result.status === "activated") {
      pendingOffer = null;
      set({
        pendingChange: { kind: "activated", releaseId: result.releaseId },
        offerReleaseId: null,
        confirmation: null,
      });
    } else if (result.status === "confirmation-required") {
      set({
        confirmation: {
          releaseId: result.releaseId,
          releaseSequence: result.releaseSequence,
          breakingChanges: result.breakingChanges,
        },
      });
    } else {
      pendingOffer = null;
      set({ actionError: result.reason, offerReleaseId: null });
    }
  },

  confirmUpdate: async () => {
    const store = tauriCatalogStore();
    const baseline = get().baseline;
    const confirmation = get().confirmation;
    if (store === null || baseline === null || pendingOffer === null || confirmation === null) return;
    set({ actionError: null });
    const result = await stageCatalogUpdate(pendingOffer, baseline, {
      store,
      confirmedBreakingChanges: confirmation.breakingChanges,
    });
    if (result.status === "activated") {
      pendingOffer = null;
      set({
        pendingChange: { kind: "activated", releaseId: result.releaseId },
        offerReleaseId: null,
        confirmation: null,
      });
    } else if (result.status === "confirmation-required") {
      // The manifest changed between passes; the new authenticated
      // lists replace the old ones and need a fresh decision.
      set({
        confirmation: {
          releaseId: result.releaseId,
          releaseSequence: result.releaseSequence,
          breakingChanges: result.breakingChanges,
        },
        actionError: "the removal lists changed; review the new lists before confirming",
      });
    } else {
      pendingOffer = null;
      set({ actionError: result.reason, confirmation: null, offerReleaseId: null });
    }
  },

  cancelConfirmation: () => set({ confirmation: null, actionError: null }),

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
