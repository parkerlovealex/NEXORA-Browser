import {
  CATALOG_PUBLIC_KEY_SLOTS,
  catalogKeySlot,
  type CatalogPublicKeySlot,
} from "./catalogKeys.ts";

/** Signature verification for remotely delivered catalog manifests
 *  (Phase 5.4.8.1). Pure leaf — no DOM, no storage, no network — beside
 *  the bundled loader, which it does not modify: the bundled snapshot
 *  keeps its compiled-in pins and stays "release-bundled and
 *  integrity-checked, not signature-verified". This module serves only
 *  remote snapshots, and it authenticates the manifest alone; the
 *  manifest's own per-file hashes then anchor the remaining artifacts,
 *  which the loader's whole-snapshot validation checks in 5.4.8.3.
 *
 *  The signing contract (docs/catalog-signing-and-revocation.md):
 *    signed bytes = ASCII "nexora-catalog-manifest-v1" + 0x00
 *                   + the manifest's RFC 8785 canonical bytes
 *    envelope     = a detached JSON object {key_id, algorithm, signature}
 *                   whose key_id must equal the manifest's signing.keyId
 *                   and name a populated slot in catalogKeys.ts.
 *
 *  Verification is fail-closed, in this order: strict-parse the manifest
 *  (duplicate keys rejected) → canonicalize → the downloaded bytes must
 *  EQUAL the canonical form byte for byte → parse the envelope → key-id
 *  agreement and trusted-slot lookup → Ed25519 signature check → the
 *  signed fields' own semantics (release classification, and for a
 *  removal-bearing release the authenticated breaking-change lists the
 *  app will warn from). Any failure rejects the whole manifest. */

export interface CatalogBreakingChanges {
  removedDevices: string[];
  removedBrowserVersions: string[];
  removedTemplates: string[];
}

export type CatalogVerifyResult =
  | {
      ok: true;
      keyId: string;
      slot: number;
      releaseType: "ordinary" | "removal-bearing";
      breakingChanges: CatalogBreakingChanges | null;
      manifest: any;
    }
  | { ok: false; error: string };

const fail = (error: string): CatalogVerifyResult => ({ ok: false, error });

/* ------------------------- strict JSON parsing ------------------------- */

const MAX_DEPTH = 64;
const MAX_INPUT_BYTES = 1 << 20;

/** JSON.parse cannot see duplicate object keys, and a signature scheme
 *  whose parser tolerates them lets two readers disagree about what was
 *  signed. This recursive-descent parser accepts exactly the JSON
 *  grammar and rejects duplicate keys, trailing input, non-finite
 *  numbers and unescaped control characters. */
export function parseStrictJson(text: string): any {
  let pos = 0;
  const len = text.length;
  const err = (msg: string): Error => new Error(`strict JSON: ${msg} at offset ${pos}`);

  function skipWs(): void {
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  }

  function parseValue(depth: number): any {
    if (depth > MAX_DEPTH) throw err("nesting too deep");
    skipWs();
    if (pos >= len) throw err("unexpected end of input");
    const c = text[pos];
    if (c === "{") return parseObject(depth);
    if (c === "[") return parseArray(depth);
    if (c === '"') return parseString();
    if (c === "t") return literal("true", true);
    if (c === "f") return literal("false", false);
    if (c === "n") return literal("null", null);
    if (c === "-" || (c >= "0" && c <= "9")) return parseNumber();
    throw err(`unexpected character ${JSON.stringify(c)}`);
  }

  function literal(word: string, value: any): any {
    if (text.startsWith(word, pos)) {
      pos += word.length;
      return value;
    }
    throw err("invalid literal");
  }

  function parseObject(depth: number): any {
    pos++; // {
    // Null-prototype object: a "__proto__" key in the input must become
    // an ordinary own property, never a prototype mutation.
    const obj: Record<string, any> = Object.create(null);
    const seen = new Set<string>();
    skipWs();
    if (text[pos] === "}") {
      pos++;
      return obj;
    }
    for (;;) {
      skipWs();
      if (text[pos] !== '"') throw err("object key must be a string");
      const key = parseString();
      if (seen.has(key)) throw err(`duplicate key ${JSON.stringify(key)}`);
      seen.add(key);
      skipWs();
      if (text[pos] !== ":") throw err("expected ':' after object key");
      pos++;
      obj[key] = parseValue(depth + 1);
      skipWs();
      if (text[pos] === ",") {
        pos++;
        continue;
      }
      if (text[pos] === "}") {
        pos++;
        return obj;
      }
      throw err("expected ',' or '}' in object");
    }
  }

  function parseArray(depth: number): any[] {
    pos++; // [
    const arr: any[] = [];
    skipWs();
    if (text[pos] === "]") {
      pos++;
      return arr;
    }
    for (;;) {
      arr.push(parseValue(depth + 1));
      skipWs();
      if (text[pos] === ",") {
        pos++;
        continue;
      }
      if (text[pos] === "]") {
        pos++;
        return arr;
      }
      throw err("expected ',' or ']' in array");
    }
  }

  function parseString(): string {
    pos++; // opening quote
    let out = "";
    for (;;) {
      if (pos >= len) throw err("unterminated string");
      const code = text.charCodeAt(pos);
      if (code === 0x22) {
        pos++;
        return out;
      }
      if (code === 0x5c) {
        pos++;
        if (pos >= len) throw err("unterminated escape");
        const e = text[pos];
        if (e === '"' || e === "\\" || e === "/") out += e;
        else if (e === "b") out += "\b";
        else if (e === "f") out += "\f";
        else if (e === "n") out += "\n";
        else if (e === "r") out += "\r";
        else if (e === "t") out += "\t";
        else if (e === "u") {
          const hex = text.slice(pos + 1, pos + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw err("invalid \\u escape");
          const unit = parseInt(hex, 16);
          pos += 4;
          if (unit >= 0xd800 && unit <= 0xdbff) {
            // A high surrogate is only valid as half of an escaped pair.
            if (text[pos + 1] !== "\\" || text[pos + 2] !== "u") {
              throw err("unpaired high surrogate in string");
            }
            const hex2 = text.slice(pos + 3, pos + 7);
            if (!/^[0-9a-fA-F]{4}$/.test(hex2)) throw err("invalid \\u escape");
            const low = parseInt(hex2, 16);
            if (low < 0xdc00 || low > 0xdfff) throw err("unpaired high surrogate in string");
            out += String.fromCharCode(unit, low);
            pos += 6;
          } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            throw err("unpaired low surrogate in string");
          } else {
            out += String.fromCharCode(unit);
          }
        } else throw err(`invalid escape '\\${e}'`);
        pos++;
        continue;
      }
      if (code < 0x20) throw err("unescaped control character in string");
      out += text[pos];
      pos++;
    }
  }

  function parseNumber(): number {
    const start = pos;
    if (text[pos] === "-") pos++;
    if (text[pos] === "0") pos++;
    else if (text[pos] >= "1" && text[pos] <= "9") {
      while (text[pos] >= "0" && text[pos] <= "9") pos++;
    } else throw err("invalid number");
    if (text[pos] === ".") {
      pos++;
      if (!(text[pos] >= "0" && text[pos] <= "9")) throw err("invalid fraction");
      while (text[pos] >= "0" && text[pos] <= "9") pos++;
    }
    if (text[pos] === "e" || text[pos] === "E") {
      pos++;
      if (text[pos] === "+" || text[pos] === "-") pos++;
      if (!(text[pos] >= "0" && text[pos] <= "9")) throw err("invalid exponent");
      while (text[pos] >= "0" && text[pos] <= "9") pos++;
    }
    const value = Number(text.slice(start, pos));
    if (!Number.isFinite(value)) throw err("number out of range");
    // Deliberately no safe-integer rejection here: this parser is the
    // generic RFC 8785 layer and must accept every finite IEEE-754
    // number (1e21 included). Exactness for the manifest's semantic
    // integer fields is enforced at the schema layer of
    // verifySignedCatalogManifest, which rejects unsafe values in
    // those fields regardless of their numeric notation.
    return value;
  }

  const value = parseValue(0);
  skipWs();
  if (pos !== len) throw err("trailing characters after the JSON value");
  return value;
}

/* --------------------- RFC 8785 canonicalization ----------------------- */

/** Canonical JSON per RFC 8785 (JCS): object keys sorted by UTF-16 code
 *  unit, no whitespace, strings escaped exactly as JSON.stringify escapes
 *  them, numbers serialized by the ECMAScript Number algorithm — which
 *  is what the RFC normatively references, and what String(number) does
 *  in this runtime. Non-finite numbers have no canonical form. */
export function canonicalizeJson(value: any): string {
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonical JSON: non-finite number");
    return String(value);
  }
  if (typeof value === "string") {
    // JSON.stringify emits lone surrogates as \udXXX escapes; a string
    // containing one has no well-formed canonical form, so refuse it
    // rather than canonicalize an ill-formed string.
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) {
          throw new Error("canonical JSON: unpaired surrogate in string");
        }
        i++;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        throw new Error("canonical JSON: unpaired surrogate in string");
      }
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(",")}}`;
  }
  throw new Error(`canonical JSON: unsupported type ${typeof value}`);
}

/* ------------------------------ Ed25519 -------------------------------- */

const FIELD_P = (1n << 255n) - 19n;
const GROUP_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const SQRT_M1 = modPow(2n, (FIELD_P - 1n) / 4n, FIELD_P);
const BASE_X = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const BASE_Y = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function modInv(a: bigint, mod: bigint): bigint {
  return modPow(a, mod - 2n, mod);
}

/** d = -121665/121666 mod p, computed once. */
let cachedD: bigint | null = null;
function curveD(): bigint {
  if (cachedD === null) {
    cachedD = ((FIELD_P - 121665n) * modInv(121666n, FIELD_P)) % FIELD_P;
  }
  return cachedD;
}

interface ExtPoint {
  x: bigint;
  y: bigint;
  t: bigint;
  z: bigint;
}

const toExt = (x: bigint, y: bigint): ExtPoint => ({ x, y, t: (x * y) % FIELD_P, z: 1n });

function pointAdd(p: ExtPoint, q: ExtPoint): ExtPoint {
  const d2 = (2n * curveD()) % FIELD_P;
  const a = ((p.y - p.x + FIELD_P) % FIELD_P) * ((q.y - q.x + FIELD_P) % FIELD_P) % FIELD_P;
  const b = ((p.y + p.x) % FIELD_P) * ((q.y + q.x) % FIELD_P) % FIELD_P;
  const c = d2 * p.t % FIELD_P * q.t % FIELD_P;
  const dd = 2n * p.z % FIELD_P * q.z % FIELD_P;
  const e = (b - a + FIELD_P) % FIELD_P;
  const f = (dd - c + FIELD_P) % FIELD_P;
  const g = (dd + c) % FIELD_P;
  const h = (b + a) % FIELD_P;
  return { x: (e * f) % FIELD_P, y: (g * h) % FIELD_P, t: (e * h) % FIELD_P, z: (f * g) % FIELD_P };
}

function pointDouble(p: ExtPoint): ExtPoint {
  const a = p.x * p.x % FIELD_P;
  const b = p.y * p.y % FIELD_P;
  const c = 2n * p.z % FIELD_P * p.z % FIELD_P;
  const dd = (FIELD_P - a) % FIELD_P;
  const e = ((p.x + p.y) % FIELD_P) ** 2n % FIELD_P;
  const eFull = (e - a - b + 2n * FIELD_P) % FIELD_P;
  const g = (dd + b) % FIELD_P;
  const f = (g - c + FIELD_P) % FIELD_P;
  const h = (dd - b + FIELD_P) % FIELD_P;
  return { x: (eFull * f) % FIELD_P, y: (g * h) % FIELD_P, t: (eFull * h) % FIELD_P, z: (f * g) % FIELD_P };
}

function scalarMult(point: ExtPoint, scalar: bigint): ExtPoint {
  let acc: ExtPoint = { x: 0n, y: 1n, t: 0n, z: 1n };
  let addend = point;
  let s = scalar;
  while (s > 0n) {
    if (s & 1n) acc = pointAdd(acc, addend);
    addend = pointDouble(addend);
    s >>= 1n;
  }
  return acc;
}

/** Decompress an Ed25519 point from its 32-byte encoding, or null when
 *  the bytes name no curve point. */
function pointDecode(bytes: Uint8Array): ExtPoint | null {
  if (bytes.length !== 32) return null;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const sign = (y >> 255n) & 1n;
  y &= (1n << 255n) - 1n;
  if (y >= FIELD_P) return null;
  const y2 = y * y % FIELD_P;
  const xx = (y2 - 1n + FIELD_P) % FIELD_P * modInv((curveD() * y2 + 1n) % FIELD_P, FIELD_P) % FIELD_P;
  let x = modPow(xx, (FIELD_P + 3n) / 8n, FIELD_P);
  if ((x * x - xx + FIELD_P) % FIELD_P !== 0n) {
    x = x * SQRT_M1 % FIELD_P;
    if ((x * x - xx + FIELD_P) % FIELD_P !== 0n) return null;
  }
  if (x === 0n && sign === 1n) return null; // non-canonical: -0 is not 0
  if ((x & 1n) !== sign) x = (FIELD_P - x) % FIELD_P;
  return toExt(x, y);
}

function leInt(bytes: Uint8Array): bigint {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
  return v;
}

async function sha512(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await crypto.subtle.digest("SHA-512", bytes as BufferSource));
  } catch {
    return null;
  }
}

/** True when the point has small order (1, 2, 4 or 8): eight times the
 *  point is the identity. Prime-order points never satisfy this. */
function isSmallOrder(point: ExtPoint): boolean {
  const p8 = scalarMult(point, 8n);
  return p8.x === 0n && p8.y === p8.z;
}

/** Decode a point for verification duty: the encoding must be canonical
 *  (pointDecode already rejects y >= p and the x = 0 / sign = 1 form),
 *  the point must be on the curve, it must not be a small-order point,
 *  and it must lie in the prime-order subgroup ([L]P = identity). The
 *  subgroup check is not implied by the small-order check: a point can
 *  mix a prime-subgroup component with a torsion component, passing
 *  [8]P != identity while still sitting outside the subgroup. Both
 *  checks together characterize exactly the prime-order subgroup (the
 *  identity itself is excluded by the small-order check). */
function decodeCheckedPoint(bytes: Uint8Array): ExtPoint | null {
  const point = pointDecode(bytes);
  if (point === null || isSmallOrder(point)) return null;
  const lTimes = scalarMult(point, GROUP_L);
  if (lTimes.x !== 0n || lTimes.y !== lTimes.z) return null;
  return point;
}

/** RFC 8032 verification: [S]B == R + [H(R,A,M)]A, with S < L, canonical
 *  point encodings, and small-order points rejected. This pure
 *  TypeScript path is the fallback for runtimes without WebCrypto
 *  Ed25519 and the reference the platform path is cross-checked
 *  against in the test suite. */
export async function verifyEd25519PureTs(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const rBytes = signature.subarray(0, 32);
  const s = leInt(signature.subarray(32, 64));
  if (s >= GROUP_L) return false;
  const aPoint = decodeCheckedPoint(publicKey);
  const rPoint = decodeCheckedPoint(rBytes);
  if (aPoint === null || rPoint === null) return false;
  const digestInput = new Uint8Array(32 + 32 + message.length);
  digestInput.set(rBytes, 0);
  digestInput.set(publicKey, 32);
  digestInput.set(message, 64);
  const hash = await sha512(digestInput);
  if (hash === null) return false;
  const h = leInt(hash) % GROUP_L;
  const left = scalarMult(toExt(BASE_X, BASE_Y), s);
  const right = pointAdd(rPoint, scalarMult(aPoint, h));
  return (
    (left.x * right.z) % FIELD_P === (right.x * left.z) % FIELD_P &&
    (left.y * right.z) % FIELD_P === (right.y * left.z) % FIELD_P
  );
}

let webCryptoProbe: Promise<boolean> | null = null;

/** Whether this runtime's WebCrypto implements Ed25519 (probed once,
 *  with the canonical base-point encoding as a known-valid key). */
function webCryptoEd25519Available(): Promise<boolean> {
  webCryptoProbe ??= (async () => {
    try {
      if (typeof crypto === "undefined" || !crypto.subtle?.importKey) return false;
      const probe = new Uint8Array(32).fill(0x66);
      probe[0] = 0x58;
      await crypto.subtle.importKey("raw", probe as BufferSource, "Ed25519", false, ["verify"]);
      return true;
    } catch {
      return false;
    }
  })();
  return webCryptoProbe;
}

/** The Ed25519 verification entry point. The canonical-encoding and
 *  small-order checks always run locally first, so strictness is
 *  identical on every runtime; the verification equation itself is
 *  delegated to the platform's WebCrypto Ed25519 where the runtime
 *  provides it (an established, maintained implementation), and falls
 *  back to verifyEd25519PureTs where it does not. Any platform error
 *  fails closed. */
export async function verifyEd25519Signature(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  if (decodeCheckedPoint(publicKey) === null) return false;
  if (decodeCheckedPoint(signature.subarray(0, 32)) === null) return false;
  // Canonical S, enforced here — before either engine is chosen — so
  // the platform path never has to be trusted to reject S >= L itself.
  // (The pure-TS path repeats the check as defense in depth.)
  if (leInt(signature.subarray(32, 64)) >= GROUP_L) return false;
  if (await webCryptoEd25519Available()) {
    try {
      const key = await crypto.subtle.importKey(
        "raw",
        publicKey as BufferSource,
        "Ed25519",
        false,
        ["verify"],
      );
      return await crypto.subtle.verify(
        "Ed25519",
        key,
        signature as BufferSource,
        message as BufferSource,
      );
    } catch {
      return false;
    }
  }
  return verifyEd25519PureTs(publicKey, message, signature);
}

/* --------------------------- the verifier ------------------------------ */

const DOMAIN_SEPARATOR = "nexora-catalog-manifest-v1";

function decodeBase64Strict(text: string): Uint8Array | null {
  if (typeof text !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    return null;
  }
  try {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    // Canonical encoding only: re-encoding the decoded bytes must
    // reproduce the input exactly (this refuses non-zero trailing bits
    // in the final character, which atob silently ignores).
    if (btoa(bin) !== text) return null;
    return out;
  } catch {
    return null;
  }
}

const isStrArr = (v: any): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");

/** Verify a remote catalog manifest against its detached signature
 *  envelope. See the module header for the contract and the order of
 *  checks; every failure is a rejection of the whole manifest. */
export async function verifySignedCatalogManifest(
  manifestBytes: Uint8Array,
  envelopeBytes: Uint8Array,
  slots: readonly CatalogPublicKeySlot[] = CATALOG_PUBLIC_KEY_SLOTS,
): Promise<CatalogVerifyResult> {
  if (manifestBytes.length === 0 || manifestBytes.length > MAX_INPUT_BYTES) {
    return fail("manifest size out of bounds");
  }
  if (envelopeBytes.length === 0 || envelopeBytes.length > 16 * 1024) {
    return fail("envelope size out of bounds");
  }
  let manifestText: string;
  let envelopeText: string;
  try {
    manifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes);
    envelopeText = new TextDecoder("utf-8", { fatal: true }).decode(envelopeBytes);
  } catch {
    return fail("manifest or envelope is not valid UTF-8");
  }

  let manifest: any;
  try {
    manifest = parseStrictJson(manifestText);
  } catch (e) {
    return fail(`manifest rejected: ${(e as Error).message}`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return fail("manifest is not a JSON object");
  }

  let canonicalBytes: Uint8Array;
  try {
    canonicalBytes = new TextEncoder().encode(canonicalizeJson(manifest));
  } catch (e) {
    return fail(`manifest cannot be canonicalized: ${(e as Error).message}`);
  }
  if (
    canonicalBytes.length !== manifestBytes.length ||
    !canonicalBytes.every((b, i) => b === manifestBytes[i])
  ) {
    return fail("manifest bytes are not the canonical form of their content");
  }

  let envelope: any;
  try {
    envelope = parseStrictJson(envelopeText);
  } catch (e) {
    return fail(`envelope rejected: ${(e as Error).message}`);
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return fail("envelope is not a JSON object");
  }
  if (envelope.algorithm !== "ed25519") return fail("envelope algorithm is not ed25519");
  if (typeof envelope.key_id !== "string" || envelope.key_id === "") {
    return fail("envelope key_id is missing");
  }
  const signature = decodeBase64Strict(envelope.signature);
  if (signature === null || signature.length !== 64) {
    return fail("envelope signature is not a 64-byte base64 Ed25519 signature");
  }

  const signing = manifest.signing;
  if (!signing || typeof signing !== "object" || Array.isArray(signing)) {
    return fail("manifest has no signing block");
  }
  if (signing.keyId !== envelope.key_id) {
    return fail("manifest signing.keyId does not match the envelope key_id");
  }
  const slot = catalogKeySlot(envelope.key_id, slots);
  if (slot === null) return fail(`untrusted catalog key id: ${envelope.key_id}`);
  const publicKey = decodeBase64Strict(slot.publicKeyBase64 as string);
  if (publicKey === null || publicKey.length !== 32) {
    return fail("trusted slot holds a malformed public key");
  }

  const message = new Uint8Array(canonicalBytes.length + DOMAIN_SEPARATOR.length + 1);
  message.set(new TextEncoder().encode(DOMAIN_SEPARATOR), 0);
  message[DOMAIN_SEPARATOR.length] = 0;
  message.set(canonicalBytes, DOMAIN_SEPARATOR.length + 1);
  if (!(await verifyEd25519Signature(publicKey, message, signature))) {
    return fail("Ed25519 signature does not verify");
  }

  if (signing.status !== "signed") return fail("manifest signing.status is not 'signed'");
  if (signing.algorithm !== "ed25519") return fail("manifest signing.algorithm is not ed25519");

  // Integer-field schema: the fields the update logic will compare and
  // order by must be exact integers. The generic parser accepts any
  // finite number (RFC 8785), so exactness is enforced here, at the
  // schema layer: unsafe integers (in any notation — a value written
  // as 9007199254740993 rounds to the unsafe 9007199254740992 and is
  // refused here; written exactly, it already failed the canonical
  // byte comparison), non-integers, negatives and missing values are
  // all rejected in the fields that carry semantics.
  const isSafeInt = (v: any): v is number =>
    typeof v === "number" && Number.isSafeInteger(v);
  if (typeof manifest.catalogReleaseId !== "string" || manifest.catalogReleaseId === "") {
    return fail("manifest catalogReleaseId is missing");
  }
  if (!isSafeInt(manifest.releaseSequence) || manifest.releaseSequence < 0) {
    return fail("manifest releaseSequence is not a non-negative safe integer");
  }
  if (!isSafeInt(manifest.schemaVersion) || manifest.schemaVersion < 1) {
    return fail("manifest schemaVersion is not a positive safe integer");
  }
  const artifacts = manifest.artifacts;
  if (artifacts !== undefined && artifacts !== null) {
    if (typeof artifacts !== "object" || Array.isArray(artifacts)) {
      return fail("manifest artifacts section is malformed");
    }
    for (const [key, entry] of Object.entries(artifacts as Record<string, any>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return fail("manifest artifacts section is malformed");
      }
      if (entry.sizeBytes !== undefined && (!isSafeInt(entry.sizeBytes) || entry.sizeBytes < 0)) {
        return fail("artifact sizeBytes is not a non-negative safe integer");
      }
      if (
        entry.schemaVersion !== undefined &&
        (!isSafeInt(entry.schemaVersion) || entry.schemaVersion < 1)
      ) {
        return fail("artifact schemaVersion is not a positive safe integer");
      }
      // The unified catalog entry (unified-catalog discovery update)
      // additionally binds the dataset's internal checksum into the
      // signed manifest: without a well-formed datasetChecksum the
      // entry authenticates nothing, so it is required here, at the
      // signature layer — the loader then recomputes the checksum
      // from the dataset bytes and compares.
      if (
        key === "uaCatalog" &&
        (typeof entry.datasetChecksum !== "string" ||
          !/^[0-9a-f]{64}$/.test(entry.datasetChecksum))
      ) {
        return fail("uaCatalog datasetChecksum is missing or malformed");
      }
    }
  }

  const releaseType = manifest.releaseType;
  if (releaseType !== "ordinary" && releaseType !== "removal-bearing") {
    return fail("manifest releaseType is missing or not a known classification");
  }
  let breakingChanges: CatalogBreakingChanges | null = null;
  const bc = manifest.breakingChanges;
  if (releaseType === "removal-bearing") {
    if (!bc || typeof bc !== "object" || Array.isArray(bc)) {
      return fail("removal-bearing manifest carries no breakingChanges section");
    }
    if (!isStrArr(bc.removedDevices) || !isStrArr(bc.removedBrowserVersions) || !isStrArr(bc.removedTemplates)) {
      return fail("breakingChanges lists are missing or malformed");
    }
    if (
      bc.removedDevices.length + bc.removedBrowserVersions.length + bc.removedTemplates.length ===
      0
    ) {
      return fail("removal-bearing manifest lists no removals");
    }
    breakingChanges = {
      removedDevices: [...bc.removedDevices],
      removedBrowserVersions: [...bc.removedBrowserVersions],
      removedTemplates: [...bc.removedTemplates],
    };
  } else if (bc !== undefined && bc !== null) {
    if (
      typeof bc !== "object" ||
      Array.isArray(bc) ||
      !isStrArr(bc.removedDevices ?? []) ||
      !isStrArr(bc.removedBrowserVersions ?? []) ||
      !isStrArr(bc.removedTemplates ?? []) ||
      (bc.removedDevices?.length ?? 0) +
        (bc.removedBrowserVersions?.length ?? 0) +
        (bc.removedTemplates?.length ?? 0) >
        0
    ) {
      return fail("ordinary manifest carries removals in its breakingChanges section");
    }
  }

  return {
    ok: true,
    keyId: envelope.key_id,
    slot: slot.slot,
    releaseType,
    breakingChanges,
    manifest,
  };
}