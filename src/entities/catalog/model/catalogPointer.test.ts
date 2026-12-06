import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  MAX_POINTER_BYTES,
  catalogReleaseAssetUrl,
  parseCatalogPointer,
  pointerManifestPrecheck,
  validateCatalogPointer,
  type CatalogPointer,
} from "./catalogPointer.ts";

/** v2.3.0 Stage 1 — the discovery pointer's strict schema. The
 *  pointer is unsigned discovery metadata: every malformed shape
 *  must reject the whole document, because a pointer that cannot
 *  be parsed exactly cannot be planned from. */

const NOW = Date.parse("2026-12-06T00:00:00Z");
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

function goodPointer(): CatalogPointer {
  return {
    schemaVersion: 1,
    catalogReleaseId: "2026.12.05.2",
    releaseSequence: 6,
    releaseTag: "catalog-2026.12.05.2",
    publishedAt: "2026-12-05T17:25:40Z",
    manifest: { file: "catalog-manifest.json", sizeBytes: 1583, sha256: sha("manifest-6") },
    history: [
      { releaseSequence: 5, catalogReleaseId: "2026.12.05.1", releaseTag: "catalog-2026.12.05.1" },
      { releaseSequence: 4, catalogReleaseId: "2026.12.02.1", releaseTag: "catalog-2026.12.02.1" },
      { releaseSequence: 3, catalogReleaseId: "2026.11.28.3", releaseTag: "catalog-2026.11.28.3" },
    ],
  };
}

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

test("the production-shaped pointer parses and validates", () => {
  const parsed = parseCatalogPointer(enc(goodPointer()), NOW);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(validateCatalogPointer(goodPointer(), NOW), null);
});

test("derived asset URLs are the deterministic release-download URLs", () => {
  assert.equal(
    catalogReleaseAssetUrl("catalog-2026.12.05.2", "catalog-manifest.json"),
    "https://github.com/parkerlovealex/NEXORA/releases/download/catalog-2026.12.05.2/catalog-manifest.json",
  );
});

test("unknown or missing keys reject the pointer", () => {
  const extra: any = goodPointer();
  extra.extra = true;
  assert.match(validateCatalogPointer(extra, NOW) ?? "", /unexpected or missing/);
  const missing: any = goodPointer();
  delete missing.history;
  assert.match(validateCatalogPointer(missing, NOW) ?? "", /unexpected or missing/);
  const entryExtra: any = goodPointer();
  entryExtra.history[0].note = "x";
  assert.match(validateCatalogPointer(entryExtra, NOW) ?? "", /unexpected or missing/);
  const manifestExtra: any = goodPointer();
  manifestExtra.manifest.url = "https://example.com/x";
  assert.match(validateCatalogPointer(manifestExtra, NOW) ?? "", /unexpected or missing/);
});

test("a tag that disagrees with its release id rejects the pointer", () => {
  const p: any = goodPointer();
  p.releaseTag = "catalog-2026.12.05.9";
  assert.match(validateCatalogPointer(p, NOW) ?? "", /releaseTag/);
  const h: any = goodPointer();
  h.history[1].releaseTag = "catalog-2026.12.02.2";
  assert.match(validateCatalogPointer(h, NOW) ?? "", /releaseTag/);
});

test("history must be strictly descending, bounded and duplicate-free", () => {
  const notDescending: any = goodPointer();
  notDescending.history = [notDescending.history[1], notDescending.history[0], notDescending.history[2]];
  assert.match(validateCatalogPointer(notDescending, NOW) ?? "", /strictly descending/);
  const equalToLatest: any = goodPointer();
  equalToLatest.history[0].releaseSequence = 6;
  assert.match(validateCatalogPointer(equalToLatest, NOW) ?? "", /strictly descending/);
  const tooLong: any = goodPointer();
  tooLong.history = Array.from({ length: 33 }, (_, i) => ({
    releaseSequence: 5 - i,
    catalogReleaseId: "2026.12.05.1",
    releaseTag: "catalog-2026.12.05.1",
  }));
  assert.match(validateCatalogPointer(tooLong, NOW) ?? "", /exceeds its bound|strictly descending/);
  const duplicate: any = goodPointer();
  duplicate.history[2] = { releaseSequence: 3, catalogReleaseId: "2026.12.05.1", releaseTag: "catalog-2026.12.05.1" };
  assert.match(validateCatalogPointer(duplicate, NOW) ?? "", /repeats a release/);
});

test("publishedAt in the future beyond the skew allowance rejects", () => {
  const p: any = goodPointer();
  p.publishedAt = "2026-12-07T00:00:00Z";
  assert.match(validateCatalogPointer(p, NOW) ?? "", /in the future/);
  const near: any = goodPointer();
  near.publishedAt = "2026-12-06T00:04:00Z";
  assert.equal(validateCatalogPointer(near, NOW), null);
});

test("malformed ids, sequences and manifest blocks reject", () => {
  const badId: any = goodPointer();
  badId.catalogReleaseId = "2026.13.05.2";
  badId.releaseTag = "catalog-2026.13.05.2";
  assert.match(validateCatalogPointer(badId, NOW) ?? "", /catalogReleaseId/);
  const badSeq: any = goodPointer();
  badSeq.releaseSequence = 0;
  assert.match(validateCatalogPointer(badSeq, NOW) ?? "", /releaseSequence/);
  const badHash: any = goodPointer();
  badHash.manifest.sha256 = "ABCD";
  assert.match(validateCatalogPointer(badHash, NOW) ?? "", /sha256/);
  const badFile: any = goodPointer();
  badFile.manifest.file = "other.json";
  assert.match(validateCatalogPointer(badFile, NOW) ?? "", /manifest file/);
});

test("parse enforces the byte cap, UTF-8 and strict JSON (duplicate keys)", () => {
  assert.equal(parseCatalogPointer(new Uint8Array(MAX_POINTER_BYTES + 1), NOW).ok, false);
  assert.equal(parseCatalogPointer(new Uint8Array([0xff, 0xfe]), NOW).ok, false);
  const dup = '{"schemaVersion":1,"schemaVersion":1}';
  const parsed = parseCatalogPointer(new TextEncoder().encode(dup), NOW);
  assert.equal(parsed.ok, false);
});

test("the manifest precheck compares size and hash exactly", () => {
  const p = goodPointer();
  const bytes = new TextEncoder().encode("x".repeat(1583));
  assert.equal(pointerManifestPrecheck(p, bytes, sha("manifest-6")), null);
  assert.match(pointerManifestPrecheck(p, bytes, sha("other")) ?? "", /hash/);
  assert.match(pointerManifestPrecheck(p, new Uint8Array(10), sha("manifest-6")) ?? "", /size/);
});
