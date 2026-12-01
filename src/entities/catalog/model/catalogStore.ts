import { useEffect } from "react";
import { create } from "zustand";
import { fetchBundledCatalog, type CatalogSnapshot } from "./catalogLoader.ts";

/// The validated bundled catalog, loaded once per app run (Phase 5.4.3.2).
/// Mirrors the GPU-compat store's shape: nothing waits on the load — the
/// snapshot arrives and consumers re-render. A catalog that fails its
/// integrity checks loads as null: catalog features stay unavailable and
/// every other part of the app keeps working.

type State = {
  snapshot: CatalogSnapshot | null;
  loaded: boolean;
  loading: boolean;
  load: () => Promise<void>;
};

export const useCatalogStore = create<State>((set, get) => ({
  snapshot: null,
  loaded: false,
  loading: false,

  load: async () => {
    if (get().loading || get().loaded) return;
    set({ loading: true });
    try {
      const res = await fetchBundledCatalog();
      set({ snapshot: res.ok ? res.snapshot : null, loaded: true });
    } catch {
      set({ snapshot: null, loaded: true });
    } finally {
      set({ loading: false });
    }
  },
}));

/** The bundled snapshot for a component: triggers the one-time load and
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
