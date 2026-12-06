import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CATALOG_RELEASES_ENDPOINT,
  MAX_METADATA_BYTES,
  classifyDiscoveryHttp,
  discoverCatalogRelease,
  nativeDiscoveryFetcher,
  type DiscoveryFetcher,
  type DiscoveryInvokeReply,
  type DiscoveryResponse,
} from "./catalogDiscovery.ts";

/** Phase 5.4.8.2 suite. Every case runs against a stubbed fetcher —
 *  no network access occurs in this file. Acceptance rule: the one
 *  well-formed release (and its tolerated variations) produce an
 *  offer; everything malformed produces status "none". */

const ASSET_URL = (name: string) =>
  `https://github.com/parkerlovealex/NEXORA/releases/download/catalog-2026.12.15.1/${name}`;

function goodRelease(): any {
  return {
    tag_name: "catalog-2026.12.15.1",
    name: "Catalog 2026.12.15.1",
    draft: false,
    prerelease: false,
    assets: [
      { name: "catalog-manifest.json", size: 1120, browser_download_url: ASSET_URL("catalog-manifest.json"), digest: "sha256:" + "a".repeat(64) },
      { name: "catalog-manifest.sig", size: 119, browser_download_url: ASSET_URL("catalog-manifest.sig") },
      { name: "desktop-catalog.json", size: 37975, browser_download_url: ASSET_URL("desktop-catalog.json") },
      { name: "devices.json", size: 140758, browser_download_url: ASSET_URL("devices.json") },
      { name: "ua_templates.json", size: 24956, browser_download_url: ASSET_URL("ua_templates.json") },
    ],
  };
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function stubFetcher(
  body: string | ReadableStream<Uint8Array>,
  opts: { status?: number; url?: string; throwError?: boolean } = {},
): { fetcher: DiscoveryFetcher; calls: { url: string; init: any }[] } {
  const calls: { url: string; init: any }[] = [];
  const fetcher: DiscoveryFetcher = async (url, init) => {
    calls.push({ url, init });
    if (opts.throwError) throw new Error("network down");
    const response: DiscoveryResponse = {
      status: opts.status ?? 200,
      url: opts.url ?? CATALOG_RELEASES_ENDPOINT,
      body: typeof body === "string" ? streamOf(body) : body,
    };
    return response;
  };
  return { fetcher, calls };
}

const stubJson = (release: any, opts?: { status?: number; url?: string }) =>
  stubFetcher(JSON.stringify(release), opts);

async function expectNone(release: any, opts?: { status?: number; url?: string }) {
  const { fetcher } = stubJson(release, opts);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "none", JSON.stringify(r));
}

test("a well-formed catalog release produces an offer with parsed identity and assets", async () => {
  const { fetcher, calls } = stubJson(goodRelease());
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "offer", JSON.stringify(r));
  if (r.status === "offer") {
    assert.equal(r.releaseTag, "catalog-2026.12.15.1");
    assert.equal(r.catalogReleaseId, "2026.12.15.1");
    assert.equal(r.assets.manifest.sizeBytes, 1120);
    assert.equal(r.assets.manifest.digest, "sha256:" + "a".repeat(64));
    assert.equal(r.assets.signature.digest, null);
    // Manifest-first (v2.3.0 Stage 1): the offer carries ONLY the
    // manifest and signature — data artifacts are the verified
    // manifest's business, never discovery's.
    assert.deepEqual(Object.keys(r.assets).sort(), ["manifest", "signature"]);
  }
  // Amendment A: the request itself is shaped as specified.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CATALOG_RELEASES_ENDPOINT);
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.referrerPolicy, "no-referrer");
  assert.deepEqual(Object.keys(calls[0].init.headers), ["Accept"]);
});

test("harmless extra GitHub API fields are tolerated (Amendment D)", async () => {
  const release = goodRelease();
  release.future_field = { anything: true };
  release.assets[0].uploader = { login: "someone", extra: [1, 2, 3] };
  const { fetcher } = stubJson(release);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "offer", JSON.stringify(r));
});

test("an objects.githubusercontent.com asset URL is accepted", async () => {
  const release = goodRelease();
  release.assets[0].browser_download_url =
    "https://objects.githubusercontent.com/github-production-release-asset-2e65be/123";
  const { fetcher } = stubJson(release);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "offer", JSON.stringify(r));
});

test("a release-assets.githubusercontent.com asset URL is accepted (the host real GitHub downloads redirect to)", async () => {
  const release = goodRelease();
  release.assets[0].browser_download_url =
    "https://release-assets.githubusercontent.com/github-production-release-asset/1474578913/7e6ecb3b?sig=abc";
  const { fetcher } = stubJson(release);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "offer", JSON.stringify(r));
});

test("release-assets lookalikes are 'none'", async () => {
  const cases: [string, string][] = [
    ["suffix lookalike", "https://release-assets.githubusercontent.com.evil.example.com/x/devices.json"],
    ["prefix lookalike", "https://notrelease-assets.githubusercontent.com/x/devices.json"],
    ["bare githubusercontent", "https://githubusercontent.com/x/devices.json"],
    ["explicit port", "https://release-assets.githubusercontent.com:443/x/devices.json"],
    ["embedded credentials", "https://user@release-assets.githubusercontent.com/x/devices.json"],
    ["http scheme", "http://release-assets.githubusercontent.com/x/devices.json"],
  ];
  for (const [label, url] of cases) {
    const release = goodRelease();
    release.assets[0].browser_download_url = url;
    const { fetcher } = stubJson(release);
    const r = await discoverCatalogRelease(fetcher);
    assert.equal(r.status, "none", label);
  }
});

test("non-200 responses, network failures and unreadable bodies are 'none'", async () => {
  await expectNone(goodRelease(), { status: 404 });
  await expectNone(goodRelease(), { status: 500 });
  const { fetcher } = stubFetcher("", { throwError: true });
  assert.equal((await discoverCatalogRelease(fetcher)).status, "none");
  const bad = stubFetcher("{not json");
  assert.equal((await discoverCatalogRelease(bad.fetcher)).status, "none");
  const dup = stubFetcher('{"tag_name":"catalog-2026.12.15.1","tag_name":"catalog-2026.12.15.1"}');
  assert.equal((await discoverCatalogRelease(dup.fetcher)).status, "none");
});

test("a response from an unexpected origin is 'none' (redirect defense)", async () => {
  await expectNone(goodRelease(), { url: "https://evil.example.com/repos/x/releases/latest" });
  await expectNone(goodRelease(), { url: "https://api.github.com.evil.example/latest" });
});

test("drafts, prereleases and non-catalog tags are 'none'", async () => {
  const draft = goodRelease(); draft.draft = true;
  await expectNone(draft);
  const pre = goodRelease(); pre.prerelease = true;
  await expectNone(pre);
  const appRelease = goodRelease(); appRelease.tag_name = "v2.1.9";
  await expectNone(appRelease);
  const noSeq = goodRelease(); noSeq.tag_name = "catalog-2026.12.15";
  await expectNone(noSeq);
  const dashes = goodRelease(); dashes.tag_name = "catalog-2026-12-15-1";
  await expectNone(dashes);
});

test("missing or renamed manifest/signature and duplicate names are 'none'; extra assets are ignored", async () => {
  const missingSig = goodRelease(); missingSig.assets.splice(1, 1);
  await expectNone(missingSig);
  const missingManifest = goodRelease(); missingManifest.assets.splice(0, 1);
  await expectNone(missingManifest);
  const dup = goodRelease();
  dup.assets[1] = { ...dup.assets[0] };
  await expectNone(dup);
  const renamed = goodRelease();
  renamed.assets[0].name = "catalog-manifest.json.bak";
  await expectNone(renamed);
  // Manifest-first: assets beyond the manifest and signature are
  // not discovery's concern — an extra file, or a renamed data
  // asset, does not change the offer (the verified manifest and
  // the staging pipeline judge the data artifacts).
  const extra = goodRelease();
  extra.assets.push({ name: "notes.txt", size: 10, browser_download_url: ASSET_URL("notes.txt") });
  const { fetcher: extraFetcher } = stubJson(extra);
  assert.equal((await discoverCatalogRelease(extraFetcher)).status, "offer");
  const offByOne = goodRelease();
  offByOne.assets[4].name = "ua_template.json";
  const { fetcher: offFetcher } = stubJson(offByOne);
  assert.equal((await discoverCatalogRelease(offFetcher)).status, "offer");
});

test("oversized, negative and non-integer manifest/signature sizes are 'none'; exactly-at-cap is an offer", async () => {
  const over = goodRelease(); over.assets[0].size = 64 * 1024 + 1;
  await expectNone(over);
  const overSig = goodRelease(); overSig.assets[1].size = 1024 + 1;
  await expectNone(overSig);
  const negative = goodRelease(); negative.assets[0].size = -1;
  await expectNone(negative);
  const fractional = goodRelease(); fractional.assets[1].size = 119.5;
  await expectNone(fractional);
  // A data asset's reported size is not discovery's concern.
  const overDevices = goodRelease(); overDevices.assets[3].size = 999 * 1024 * 1024;
  const { fetcher: devFetcher } = stubJson(overDevices);
  assert.equal((await discoverCatalogRelease(devFetcher)).status, "offer");
  const atCap = goodRelease(); atCap.assets[0].size = 64 * 1024;
  const { fetcher } = stubJson(atCap);
  assert.equal((await discoverCatalogRelease(fetcher)).status, "offer");
});

test("unacceptable asset URLs are 'none'", async () => {
  const cases: [string, string][] = [
    ["http scheme", "http://github.com/parkerlovealex/NEXORA/releases/download/x/devices.json"],
    ["embedded credentials", "https://user:pass@github.com/x/devices.json"],
    ["unexpected port", "https://github.com:8443/x/devices.json"],
    ["foreign host", "https://evil.example.com/x/devices.json"],
    ["lookalike host", "https://github.com.evil.example.com/x/devices.json"],
    ["non-URL", "not a url"],
    ["empty", ""],
  ];
  for (const [label, url] of cases) {
    const release = goodRelease();
    release.assets[0].browser_download_url = url;
    const { fetcher } = stubJson(release);
    const r = await discoverCatalogRelease(fetcher);
    assert.equal(r.status, "none", label);
  }
});

test("a malformed digest is 'none'; a well-formed one is retained as metadata", async () => {
  const bad = goodRelease(); bad.assets[0].digest = "md5:abc";
  await expectNone(bad);
  const short = goodRelease(); short.assets[0].digest = "sha256:abcd";
  await expectNone(short);
  const upper = goodRelease(); upper.assets[0].digest = "sha256:" + "A".repeat(64);
  await expectNone(upper);
});

test("an oversized metadata body is 'none'", async () => {
  const { fetcher } = stubFetcher(" ".repeat(MAX_METADATA_BYTES + 1) + "{}");
  assert.equal((await discoverCatalogRelease(fetcher)).status, "none");
});

test("explicit ports are rejected on both hosts, including the normalized-away :443", async () => {
  const rejected = [
    "https://github.com:443/parkerlovealex/NEXORA/releases/download/x/devices.json",
    "https://github.com:444/parkerlovealex/NEXORA/releases/download/x/devices.json",
    "https://objects.githubusercontent.com:443/github-production-release-asset/123",
    "https://objects.githubusercontent.com:444/github-production-release-asset/123",
  ];
  for (const url of rejected) {
    const release = goodRelease();
    release.assets[0].browser_download_url = url;
    const { fetcher } = stubJson(release);
    assert.equal((await discoverCatalogRelease(fetcher)).status, "none", url);
  }
  // No port at all stays acceptable on both hosts (covered elsewhere
  // for github.com; here for objects.githubusercontent.com).
  const ok = goodRelease();
  ok.assets[0].browser_download_url =
    "https://objects.githubusercontent.com/github-production-release-asset/123";
  const { fetcher } = stubJson(ok);
  assert.equal((await discoverCatalogRelease(fetcher)).status, "offer");
});

function paddedReleaseBody(padChar: string, targetBytes: number): string {
  const skeleton = JSON.stringify({ ...goodRelease(), pad: "" });
  const skeletonBytes = new TextEncoder().encode(skeleton).length;
  const padUnits = Math.floor((targetBytes - skeletonBytes) / new TextEncoder().encode(padChar).length);
  const body = JSON.stringify({ ...goodRelease(), pad: padChar.repeat(padUnits) });
  return body;
}

test("a metadata body exactly at the byte limit is accepted; one byte over is 'none'", async () => {
  const atLimit = paddedReleaseBody("x", MAX_METADATA_BYTES);
  assert.equal(new TextEncoder().encode(atLimit).length, MAX_METADATA_BYTES);
  const okStub = stubFetcher(atLimit);
  assert.equal((await discoverCatalogRelease(okStub.fetcher)).status, "offer");
  const over = paddedReleaseBody("x", MAX_METADATA_BYTES + 1);
  assert.equal(new TextEncoder().encode(over).length, MAX_METADATA_BYTES + 1);
  const overStub = stubFetcher(over);
  assert.equal((await discoverCatalogRelease(overStub.fetcher)).status, "none");
});

test("a multibyte body under the character limit but over the byte limit is 'none'", async () => {
  // "é" is one UTF-16 code unit but two UTF-8 bytes: the old
  // string-length check would have accepted this body.
  const body = paddedReleaseBody("é", MAX_METADATA_BYTES + 2000);
  assert.ok(body.length < MAX_METADATA_BYTES, `char length ${body.length}`);
  assert.ok(new TextEncoder().encode(body).length > MAX_METADATA_BYTES);
  const { fetcher } = stubFetcher(body);
  assert.equal((await discoverCatalogRelease(fetcher)).status, "none");
});

test("the native transport's bytes round-trip into the existing validation (Phase 5.4.8.6)", async () => {
  const body = new TextEncoder().encode(JSON.stringify(goodRelease()));
  const commands: string[] = [];
  const invoke = async (command: string): Promise<DiscoveryInvokeReply> => {
    commands.push(command);
    return { status: 200, body: Array.from(body) };
  };
  const r = await discoverCatalogRelease(nativeDiscoveryFetcher(invoke));
  assert.equal(r.status, "offer", JSON.stringify(r));
  if (r.status === "offer") {
    assert.equal(r.catalogReleaseId, "2026.12.15.1");
    assert.equal(r.assets.manifest.sizeBytes, 1120);
  }
  // The adapter asks the native layer for exactly the one command;
  // the endpoint itself is fixed on the Rust side.
  assert.deepEqual(commands, ["catalog_discover_latest"]);
});

test("a native transport failure is 'none' with the request-failed reason (Phase 5.4.8.6)", async () => {
  const invoke = async (): Promise<DiscoveryInvokeReply> => {
    throw new Error("catalog discovery: request failed: dns error");
  };
  const r = await discoverCatalogRelease(nativeDiscoveryFetcher(invoke));
  assert.equal(r.status, "none");
  if (r.status === "none") {
    assert.equal(r.reason, "discovery request failed");
    assert.equal(r.failure.kind, "transport");
  }
});

test("a native non-200 reply yields the existing status reason (Phase 5.4.8.6)", async () => {
  const invoke = async (): Promise<DiscoveryInvokeReply> => ({
    status: 404,
    body: Array.from(new TextEncoder().encode("not found")),
  });
  const r = await discoverCatalogRelease(nativeDiscoveryFetcher(invoke));
  assert.equal(r.status, "none");
  if (r.status === "none") {
    assert.equal(r.reason, "unexpected HTTP status 404");
    assert.equal(r.failure.kind, "http");
  }
});

test("a streamed oversized body stops being read when the cap is crossed", async () => {
  let pulls = 0;
  let cancelled = false;
  const chunk = new Uint8Array(64 * 1024);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls <= 16) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const { fetcher } = stubFetcher(stream);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "none");
  assert.equal(cancelled, true);
  // 16 chunks were available; reading stopped shortly after the fifth
  // (4 × 64 KiB = the cap exactly, the fifth crosses it).
  assert.ok(pulls < 16, `pulls ${pulls}`);
});

/* ---- unified-catalog discovery update: the two accepted shapes ---- */

test("manifest-first: extra assets of any name are tolerated and never surface in the offer", async () => {
  // The seq-6 shape: the five legacy assets plus the grouped index
  // and the unified dataset — seven assets. Discovery offers the
  // release on its manifest + signature alone.
  const release = goodRelease();
  release.assets.push({
    name: "unified-catalog.json",
    size: 157034,
    browser_download_url: ASSET_URL("unified-catalog.json"),
    digest: "sha256:" + "b".repeat(64),
  });
  release.assets.push({
    name: "devices.standard.json",
    size: 68926996,
    browser_download_url: ASSET_URL("devices.standard.json"),
  });
  const { fetcher } = stubJson(release);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "offer", JSON.stringify(r));
  if (r.status === "offer") {
    assert.deepEqual(Object.keys(r.assets).sort(), ["manifest", "signature"]);
  }
});

test("manifest-first: a release missing a data asset still offers — the signed manifest judges", async () => {
  const displaced = goodRelease();
  displaced.assets.splice(3, 1); // devices.json gone from the release
  const { fetcher } = stubJson(displaced);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "offer", JSON.stringify(r));
});

test("manifest-first: a data asset's URL or digest is never discovery's concern", async () => {
  const badUrl = goodRelease();
  badUrl.assets[3].browser_download_url = "https://evil.example.com/devices.json";
  const { fetcher: f1 } = stubJson(badUrl);
  assert.equal((await discoverCatalogRelease(f1)).status, "offer");
  const badDigest = goodRelease();
  badDigest.assets[3].digest = "sha256:xyz";
  const { fetcher: f2 } = stubJson(badDigest);
  assert.equal((await discoverCatalogRelease(f2)).status, "offer");
});

/* ------------- v2.3.0 Stage 1: failure classification ------------- */

const headersOf = (map: Record<string, string>) => ({
  get: (name: string) => map[name.toLowerCase()] ?? null,
});

test("classification: 403 with Retry-After is rate-limited with the delay", () => {
  const f = classifyDiscoveryHttp(403, headersOf({ "retry-after": "120" }), 1_000_000);
  assert.equal(f.kind, "rate-limited");
  assert.equal(f.retryAfterMs, 120_000);
});

test("classification: 429 with remaining 0 and a reset is rate-limited until the reset", () => {
  const now = 1_700_000_000_000;
  const f = classifyDiscoveryHttp(
    429,
    headersOf({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 300) }),
    now,
  );
  assert.equal(f.kind, "rate-limited");
  assert.equal(f.retryAfterMs, 300_000);
});

test("classification: a bare 403 is http, never rate-limited", () => {
  assert.equal(classifyDiscoveryHttp(403, headersOf({}), 0).kind, "http");
  assert.equal(
    classifyDiscoveryHttp(403, headersOf({ "x-ratelimit-remaining": "12" }), 0).kind,
    "http",
  );
  assert.equal(classifyDiscoveryHttp(404, headersOf({ "retry-after": "5" }), 0).kind, "http");
  assert.equal(classifyDiscoveryHttp(500, headersOf({}), 0).kind, "http");
});

test("classification: a failed request is transport; a malformed 200 is validation", async () => {
  const { fetcher } = stubFetcher("", { throwError: true });
  const thrown = await discoverCatalogRelease(fetcher);
  assert.equal(thrown.status, "none");
  if (thrown.status === "none") assert.equal(thrown.failure.kind, "transport");
  const { fetcher: badBody } = stubFetcher("not json");
  const malformed = await discoverCatalogRelease(badBody);
  assert.equal(malformed.status, "none");
  if (malformed.status === "none") assert.equal(malformed.failure.kind, "validation");
  const { fetcher: limited } = stubFetcher("", { status: 403 });
  const bareLimited = await discoverCatalogRelease(limited);
  assert.equal(bareLimited.status, "none");
  if (bareLimited.status === "none") assert.equal(bareLimited.failure.kind, "http");
});

test("the native fetcher carries the rate-limit headers into classification", async () => {
  const invoke = async (): Promise<DiscoveryInvokeReply> => ({
    status: 403,
    body: [],
    retryAfter: null,
    rateLimitReset: String(Math.floor(Date.now() / 1000) + 300),
    rateLimitRemaining: "0",
  });
  const fetcher = nativeDiscoveryFetcher(invoke);
  const r = await discoverCatalogRelease(fetcher);
  assert.equal(r.status, "none");
  if (r.status === "none") {
    assert.equal(r.failure.kind, "rate-limited");
    assert.ok(r.failure.retryAfterMs !== null && r.failure.retryAfterMs > 0);
  }
});
