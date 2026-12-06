import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CATALOG_PATH_UNAVAILABLE_MESSAGE,
  discoverCatalogUpdate,
  planChainFromPointer,
  type UpdateDiscoveryDeps,
} from "./catalogUpdateDiscovery.ts";
import type { CatalogPointer } from "./catalogPointer.ts";
import type { DiscoveryFetcher, DiscoveryInvokeReply } from "./catalogDiscovery.ts";

/** v2.3.0 Stage 1 — update discovery orchestration. All transports
 *  are stubs; no network. Acceptance rules under test: the pointer
 *  is primary, the mirror serves only a missing document, an
 *  invalid pointer fails closed with NO fallback, the API is one
 *  bounded last resort, a stale pointer never downgrades, and a
 *  history gap takes the bounded archival path or fails closed to
 *  path-unavailable. */

const NOW = Date.parse("2026-12-06T00:00:00Z");
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

function pointer(overrides: Partial<CatalogPointer> = {}): CatalogPointer {
  return {
    schemaVersion: 1,
    catalogReleaseId: "2026.12.05.2",
    releaseSequence: 6,
    releaseTag: "catalog-2026.12.05.2",
    publishedAt: "2026-12-05T17:25:40Z",
    manifest: { file: "catalog-manifest.json", sizeBytes: 1583, sha256: sha("m6") },
    history: [
      { releaseSequence: 5, catalogReleaseId: "2026.12.05.1", releaseTag: "catalog-2026.12.05.1" },
      { releaseSequence: 4, catalogReleaseId: "2026.12.02.1", releaseTag: "catalog-2026.12.02.1" },
      { releaseSequence: 3, catalogReleaseId: "2026.11.28.3", releaseTag: "catalog-2026.11.28.3" },
    ],
    ...overrides,
  };
}

const reply = (status: number, body: Uint8Array, headers: Partial<DiscoveryInvokeReply> = {}): DiscoveryInvokeReply => ({
  status,
  body,
  retryAfter: null,
  rateLimitReset: null,
  rateLimitRemaining: null,
  ...headers,
});

const apiLatest = (id: string): DiscoveryFetcher =>
  async () => ({
    status: 200,
    url: "https://api.github.com/repos/parkerlovealex/NEXORA/releases/latest",
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          enc({
            tag_name: `catalog-${id}`,
            draft: false,
            prerelease: false,
            assets: [
              { name: "catalog-manifest.json", size: 100, browser_download_url: `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${id}/catalog-manifest.json` },
              { name: "catalog-manifest.sig", size: 100, browser_download_url: `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${id}/catalog-manifest.sig` },
              { name: "desktop-catalog.json", size: 100, browser_download_url: `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${id}/desktop-catalog.json` },
              { name: "devices.json", size: 100, browser_download_url: `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${id}/devices.json` },
              { name: "ua_templates.json", size: 100, browser_download_url: `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-${id}/ua_templates.json` },
            ],
          }),
        );
        c.close();
      },
    }),
  });

const releaseList = (ids: string[]): UpdateDiscoveryDeps["fetchReleaseList"] =>
  async () =>
    reply(
      200,
      enc(
        ids.map((id, i) => ({
          tag_name: `catalog-${id}`,
          draft: false,
          prerelease: false,
          published_at: `2026-12-0${(i % 9) + 1}T00:00:00Z`,
        })),
      ),
    );

function deps(overrides: Partial<UpdateDiscoveryDeps> = {}): UpdateDiscoveryDeps {
  return {
    fetchPointer: async () => reply(200, enc(pointer())),
    fetchApiLatest: apiLatest("2026.12.05.2"),
    fetchReleaseList: async () => reply(404, new Uint8Array(0)),
    now: () => NOW,
    ...overrides,
  };
}

const ACTIVE_4 = { releaseId: "2026.12.02.1", releaseSequence: 4 };
const ACTIVE_3 = { releaseId: "2026.11.28.3", releaseSequence: 3 };
const ACTIVE_6 = { releaseId: "2026.12.05.2", releaseSequence: 6 };

test("pointer chain 4→5→6: steps ascend with declared sequences and the latest precheck", async () => {
  const out = await discoverCatalogUpdate(ACTIVE_4, deps());
  assert.equal(out.status, "chain", JSON.stringify(out));
  if (out.status !== "chain") return;
  assert.equal(out.source, "pages");
  assert.deepEqual(out.steps.map((s) => s.catalogReleaseId), ["2026.12.05.1", "2026.12.05.2"]);
  assert.deepEqual(out.steps.map((s) => s.declaredSequence), [5, 6]);
  assert.deepEqual(out.steps[1].manifestPrecheck, { sizeBytes: 1583, sha256: sha("m6") });
  assert.equal(out.steps[0].manifestPrecheck, null);
  assert.equal(
    out.steps[0].manifestUrl,
    "https://github.com/parkerlovealex/NEXORA/releases/download/catalog-2026.12.05.1/catalog-manifest.json",
  );
});

test("bundled baseline 3→6 plans the full chain", async () => {
  const out = await discoverCatalogUpdate(ACTIVE_3, deps());
  assert.equal(out.status, "chain", JSON.stringify(out));
  if (out.status !== "chain") return;
  assert.deepEqual(out.steps.map((s) => s.declaredSequence), [4, 5, 6]);
});

test("a stale or current pointer is up-to-date and never downgrades", async () => {
  const out = await discoverCatalogUpdate(ACTIVE_6, deps());
  assert.equal(out.status, "up-to-date");
  const older = pointer({
    catalogReleaseId: "2026.12.05.1",
    releaseSequence: 5,
    releaseTag: "catalog-2026.12.05.1",
    history: [],
  });
  const out2 = await discoverCatalogUpdate(ACTIVE_6, deps({ fetchPointer: async () => reply(200, enc(older)) }));
  assert.equal(out2.status, "up-to-date");
});

test("planChainFromPointer: a removal jump (to the next 100) is a valid step", () => {
  const p = pointer({
    catalogReleaseId: "2027.01.01.1",
    releaseSequence: 100,
    releaseTag: "catalog-2027.01.01.1",
    history: [],
  });
  const plan = planChainFromPointer(p, { releaseId: "2026.12.20.1", releaseSequence: 99 });
  assert.equal(plan.kind, "chain");
});

test("mirror serves only a missing document: Pages 404 → raw pointer is used", async () => {
  const out = await discoverCatalogUpdate(
    ACTIVE_4,
    deps({
      fetchPointer: async (source) =>
        source === "pages" ? reply(404, new Uint8Array(0)) : reply(200, enc(pointer())),
    }),
  );
  assert.equal(out.status, "chain", JSON.stringify(out));
  if (out.status === "chain") assert.equal(out.source, "raw");
});

test("an INVALID pointer fails closed — the mirror and the API are never tried", async () => {
  let rawTried = false;
  let apiTried = false;
  const bad = pointer();
  (bad as any).releaseTag = "catalog-1999.01.01.1";
  const out = await discoverCatalogUpdate(
    ACTIVE_4,
    deps({
      fetchPointer: async (source) => {
        if (source === "raw") rawTried = true;
        return reply(200, enc(bad));
      },
      fetchApiLatest: async () => {
        apiTried = true;
        throw new Error("must not be called");
      },
    }),
  );
  assert.equal(out.status, "failed", JSON.stringify(out));
  if (out.status === "failed") assert.equal(out.failure.kind, "validation");
  assert.equal(rawTried, false);
  assert.equal(apiTried, false);
});

test("both static sources down → ONE API attempt, planned through the archival list", async () => {
  let apiCalls = 0;
  const counting: DiscoveryFetcher = async (url, init) => {
    apiCalls++;
    return apiLatest("2026.12.05.2")(url, init);
  };
  const out = await discoverCatalogUpdate(
    ACTIVE_4,
    deps({
      fetchPointer: async () => {
        throw new Error("network down");
      },
      fetchApiLatest: counting,
      fetchReleaseList: releaseList(["2026.12.02.1", "2026.12.05.1", "2026.12.05.2"]),
    }),
  );
  assert.equal(apiCalls, 1);
  assert.equal(out.status, "chain", JSON.stringify(out));
  if (out.status !== "chain") return;
  assert.equal(out.source, "api");
  assert.deepEqual(out.steps.map((s) => s.catalogReleaseId), ["2026.12.05.1", "2026.12.05.2"]);
  assert.deepEqual(out.steps.map((s) => s.declaredSequence), [null, null]);
});

test("API rate limit (403 + remaining 0 + reset) is classified, with the retry moment", async () => {
  const limited: DiscoveryFetcher = async () => ({
    status: 403,
    url: "https://api.github.com/repos/parkerlovealex/NEXORA/releases/latest",
    headers: {
      get: (name: string) =>
        name === "x-ratelimit-remaining"
          ? "0"
          : name === "x-ratelimit-reset"
            ? String(Math.floor(Date.now() / 1000) + 600)
            : null,
    },
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    }),
  });
  const out = await discoverCatalogUpdate(
    ACTIVE_4,
    deps({
      fetchPointer: async () => {
        throw new Error("network down");
      },
      fetchApiLatest: limited,
    }),
  );
  assert.equal(out.status, "failed", JSON.stringify(out));
  if (out.status !== "failed") return;
  assert.equal(out.failure.kind, "rate-limited");
  // The reset is 600 s past the test's fixed NOW; the API path
  // classifies against the real clock, so assert the window.
  assert.ok(
    out.failure.retryAfterMs !== null && out.failure.retryAfterMs > 500_000 && out.failure.retryAfterMs <= 600_000,
    `retryAfterMs ${out.failure.retryAfterMs}`,
  );
});

test("a BARE 403 (no supporting headers) is NOT classified as rate-limited", async () => {
  const bare: DiscoveryFetcher = async () => ({
    status: 403,
    url: "https://api.github.com/repos/parkerlovealex/NEXORA/releases/latest",
    headers: { get: () => null },
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    }),
  });
  const out = await discoverCatalogUpdate(
    ACTIVE_4,
    deps({
      fetchPointer: async () => {
        throw new Error("network down");
      },
      fetchApiLatest: bare,
    }),
  );
  assert.equal(out.status, "failed", JSON.stringify(out));
  if (out.status === "failed") assert.equal(out.failure.kind, "http");
});

test("a history gap with no archival path fails closed to path-unavailable", async () => {
  const trimmed = pointer({ history: [] });
  const out = await discoverCatalogUpdate(
    ACTIVE_4,
    deps({ fetchPointer: async () => reply(200, enc(trimmed)) }),
  );
  assert.equal(out.status, "path-unavailable", JSON.stringify(out));
  if (out.status === "path-unavailable") assert.equal(out.reason, CATALOG_PATH_UNAVAILABLE_MESSAGE);
});

test("a history gap recovered through the archival list produces the chain", async () => {
  const trimmed = pointer({ history: [] });
  const out = await discoverCatalogUpdate(
    ACTIVE_4,
    deps({
      fetchPointer: async () => reply(200, enc(trimmed)),
      fetchReleaseList: releaseList(["2026.12.02.1", "2026.12.05.1", "2026.12.05.2"]),
    }),
  );
  assert.equal(out.status, "chain", JSON.stringify(out));
  if (out.status !== "chain") return;
  assert.deepEqual(out.steps.map((s) => s.catalogReleaseId), ["2026.12.05.1", "2026.12.05.2"]);
  // The latest step keeps its pointer precheck even on the archival path.
  assert.deepEqual(out.steps[1].manifestPrecheck, { sizeBytes: 1583, sha256: sha("m6") });
});
