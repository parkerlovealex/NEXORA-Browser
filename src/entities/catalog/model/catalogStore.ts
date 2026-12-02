import { useEffect } from "react";
import { create } from "zustand";
import type { CatalogSnapshot } from "./catalogLoader.ts";
import { resolveCatalog, type CatalogBaseline } from "./catalogStaging.ts";
import { tauriCatalogStore } from "./catalogRemoteStore.ts";

/// The active catalog, resolved once per app run. Resolution prefers
/// a fully re-verified remote snapshot (Phase 5.4.8.3) and falls back
/// to the bundled catalog with its build pins; a catalog that fails
/// its checks loads as null: catalog features stay unavailable and
/// every other part of the app keeps working. Mirrors the GPU-compat
/// store's shape: nothing waits on the load — the snapshot arrives
/// and consumers re-render.

type State = {
  snapshot: CatalogSnapshot | null;
  baseline: CatalogBaseline | null;
  source: "remote" | "bundled" | "none" | null;
  loaded: boolean;
  loading: boolean;
  load: () => Promise<void>;
};

export const useCatalogStore = create<State>((set, get) => ({
  snapshot: null,
  baseline: null,
  source: null,
  loaded: false,
  loading: false,

  load: async () => {
    if (get().loading || get().loaded) return;
    set({ loading: true });
    try {
      const resolved = await resolveCatalog({ store: tauriCatalogStore() });
      set({
        snapshot: resolved.result.ok ? resolved.result.snapshot : null,
        baseline: resolved.baseline,
        source: resolved.source,
        loaded: true,
      });
    } catch {
      set({ snapshot: null, baseline: null, source: "none", loaded: true });
    } finally {
      set({ loading: false });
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
