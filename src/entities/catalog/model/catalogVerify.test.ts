import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  canonicalizeJson,
  parseStrictJson,
  verifyEd25519PureTs,
  verifyEd25519Signature,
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

/* ---- Security-audit additions (GPT review of 5.4.8.1, 2026-12-02) ---- */

const hex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, "hex"));

/* Official RFC 8032 section 7.1 vectors (Ed25519, no context). */
const RFC8032 = [
  {
    name: "TEST 1 (empty message)",
    pk: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    msg: "",
    sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
         "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  },
  {
    name: "TEST 2 (1-byte message)",
    pk: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    msg: "72",
    sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
         "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  },
  {
    name: "TEST 3 (2-byte message)",
    pk: "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
    msg: "af82",
    sig: "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac" +
         "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
  },
  {
    name: "TEST SHA(abc) (64-byte message)",
    pk: "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf",
    msg: "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a" +
         "2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
    sig: "dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b589" +
         "09351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704",
  },
];

for (const v of RFC8032) {
  test(`RFC 8032 ${v.name}: verifies on the pure-TS path and the platform dispatcher`, async () => {
    assert.equal(await verifyEd25519PureTs(hex(v.pk), hex(v.msg), hex(v.sig)), true);
    assert.equal(await verifyEd25519Signature(hex(v.pk), hex(v.msg), hex(v.sig)), true);
  });
  test(`RFC 8032 ${v.name}: a mutated message is rejected on both paths`, async () => {
    const bad = new Uint8Array(hex(v.msg));
    const msg = bad.length > 0 ? (bad[0] ^= 1, bad) : new Uint8Array([0]);
    assert.equal(await verifyEd25519PureTs(hex(v.pk), msg, hex(v.sig)), false);
    assert.equal(await verifyEd25519Signature(hex(v.pk), msg, hex(v.sig)), false);
  });
}

test("small-order public keys are rejected (identity and order-2 encodings)", async () => {
  const identity = hex("01" + "00".repeat(31));
  const order2 = hex("ec" + "ff".repeat(30) + "7f");
  const anySig = hex(RFC8032[0].sig);
  for (const pk of [identity, order2]) {
    assert.equal(await verifyEd25519PureTs(pk, new Uint8Array(0), anySig), false);
    assert.equal(await verifyEd25519Signature(pk, new Uint8Array(0), anySig), false);
  }
});

test("a signature whose R is a small-order point is rejected", async () => {
  const sig = new Uint8Array(64);
  sig.set(hex("01" + "00".repeat(31)), 0); // R = identity encoding
  sig[32] = 1; // S = 1
  assert.equal(await verifyEd25519PureTs(hex(RFC8032[0].pk), new Uint8Array(0), sig), false);
  assert.equal(await verifyEd25519Signature(hex(RFC8032[0].pk), new Uint8Array(0), sig), false);
});

test("a non-canonical point encoding (y = p) is rejected as a public key", async () => {
  const yEqualsP = hex("ed" + "ff".repeat(30) + "7f");
  assert.equal(await verifyEd25519PureTs(yEqualsP, new Uint8Array(0), hex(RFC8032[0].sig)), false);
  assert.equal(await verifyEd25519Signature(yEqualsP, new Uint8Array(0), hex(RFC8032[0].sig)), false);
});

test("S equal to the group order L is rejected (non-canonical scalar)", async () => {
  const sig = new Uint8Array(hex(RFC8032[0].sig));
  // L = 2^252 + 27742317777372353535851937790883648493, little-endian:
  sig.set(hex("edd3f55c1a631258d69cf7a2def9de14" + "00000000000000000000000000000010"), 32);
  assert.equal(await verifyEd25519PureTs(hex(RFC8032[0].pk), new Uint8Array(0), sig), false);
  assert.equal(await verifyEd25519Signature(hex(RFC8032[0].pk), new Uint8Array(0), sig), false);
});

test("canonicalization: Unicode keys sort by UTF-16 code units, escapes and floats per RFC 8785", () => {
  assert.equal(canonicalizeJson({ "é": 1, z: 2 }), '{"z":2,"é":1}');
  assert.equal(canonicalizeJson({ "\u{1d11e}": 1, "é": 2 }), '{"é":2,"\u{1d11e}":1}');
  assert.equal(canonicalizeJson("\u0001\u001f"), '"\\u0001\\u001f"');
  assert.equal(canonicalizeJson([1e-7, 1.5e300, 123.456, -0.001]), "[1e-7,1.5e+300,123.456,-0.001]");
  assert.equal(canonicalizeJson({ b: { d: 1, c: 2 }, a: [{ f: 1, e: 2 }] }), '{"a":[{"e":2,"f":1}],"b":{"c":2,"d":1}}');
});

test("strict parser rejects duplicate keys at deeper nesting levels", () => {
  assert.throws(() => parseStrictJson('{"a":{"b":1,"b":2}}'), /duplicate key/);
  assert.throws(() => parseStrictJson('{"a":[{"x":1,"x":2}]}'), /duplicate key/);
});

test("a manifest with an unsafe integer (2^53 + 1) is rejected, not silently rounded", async () => {
  const { slots, signManifest, base } = runtimeSetup();
  const m = { ...base(), releaseType: "ordinary" };
  // Sign the canonical form the runtime produces, then re-serialize the
  // sequence as 9007199254740993 in the raw bytes: parsing rounds it,
  // canonicalization reserializes the rounded value, byte-compare fails.
  const { envelopeBytes } = signManifest(m);
  const raw = canonicalizeJson(m).replace('"releaseSequence":9', '"releaseSequence":9007199254740993');
  assert.notEqual(raw, canonicalizeJson(m));
  const r = await verifySignedCatalogManifest(enc(raw), envelopeBytes, slots);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /not the canonical form/);
});

test("rotation: a populated slot 2 verifies and reports slot 2; the empty slot never verifies", async () => {
  const pair2 = generateKeyPairSync("ed25519");
  const spki2 = pair2.publicKey.export({ type: "spki", format: "der" });
  const rawPub2 = Buffer.from(spki2).subarray(spki2.length - 32).toString("base64");
  const manifest = {
    catalogReleaseId: "2026.12.15.3",
    releaseSequence: 200,
    releaseType: "ordinary",
    schemaVersion: 1,
    signing: { algorithm: "ed25519", keyId: "nexora-catalog-2", status: "signed" },
  };
  const canonical = canonicalizeJson(manifest);
  const msg = Buffer.concat([
    Buffer.from("nexora-catalog-manifest-v1", "ascii"),
    Buffer.from([0]),
    Buffer.from(canonical, "utf8"),
  ]);
  const envelope = {
    key_id: "nexora-catalog-2",
    algorithm: "ed25519",
    signature: sign(null, msg, pair2.privateKey).toString("base64"),
  };
  const rotated: CatalogPublicKeySlot[] = [
    { slot: 1, keyId: fixtures.keyId, publicKeyBase64: fixtures.publicKeyBase64 },
    { slot: 2, keyId: "nexora-catalog-2", publicKeyBase64: rawPub2 },
  ];
  const ok = await verifySignedCatalogManifest(enc(canonical), enc(JSON.stringify(envelope)), rotated);
  assert.equal(ok.ok, true, ok.ok ? "" : ok.error);
  if (ok.ok) assert.equal(ok.slot, 2);
  const notYet = await verifySignedCatalogManifest(enc(canonical), enc(JSON.stringify(envelope)), testSlots);
  assert.equal(notYet.ok, false);
  if (!notYet.ok) assert.match(notYet.error, /untrusted catalog key id/);
});
