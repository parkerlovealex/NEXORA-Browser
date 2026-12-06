import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_CHECK_INTERVAL_MS,
  mapDiscoveryToCheck,
  readCheckPrefs,
  shouldAutoCheck,
  useCatalogStore,
  writeCheckPrefs,
} from "./catalogStore.ts";
import type { CatalogDiscoveryResult } from "./catalogDiscovery.ts";
import type { CatalogLoadResult } from "./catalogLoader.ts";
import type { CatalogStore } from "./catalogRemoteStore.ts";

/** Phase 5.4.8.4 store-slice logic: check bookkeeping (Amendment D),
 *  the startup throttle, and the discovery-outcome mapping
 *  (Amendments C + E). Pure functions only — the store actions
 *  themselves delegate to the pipeline, which has its own suite. */

class MemStorage {
  map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
}

test("check prefs round-trip, and corrupt stored values read as never-checked", () => {
  const s = new MemStorage();
  assert.deepEqual(readCheckPrefs(s), { lastAttemptAt: null, lastSuccessfulCheckAt: null });
  writeCheckPrefs({ lastAttemptAt: 1000, lastSuccessfulCheckAt: 900 }, s);
  assert.deepEqual(readCheckPrefs(s), { lastAttemptAt: 1000, lastSuccessfulCheckAt: 900 });
  s.map.set("nexora-catalog-check", "{not json");
  assert.deepEqual(readCheckPrefs(s), { lastAttemptAt: null, lastSuccessfulCheckAt: null });
  s.map.set("nexora-catalog-check", JSON.stringify({ lastAttemptAt: "soon", lastSuccessfulCheckAt: -5 }));
  assert.deepEqual(readCheckPrefs(s), { lastAttemptAt: null, lastSuccessfulCheckAt: null });
  assert.deepEqual(readCheckPrefs(null), { lastAttemptAt: null, lastSuccessfulCheckAt: null });
});

test("the startup throttle is driven by the last ATTEMPT, success or failure (Amendment D)", () => {
  const now = 10 * AUTO_CHECK_INTERVAL_MS;
  assert.equal(shouldAutoCheck(now, { lastAttemptAt: null, lastSuccessfulCheckAt: null }), true);
  assert.equal(shouldAutoCheck(now, { lastAttemptAt: now - 1000, lastSuccessfulCheckAt: null }), false);
  assert.equal(
    shouldAutoCheck(now, { lastAttemptAt: now - AUTO_CHECK_INTERVAL_MS, lastSuccessfulCheckAt: null }),
    true,
  );
  assert.equal(
    shouldAutoCheck(now, { lastAttemptAt: now - AUTO_CHECK_INTERVAL_MS - 1, lastSuccessfulCheckAt: now }),
    true,
  );
});

const offer = (id: string): CatalogDiscoveryResult => ({
  status: "offer",
  releaseTag: `catalog-${id}`,
  catalogReleaseId: id,
  assets: {
    manifest: {
      name: "catalog-manifest.json",
      sizeBytes: 100,
      downloadUrl: `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${id}/catalog-manifest.json`,
      digest: null,
    },
    signature: {
      name: "catalog-manifest.sig",
      sizeBytes: 100,
      downloadUrl: `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${id}/catalog-manifest.sig`,
      digest: null,
    },
  },
});

test("discovery mapping: a different candidate ID is 'available' — ID only, no inferred sequence (Amendment C)", () => {
  const m = mapDiscoveryToCheck(offer("2026.12.15.1"), "2026.11.28.3");
  assert.equal(m.state, "available");
  assert.equal(m.offer?.catalogReleaseId, "2026.12.15.1");
});

test("discovery mapping: the active release itself is 'no-update'", () => {
  const m = mapDiscoveryToCheck(offer("2026.11.28.3"), "2026.11.28.3");
  assert.equal(m.state, "no-update");
  assert.equal(m.offer, null);
});

const noneResult = (reason: string): CatalogDiscoveryResult => ({
  status: "none",
  reason,
  failure: { kind: "validation", reason, retryAfterMs: null },
});

test("discovery mapping: 'none' splits into no-update vs failed by reason (Amendment E)", () => {
  const noRelease = mapDiscoveryToCheck(noneResult("latest release is not a catalog release"), "2026.11.28.3");
  assert.equal(noRelease.state, "no-update");
  const draft = mapDiscoveryToCheck(noneResult("latest release is a draft or prerelease"), "2026.11.28.3");
  assert.equal(draft.state, "no-update");
  const failed = mapDiscoveryToCheck(noneResult("discovery request failed"), "2026.11.28.3");
  assert.equal(failed.state, "failed");
  assert.equal(failed.reason, "discovery request failed");
  const malformed = mapDiscoveryToCheck(
    noneResult("catalog release does not carry exactly the expected assets"),
    "2026.11.28.3",
  );
  assert.equal(malformed.state, "failed");
});

/* ------- load(): baseline establishment and error surfacing -------
 * Phase 5.4.8.6: the two ways the Catalog section used to sit on
 * silent ellipses forever — resolution never surfacing WHY it
 * produced no catalog, and a broken remote store taking the
 * bundled baseline down with it. load() takes its resolver inputs
 * as injectable deps precisely so these run offline. */

const resetLoadSlice = () =>
  useCatalogStore.setState({
    snapshot: null,
    baseline: null,
    source: null,
    loaded: false,
    loading: false,
    loadError: null,
  });

const throwingStore = (): CatalogStore => {
  const fail = async (): Promise<never> => {
    throw new Error("catalog store unavailable");
  };
  return {
    download: fail,
    downloadGroupedIndex: fail,
    validateGroupedIndex: fail,
    readFile: fail,
    promote: fail,
    commitPointer: fail,
    readPointer: fail,
    discard: fail,
    listSnapshots: fail,
    restoreBundled: fail,
  };
};

const okBundled = async (): Promise<CatalogLoadResult> =>
  // The resolver reads only the identity fields for the baseline;
  // the full snapshot shape is the loader suite's concern.
  ({ ok: true, snapshot: { releaseId: "2026.11.28.3", releaseSequence: 3 } }) as unknown as CatalogLoadResult;

test("load: a failing remote store still yields the bundled baseline (Phase 5.4.8.6)", async () => {
  resetLoadSlice();
  await useCatalogStore.getState().load({ store: throwingStore(), loadBundled: okBundled });
  const s = useCatalogStore.getState();
  assert.equal(s.loaded, true);
  assert.equal(s.source, "bundled");
  assert.deepEqual(s.baseline, { releaseId: "2026.11.28.3", releaseSequence: 3, source: "bundled" });
  assert.equal(s.loadError, null);
});

test("load: a hard resolution failure surfaces its error instead of silent ellipses (Phase 5.4.8.6)", async () => {
  resetLoadSlice();
  const failed = async (): Promise<CatalogLoadResult> => ({
    ok: false,
    error: 'catalog: bundled file "catalog/devices.json" could not be read',
  });
  await useCatalogStore.getState().load({ store: null, loadBundled: failed });
  const s = useCatalogStore.getState();
  assert.equal(s.loaded, true);
  assert.equal(s.baseline, null);
  assert.equal(s.source, "none");
  assert.equal(s.loadError, 'catalog: bundled file "catalog/devices.json" could not be read');
});

test("load: a resolver exception is captured as the load error (Phase 5.4.8.6)", async () => {
  resetLoadSlice();
  const exploding = async (): Promise<CatalogLoadResult> => {
    throw new Error("resolver exploded");
  };
  await useCatalogStore.getState().load({ store: null, loadBundled: exploding });
  const s = useCatalogStore.getState();
  assert.equal(s.loaded, true);
  assert.equal(s.baseline, null);
  assert.equal(s.loadError, "resolver exploded");
});
