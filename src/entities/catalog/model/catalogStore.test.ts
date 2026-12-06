import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_CHECK_INTERVAL_MS,
  readCheckPrefs,
  shouldAutoCheck,
  useCatalogStore,
  writeCheckPrefs,
} from "./catalogStore.ts";
import type { CatalogLoadResult } from "./catalogLoader.ts";
import type { CatalogStore } from "./catalogRemoteStore.ts";
import type { DiscoveryInvokeReply } from "./catalogDiscovery.ts";
import type { UpdateDiscoveryDeps } from "./catalogUpdateDiscovery.ts";

/** Phase 5.4.8.4 store-slice logic: check bookkeeping (Amendment D)
 *  and the startup throttle. v2.3.0 Stage 1 adds the checkNow
 *  outcome mapping over the discovery orchestration (pointer →
 *  mirror → API), exercised here with stub transports and an
 *  injected store; the pipeline itself has its own suite, and the
 *  discovery-outcome semantics (Amendments C + E) are covered by
 *  the catalogUpdateDiscovery suite. */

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

/* ------- checkNow: discovery-outcome mapping (v2.3.0 Stage 1) ------- */

const pointerReply = (sequence: number, releaseId: string): DiscoveryInvokeReply => {
  const pointer = {
    schemaVersion: 1,
    catalogReleaseId: releaseId,
    releaseSequence: sequence,
    releaseTag: `catalog-${releaseId}`,
    publishedAt: new Date().toISOString(),
    manifest: { file: "catalog-manifest.json", sizeBytes: 100, sha256: "a".repeat(64) },
    history: [],
  };
  return {
    status: 200,
    body: Array.from(new TextEncoder().encode(JSON.stringify(pointer))),
    retryAfter: null,
    rateLimitReset: null,
    rateLimitRemaining: null,
  };
};

const reply = (status: number): DiscoveryInvokeReply => ({
  status,
  body: [],
  retryAfter: null,
  rateLimitReset: null,
  rateLimitRemaining: null,
});

const stubDiscovery = (over: Partial<UpdateDiscoveryDeps>): UpdateDiscoveryDeps => ({
  fetchPointer: async () => reply(404),
  fetchApiLatest: async () => {
    throw new Error("no api");
  },
  fetchReleaseList: async () => reply(404),
  ...over,
});

const resetCheckSlice = () =>
  useCatalogStore.setState({
    baseline: { releaseId: "2026.11.28.3", releaseSequence: 3, source: "bundled" },
    checkState: "never",
    checkReason: null,
    checkFailureKind: null,
    checkRetryAfterMs: null,
    offerReleaseId: null,
    confirmation: null,
    pendingChange: null,
    actionError: null,
  });

test("checkNow: a pointer chain lands as 'available' with the latest release id", async () => {
  resetCheckSlice();
  const discovery = stubDiscovery({
    fetchPointer: async () => pointerReply(4, "2026.12.15.1"),
  });
  await useCatalogStore.getState().checkNow({ store: throwingStore(), discovery });
  const s = useCatalogStore.getState();
  assert.equal(s.checkState, "available");
  assert.equal(s.offerReleaseId, "2026.12.15.1");
  // Clear the module-level pending chain for the next tests.
  const upToDate = stubDiscovery({ fetchPointer: async () => pointerReply(3, "2026.11.28.3") });
  await useCatalogStore.getState().checkNow({ store: throwingStore(), discovery: upToDate });
  assert.equal(useCatalogStore.getState().checkState, "no-update");
});

test("checkNow: an invalid pointer fails closed — the API is never consulted", async () => {
  resetCheckSlice();
  let apiCalls = 0;
  const discovery = stubDiscovery({
    fetchPointer: async () => ({
      status: 200,
      body: Array.from(new TextEncoder().encode("{ not a pointer")),
      retryAfter: null,
      rateLimitReset: null,
      rateLimitRemaining: null,
    }),
    fetchApiLatest: async () => {
      apiCalls += 1;
      throw new Error("must not be called");
    },
  });
  await useCatalogStore.getState().checkNow({ store: throwingStore(), discovery });
  const s = useCatalogStore.getState();
  assert.equal(s.checkState, "failed");
  assert.equal(s.checkFailureKind, "validation");
  assert.equal(apiCalls, 0);
});

test("checkNow: a rate-limited failure persists the retry-after moment in the native history", async () => {
  resetCheckSlice();
  const writes: Uint8Array[] = [];
  const historyStore = {
    readCheckHistory: async () => null,
    writeCheckHistory: async (bytes: Uint8Array) => {
      writes.push(bytes);
    },
  };
  const discovery = stubDiscovery({
    fetchApiLatest: async () => ({
      status: 403,
      url: "https://api.github.com/repos/parkerlovealex/NEXORA/releases/latest",
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.close();
        },
      }),
      headers: {
        get: (name: string) =>
          name === "x-ratelimit-remaining"
            ? "0"
            : name === "x-ratelimit-reset"
              ? String(Math.floor(Date.now() / 1000) + 600)
              : null,
      },
    }),
  });
  await useCatalogStore.getState().checkNow({ store: throwingStore(), discovery, historyStore });
  const s = useCatalogStore.getState();
  assert.equal(s.checkState, "failed");
  assert.equal(s.checkFailureKind, "rate-limited");
  assert.ok(s.checkRetryAfterMs !== null && s.checkRetryAfterMs > 500_000);
  const { parseCheckHistory } = await import("./catalogCheckHistory.ts");
  const last = parseCheckHistory(writes[writes.length - 1]);
  assert.equal(last.lastOutcome, "failed");
  assert.equal(last.discoverySource, "api");
  assert.ok(last.retryAfterAt !== null && last.retryAfterAt > Date.now());
});

test("checkNow: concurrent calls share one in-flight check", async () => {
  resetCheckSlice();
  let pointerCalls = 0;
  const discovery = stubDiscovery({
    fetchPointer: async () => {
      pointerCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return pointerReply(3, "2026.11.28.3");
    },
  });
  const deps = { store: throwingStore(), discovery };
  await Promise.all([
    useCatalogStore.getState().checkNow(deps),
    useCatalogStore.getState().checkNow(deps),
    useCatalogStore.getState().checkNow(deps),
  ]);
  assert.equal(pointerCalls, 1);
  assert.equal(useCatalogStore.getState().checkState, "no-update");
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
