import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptyCheckHistory,
  migrateLegacyCheckPrefs,
  parseCheckHistory,
  serializeCheckHistory,
  verificationResultForRejection,
  type CatalogCheckHistory,
} from "./catalogCheckHistory.ts";

/** v2.3.0 Stage 1 — native check-history bookkeeping: the record
 *  round-trips, corrupt records read as empty (never as partially
 *  trusted data), migration adopts only valid legacy timestamps,
 *  and rejection classification uses the sanitized vocabulary. */

const sample: CatalogCheckHistory = {
  version: 1,
  lastAttemptAt: 1_767_000_000_000,
  lastSuccessfulCheckAt: 1_767_000_000_000,
  lastOutcome: "update-available",
  retryAfterAt: null,
  lastVerificationResult: "verified",
  discoverySource: "pages",
};

test("the record round-trips through serialization", () => {
  assert.deepEqual(parseCheckHistory(serializeCheckHistory(sample)), sample);
  assert.deepEqual(parseCheckHistory(null), emptyCheckHistory());
  assert.deepEqual(parseCheckHistory(new Uint8Array(0)), emptyCheckHistory());
});

test("corrupt records read as empty, never as partial data", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  assert.deepEqual(parseCheckHistory(enc("{ not json")), emptyCheckHistory());
  assert.deepEqual(parseCheckHistory(enc('{"version":1,"version":1}')), emptyCheckHistory());
  assert.deepEqual(
    parseCheckHistory(enc(JSON.stringify({ ...sample, version: 2 }))),
    emptyCheckHistory(),
  );
  assert.deepEqual(
    parseCheckHistory(enc(JSON.stringify({ ...sample, lastOutcome: "exploded" }))),
    emptyCheckHistory(),
  );
  assert.deepEqual(
    parseCheckHistory(enc(JSON.stringify({ ...sample, lastVerificationResult: "raw error text" }))),
    emptyCheckHistory(),
  );
  assert.deepEqual(
    parseCheckHistory(enc(JSON.stringify({ ...sample, discoverySource: "carrier-pigeon" }))),
    emptyCheckHistory(),
  );
  // Invalid timestamps are dropped individually, not trusted.
  const parsed = parseCheckHistory(
    enc(JSON.stringify({ ...sample, lastAttemptAt: -5, retryAfterAt: "soon" })),
  );
  assert.equal(parsed.lastAttemptAt, null);
  assert.equal(parsed.retryAfterAt, null);
  assert.equal(parsed.lastOutcome, "update-available");
  // An oversized record is corrupt by definition.
  const big = serializeCheckHistory({ ...sample, lastOutcome: "failed" });
  const padded = new Uint8Array(5000);
  padded.set(big);
  assert.deepEqual(parseCheckHistory(padded), emptyCheckHistory());
});

test("migration adopts valid legacy timestamps and fabricates none", () => {
  const migrated = migrateLegacyCheckPrefs({
    lastAttemptAt: 1_766_000_000_000,
    lastSuccessfulCheckAt: 1_766_500_000_000,
  });
  assert.equal(migrated.lastAttemptAt, 1_766_000_000_000);
  assert.equal(migrated.lastSuccessfulCheckAt, 1_766_500_000_000);
  assert.equal(migrated.lastOutcome, null);
  assert.equal(migrated.retryAfterAt, null);
  assert.equal(migrated.lastVerificationResult, "not-run");
  assert.equal(migrated.discoverySource, null);
  const empty = migrateLegacyCheckPrefs({ lastAttemptAt: null, lastSuccessfulCheckAt: null });
  assert.deepEqual(empty, emptyCheckHistory());
});

test("rejection classification uses only the sanitized vocabulary", () => {
  assert.equal(
    verificationResultForRejection("signature verification failed: no slot verified the manifest"),
    "signature-failed",
  );
  assert.equal(
    verificationResultForRejection("signed manifest release id does not match the discovery tag"),
    "manifest-mismatch",
  );
  assert.equal(
    verificationResultForRejection("snapshot validation failed: catalog: devices.json hash does not match"),
    "manifest-mismatch",
  );
  assert.equal(
    verificationResultForRejection("catalog: catalog-manifest.json fails schema validation: an unexpected field"),
    "manifest-mismatch",
  );
  assert.equal(verificationResultForRejection("grouped device index failed native validation"), "manifest-mismatch");
  // Not verification outcomes: the recorded result stands.
  assert.equal(verificationResultForRejection("catalog data download failed"), null);
  assert.equal(verificationResultForRejection("snapshot promotion failed"), null);
  assert.equal(
    verificationResultForRejection(
      "release sequence 6 does not follow 4 for a ordinary release (expected 5)",
    ),
    null,
  );
});
