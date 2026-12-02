import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  canonicalizeJson,
  parseStrictJson,
  verifySignedCatalogManifest,
} from "./catalogVerify.ts";
import type { CatalogPublicKeySlot } from "./catalogKeys.ts";

/** Phase 5.4.8.1 suite. The golden vectors in catalogVerify.fixtures.json
 *  were signed once with a throwaway test key (private half discarded);
 *  the tamper cases mutate those vectors or re-sign variants with fresh
 *  runtime keys injected as the trusted slots, so the shipped key table
 *  is never involved. Acceptance rule for this milestone: every tamper
 *  case must be rejected, and the two golden vectors must verify. */

const fixtures = JSON.parse(
  readFileSync(new URL("./catalogVerify.fixtures.json", import.meta.url), "utf8"),
);

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const testSlots: CatalogPublicKeySlot[] = [
  { slot: 1, keyId: fixtures.keyId, publicKeyBase64: fixtures.publicKeyBase64 },
  { slot: 2, keyId: null, publicKeyBase64: null },
];

const goldenOrdinary = () =>
  verifySignedCatalogManifest(
    enc(fixtures.ordinary.manifestCanonical),
    enc(JSON.stringify(fixtures.ordinary.envelope)),
    testSlots,
  );

test("golden vector: ordinary release verifies", async () => {
  const r = await goldenOrdinary();
  assert.equal(r.ok, true, r.ok ? "" : r.error);
  if (r.ok) {
    assert.equal(r.keyId, fixtures.keyId);
    assert.equal(r.slot, 1);
    assert.equal(r.releaseType, "ordinary");
    assert.equal(r.breakingChanges, null);
    assert.equal(r.manifest.catalogReleaseId, "2026.12.15.1");
  }
});

test("golden vector: removal-bearing release verifies and surfaces its removals", async () => {
  const r = await verifySignedCatalogManifest(
    enc(fixtures.removalBearing.manifestCanonical),
    enc(JSON.stringify(fixtures.removalBearing.envelope)),
    testSlots,
  );
  assert.equal(r.ok, true, r.ok ? "" : r.error);
  if (r.ok) {
    assert.equal(r.releaseType, "removal-bearing");
    assert.deepEqual(r.breakingChanges?.removedDevices, ["galaxy-a52"]);
    assert.deepEqual(r.breakingChanges?.removedTemplates, ["messenger-android-candidate-1"]);
    assert.deepEqual(r.breakingChanges?.removedBrowserVersions, []);
  }
});

test("non-canonical but valid JSON is rejected at the byte-equality step", async () => {
  const pretty = JSON.stringify(JSON.parse(fixtures.ordinary.manifestCanonical), null, 2);
  assert.notEqual(pretty, fixtures.ordinary.manifestCanonical);
  const r = await verifySignedCatalogManifest(
    enc(pretty),
    enc(JSON.stringify(fixtures.ordinary.envelope)),
    testSlots,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /not the canonical form/);
});

test("duplicate keys are rejected by the strict parser", async () => {
  const dup = fixtures.ordinary.manifestCanonical.replace(
    '"releaseSequence":4',
    '"releaseSequence":4,"releaseSequence":4',
  );
  assert.notEqual(dup, fixtures.ordinary.manifestCanonical);
  const r = await verifySignedCatalogManifest(
    enc(dup),
    enc(JSON.stringify(fixtures.ordinary.envelope)),
    testSlots,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /duplicate key/);
});

test("tampered manifest content fails the signature check", async () => {
  const tampered = fixtures.ordinary.manifestCanonical.replace(
    '"releaseSequence":4',
    '"releaseSequence":5',
  );
  const r = await verifySignedCatalogManifest(
    enc(tampered),
    enc(JSON.stringify(fixtures.ordinary.envelope)),
    testSlots,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /signature does not verify/);
});

test("a byte-flipped signature is rejected", async () => {
  const env = { ...fixtures.ordinary.envelope };
  const raw = Buffer.from(env.signature, "base64");
  raw[10] ^= 0xff;
  env.signature = raw.toString("base64");
  const r = await verifySignedCatalogManifest(
    enc(fixtures.ordinary.manifestCanonical),
    enc(JSON.stringify(env)),
    testSlots,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /signature does not verify/);
});

test("cross-signed manifest (different key, honest envelope) is rejected", async () => {
  const other = generateKeyPairSync("ed25519");
  const msg = Buffer.concat([
    Buffer.from("nexora-catalog-manifest-v1", "ascii"),
    Buffer.from([0]),
    Buffer.from(fixtures.ordinary.manifestCanonical, "utf8"),
  ]);
  const env = {
    key_id: fixtures.keyId,
    algorithm: "ed25519",
    signature: sign(null, msg, other.privateKey).toString("base64"),
  };
  const r = await verifySignedCatalogManifest(
    enc(fixtures.ordinary.manifestCanonical),
    enc(JSON.stringify(env)),
    testSlots,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /signature does not verify/);
});

test("forged key id in the envelope is rejected", async () => {
  const env = { ...fixtures.ordinary.envelope, key_id: "nexora-catalog-9" };
  const r = await verifySignedCatalogManifest(
    enc(fixtures.ordinary.manifestCanonical),
    enc(JSON.stringify(env)),
    testSlots,
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /does not match/);
});

test("a key id naming the empty slot 2 is untrusted", async () => {
  const manifest = JSON.parse(fixtures.ordinary.manifestCanonical);
  manifest.signing.keyId = "nexora-catalog-2";
  const canonical = canonicalizeJson(manifest);
  const env = { ...fixtures.ordinary.envelope, key_id: "nexora-catalog-2" };
  const r = await verifySignedCatalogManifest(enc(canonical), enc(JSON.stringify(env)), testSlots);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /untrusted catalog key id/);
});

/* Runtime-signed semantic cases: a fresh keypair stands in as slot 1 so
 * the manifest semantics — not the golden signature — are what decide. */
function runtimeSetup() {
  const pair = generateKeyPairSync("ed25519");
  const spki = pair.publicKey.export({ type: "spki", format: "der" });
  const rawPub = Buffer.from(spki).subarray(spki.length - 32).toString("base64");
  const slots: CatalogPublicKeySlot[] = [{ slot: 1, keyId: "rt-key", publicKeyBase64: rawPub }];
  const signManifest = (manifest: any) => {
    const canonical = canonicalizeJson(manifest);
    const msg = Buffer.concat([
      Buffer.from("nexora-catalog-manifest-v1", "ascii"),
      Buffer.from([0]),
      Buffer.from(canonical, "utf8"),
    ]);
    return {
      manifestBytes: enc(canonical),
      envelopeBytes: enc(
        JSON.stringify({
          key_id: "rt-key",
          algorithm: "ed25519",
          signature: sign(null, msg, pair.privateKey).toString("base64"),
        }),
      ),
    };
  };
  const base = () => ({
    catalogReleaseId: "2026.12.15.9",
    releaseSequence: 9,
    schemaVersion: 1,
    signing: { algorithm: "ed25519", keyId: "rt-key", status: "signed" },
  });
  return { slots, signManifest, base };
}

test("removal-bearing manifest without breakingChanges is rejected", async () => {
  const { slots, signManifest, base } = runtimeSetup();
  const m = { ...base(), releaseType: "removal-bearing" };
  const { manifestBytes, envelopeBytes } = signManifest(m);
  const r = await verifySignedCatalogManifest(manifestBytes, envelopeBytes, slots);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /no breakingChanges section/);
});

test("removal-bearing manifest listing zero removals is rejected", async () => {
  const { slots, signManifest, base } = runtimeSetup();
  const m = {
    ...base(),
    releaseType: "removal-bearing",
    breakingChanges: { removedDevices: [], removedBrowserVersions: [], removedTemplates: [] },
  };
  const { manifestBytes, envelopeBytes } = signManifest(m);
  const r = await verifySignedCatalogManifest(manifestBytes, envelopeBytes, slots);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /lists no removals/);
});

test("ordinary manifest carrying removals is rejected as misclassified", async () => {
  const { slots, signManifest, base } = runtimeSetup();
  const m = {
    ...base(),
    releaseType: "ordinary",
    breakingChanges: { removedDevices: ["galaxy-a52"], removedBrowserVersions: [], removedTemplates: [] },
  };
  const { manifestBytes, envelopeBytes } = signManifest(m);
  const r = await verifySignedCatalogManifest(manifestBytes, envelopeBytes, slots);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /ordinary manifest carries removals/);
});

test("manifest whose signing.status is not 'signed' is rejected", async () => {
  const { slots, signManifest, base } = runtimeSetup();
  const m = { ...base(), releaseType: "ordinary" };
  (m.signing as any).status = "unsigned";
  const { manifestBytes, envelopeBytes } = signManifest(m);
  const r = await verifySignedCatalogManifest(manifestBytes, envelopeBytes, slots);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /not 'signed'/);
});

test("strict parser rejects trailing input, leading zeros and duplicate keys", () => {
  assert.throws(() => parseStrictJson('{"a":1} {"b":2}'), /trailing characters/);
  assert.throws(() => parseStrictJson('{"a":01}'), /expected ',' or '}'/);
  assert.throws(() => parseStrictJson('{"a":1,"a":2}'), /duplicate key/);
  assert.throws(() => parseStrictJson("[1,2,]"), /unexpected character/);
  assert.deepEqual(parseStrictJson('{"a":[1,2.5,"x",null,true]}'), { a: [1, 2.5, "x", null, true] });
});

test("canonicalization sorts keys by UTF-16 and serializes numbers per RFC 8785", () => {
  assert.equal(canonicalizeJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalizeJson({ "ä": 1, z: 2 }), '{"z":2,"ä":1}');
  assert.equal(canonicalizeJson([-0, 1e21, 0.1, 123456789012345680000]), "[0,1e+21,0.1,123456789012345680000]");
  assert.equal(canonicalizeJson("a\"b\\c\nd"), '"a\\"b\\\\c\\nd"');
  assert.throws(() => canonicalizeJson(Number.POSITIVE_INFINITY), /non-finite/);
});
