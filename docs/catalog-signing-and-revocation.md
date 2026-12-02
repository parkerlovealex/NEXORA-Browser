# Catalog signing, key custody and emergency revocation

Phase 5.4.8 adds signed remote catalog updates to NEXORA Browser. This
document is the normative reference for the signing contract, the key
custody arrangement, and what emergency revocation can and cannot do.
It is written to be believed: where a protection has a limit, the limit
is stated, not softened.

## The signing contract

- Algorithm: Ed25519 (RFC 8032). The catalog keypair is dedicated to
  catalog signing and is never the Tauri updater keypair.
- The signature covers the catalog manifest only. The manifest carries
  every artifact's SHA-256 and size, so authenticating the manifest
  anchors the whole snapshot; the loader's whole-snapshot validation
  then checks the artifacts against it.
- Signed bytes: the ASCII string `nexora-catalog-manifest-v1`, one
  0x00 byte, then the manifest's canonical form.
- Canonical form: RFC 8785 (JSON Canonicalization Scheme, UTF-8). A
  downloaded manifest is accepted only when its original bytes are
  byte-for-byte identical to the canonical form of its parsed content,
  and the manifest is parsed strictly (duplicate object keys are
  rejected before canonicalization).
- The signature travels in a detached envelope:
  `{ "key_id": ..., "algorithm": "ed25519", "signature": <base64> }`.
  The envelope's `key_id` must equal the signed manifest's
  `signing.keyId` and must name a populated trusted key slot compiled
  into the app (see `src/entities/catalog/model/catalogKeys.ts`).
- The signed manifest classifies itself: `releaseType` is `ordinary`
  or `removal-bearing`. A removal-bearing manifest must carry a signed
  `breakingChanges` section listing the removed devices, browser
  versions and templates; the app warns the user from that
  authenticated section before installing such a release. An ordinary
  manifest carrying removals is misclassified and rejected.

## Verification rules (as implemented in catalogVerify.ts)

- Parsing is strict: duplicate keys, trailing input, unescaped control
  characters, and unpaired UTF-16 surrogates (escaped or programmatic)
  are all rejected. Parsed objects are null-prototype, so a `__proto__`
  key is an ordinary property. The parser itself is the generic
  RFC 8785 layer and accepts every finite number; exactness is a
  schema rule — the manifest's integer-valued fields
  (`releaseSequence`, `schemaVersion`, artifact `sizeBytes` and
  `schemaVersion`) must be safe integers (|n| ≤ 2^53 − 1), and unsafe
  values in those fields are rejected whatever notation they use.
- Base64 (the envelope signature, the compiled-in public keys) is
  canonical: decoding then re-encoding must reproduce the input
  exactly.
- Points (the public key, the signature's R) must decode from a
  canonical encoding (y < p; the x = 0 / sign = 1 form rejected), lie
  on the curve, not be small-order points, and lie in the prime-order
  subgroup ([L]P = identity). The scalar S must satisfy S < L.
- The verification equation is delegated to the platform's WebCrypto
  Ed25519 where the runtime provides it (probed once at first use);
  the strictness checks above always run locally first, so acceptance
  rules are identical on every runtime. Where WebCrypto Ed25519 is
  absent, a pure-TypeScript implementation held to the same checks and
  the official RFC 8032 test vectors is used. Any platform error fails
  closed.

## Key custody (Karn's decision K-01, Option A)

- The private key exists in exactly two places: as a protected secret
  of the data repository's publishing environment, usable only by the
  restricted publishing workflow, and as Karn's offline backup.
- Publishing additionally requires Karn's explicit instruction for
  that specific release (decision K-02), enforced technically by a
  protected GitHub Actions environment with Karn as required reviewer;
  the signing secret is scoped to that environment and is unreachable
  from pull-request workflows and ordinary CI.
- The private key is never committed to any repository, never printed
  in logs, and never included in build artifacts. Only the public key
  is distributed (compiled into the app, one slot per key generation).

## Rotation

Two public-key slots are compiled into the app. To rotate: generate
the successor keypair under the same custody rules, ship an app build
that populates the second slot, wait for that build to be the floor,
then sign new catalog releases with the successor key. Rotation is
planned and gradual; it assumes the old key is still trusted during
the transition.

## Emergency revocation — what it actually does

Revocation is not rotation, and it is not instantaneous.

- Revoking a key means: a NEW app build is released whose compiled-in
  slots no longer trust that key, and catalog releases stop being
  signed with it.
- New builds are protected from the moment a user installs them.
- **Older installed builds remain exposed**: a build that still trusts
  the revoked key will still accept a catalog signed with it. There is
  no mechanism that reaches into already-installed apps and removes a
  compiled-in key, and this document does not claim one.
- If a key compromise is confirmed, the affected app versions are
  every released version whose slots trust that key. Users on those
  versions must be told, plainly, to update the app; until they do,
  their catalog trust still includes the revoked key.
- Independently of signing, every build keeps its bundled catalog
  (release-bundled and integrity-checked against compiled-in pins) as
  a permanent fallback, and a user can restore the bundled catalog
  from Settings at any time. A revoked key cannot remove that floor.

## What a signature does not prove

A valid signature proves the manifest was produced by whoever holds
the catalog private key and was not modified afterwards. It does not
prove the catalog data is correct, complete, or wise — that remains
the publishing workflow's validation and Karn's release authorization.
