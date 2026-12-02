/** Trusted catalog signing keys (Phase 5.4.8.1).
 *
 *  Two public-key slots are compiled into the app so a compromised or
 *  retired key can be rotated without an emergency release: the verifier
 *  accepts a signed catalog manifest only when its key id names a slot
 *  whose public key is present here. Slot 2 is reserved for the next key
 *  and stays empty until a rotation is prepared.
 *
 *  Only public keys live in this file. The slot-1 private key is held as
 *  a protected secret of the data repository's publishing environment
 *  (Karn's decision K-01, Option A); Karn keeps an offline backup. The
 *  catalog keypair is separate from the Tauri updater keypair and the two
 *  must never be interchanged. See docs/catalog-signing-and-revocation.md
 *  for the custody, rotation and emergency-revocation rules — including
 *  the limit that revoking a key protects only app builds that no longer
 *  trust it. */

export interface CatalogPublicKeySlot {
  slot: number;
  /** The key id a signed manifest and its envelope must name, or null
   *  while the slot is unpopulated. */
  keyId: string | null;
  /** Raw 32-byte Ed25519 public key, base64; null while unpopulated. */
  publicKeyBase64: string | null;
}

export const CATALOG_PUBLIC_KEY_SLOTS: readonly CatalogPublicKeySlot[] = [
  {
    slot: 1,
    keyId: "nexora-catalog-1",
    publicKeyBase64: "rX3KuDDgiworoiYGN1zM8PxniW0KTaO763uatWBcLSk=",
  },
  { slot: 2, keyId: null, publicKeyBase64: null },
];

/** The trusted slot naming `keyId`, or null when no populated slot does.
 *  `slots` defaults to the compiled-in table; tests inject their own. */
export function catalogKeySlot(
  keyId: string,
  slots: readonly CatalogPublicKeySlot[] = CATALOG_PUBLIC_KEY_SLOTS,
): CatalogPublicKeySlot | null {
  for (const s of slots) {
    if (s.keyId !== null && s.keyId === keyId && s.publicKeyBase64 !== null) return s;
  }
  return null;
}
