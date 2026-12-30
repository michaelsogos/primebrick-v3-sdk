/**
 * ed25519-web — Web Crypto ed25519 signature primitives (RFC 8032), the
 * reference implementation of the `signature-ed25519` fabric contract
 * (primebrick-v3-fabric-spec spec/signature-ed25519.md).
 *
 * Contract pinned byte-exact by the golden corpus:
 * - seeds are 32 raw bytes, public keys 32 raw bytes, signatures 64 raw
 *   bytes — deterministic: same key + same message = same signature, always;
 * - verify mismatch is boolean false, NEVER an exception — exceptions are
 *   reserved for malformed input lengths and carry stable machine codes;
 * - fingerprint = lowercase hex SHA-256 of the raw 32-byte public key.
 *
 * Web Crypto cannot import a raw ed25519 seed directly: the seed is wrapped
 * in the fixed PKCS#8 v1 prefix for curve ed25519 (RFC 8410) — a pure byte
 * concatenation, no key material transformation. Verified byte-exact against
 * python cryptography and rust ed25519-dalek in the design probes
 * (arch-module-certification §3.6): same seed, same signature, bit for bit.
 *
 * Async is honest physics here, same doctrine as hmac-web: every consumer
 * is a network-adjacent path (install-time verification, boot challenge)
 * where the microtask cost is noise. Key imports are cached per key-material
 * object (WeakMap) — verifications repeat per trusted key, never pay import
 * cost twice.
 */

import { base64ToBytes, bytesToHex, hexToBytes } from "./random-web.js";

export class Ed25519InputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "Ed25519InputError";
    this.code = code;
  }
}

function assertLength(bytes: Uint8Array, expected: number, code: string, what: string): void {
  if (bytes.length !== expected) {
    throw new Ed25519InputError(code, `${what} must be exactly ${expected} bytes, got ${bytes.length}`);
  }
}

/** Fixed PKCS#8 v1 DER prefix wrapping a raw 32-byte ed25519 seed (RFC 8410). */
const PKCS8_ED25519_PREFIX = hexToBytes("302e020100300506032b657004220420");

function seedToPkcs8(seed: Uint8Array): Uint8Array {
  const out = new Uint8Array(PKCS8_ED25519_PREFIX.length + seed.length);
  out.set(PKCS8_ED25519_PREFIX, 0);
  out.set(seed, PKCS8_ED25519_PREFIX.length);
  return out;
}

const signingKeyCache = new WeakMap<Uint8Array, Promise<CryptoKey>>();
const verifyKeyCache = new WeakMap<Uint8Array, Promise<CryptoKey>>();

function importSigningKey(seed: Uint8Array): Promise<CryptoKey> {
  let cached = signingKeyCache.get(seed);
  if (!cached) {
    cached = crypto.subtle.importKey("pkcs8", seedToPkcs8(seed) as BufferSource, { name: "Ed25519" }, true, ["sign"]);
    signingKeyCache.set(seed, cached);
  }
  return cached;
}

function importVerifyKey(pub: Uint8Array): Promise<CryptoKey> {
  let cached = verifyKeyCache.get(pub);
  if (!cached) {
    cached = crypto.subtle.importKey("raw", pub as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    verifyKeyCache.set(pub, cached);
  }
  return cached;
}

/** Derive the raw 32-byte public key from a raw 32-byte seed.
 *  Throws Ed25519InputError ED25519_INVALID_SEED_LENGTH on malformed input. */
export async function ed25519PublicFromSeed(seed: Uint8Array): Promise<Uint8Array> {
  assertLength(seed, 32, "ED25519_INVALID_SEED_LENGTH", "ed25519 seed");
  const key = await importSigningKey(seed);
  // the JWK x parameter of an OKP key IS the raw public key bytes,
  // base64url-encoded (RFC 8037) — no exportKey("raw") exists for private keys.
  const jwk = await crypto.subtle.exportKey("jwk", key);
  const pub = base64ToBytes(jwk.x!);
  assertLength(pub, 32, "ED25519_INVALID_PUBLIC_KEY_LENGTH", "derived public key");
  return pub;
}

/** Sign message bytes with a raw 32-byte seed — deterministic RFC 8032,
 *  same input always yields the same 64-byte signature.
 *  Throws Ed25519InputError ED25519_INVALID_SEED_LENGTH on malformed input. */
export async function ed25519Sign(seed: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  assertLength(seed, 32, "ED25519_INVALID_SEED_LENGTH", "ed25519 seed");
  const key = await importSigningKey(seed);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key, message as BufferSource);
  return new Uint8Array(sig);
}

/** Verify a signature — boolean false on ANY mismatch (tampered message,
 *  tampered signature, wrong key): verification failure is an ordinary
 *  outcome, never an exception. Throws Ed25519InputError only on malformed
 *  input lengths (pub != 32, sig != 64 bytes). */
export async function ed25519Verify(pub: Uint8Array, message: Uint8Array, sig: Uint8Array): Promise<boolean> {
  assertLength(pub, 32, "ED25519_INVALID_PUBLIC_KEY_LENGTH", "ed25519 public key");
  assertLength(sig, 64, "ED25519_INVALID_SIGNATURE_LENGTH", "ed25519 signature");
  const key = await importVerifyKey(pub);
  return crypto.subtle.verify({ name: "Ed25519" }, key, sig as BufferSource, message as BufferSource);
}

/** The operator-facing fingerprint: lowercase hex SHA-256 of the raw
 *  32-byte public key — 64 chars, the string compared at install time (TOFU).
 *  Throws Ed25519InputError ED25519_INVALID_PUBLIC_KEY_LENGTH on malformed input. */
export async function ed25519FingerprintHex(pub: Uint8Array): Promise<string> {
  assertLength(pub, 32, "ED25519_INVALID_PUBLIC_KEY_LENGTH", "ed25519 public key");
  const digest = await crypto.subtle.digest("SHA-256", pub as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}
