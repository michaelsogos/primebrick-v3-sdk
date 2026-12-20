/**
 * hmac-web — Web Crypto SHA-256 digest and HMAC primitives (the node:crypto
 * hash/hmac purge, arch-dynamic-port-fabric R.26 doctrine).
 *
 * Byte-parity contract: SHA-256 and HMAC-SHA256 outputs are defined by the
 * algorithm, not the library — every digest and signature produced before
 * the purge verifies identically after it. Key imports are cached per
 * key-material object (WeakMap): derivations and verifications repeat per
 * generation windows, so import cost is paid once, never per operation.
 *
 * Async is honest physics here: every consumer is a network-adjacent path
 * (per-request signing/verification, cache entries beside redis round-trips)
 * where the microtask cost is noise against the I/O it accompanies.
 */

import { bytesToHex } from "./random-web.js";

const hmacKeyCache = new WeakMap<Uint8Array, Promise<CryptoKey>>();

function importHmacKey(key: Uint8Array): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(key);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      key as BufferSource,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    hmacKeyCache.set(key, cached);
  }
  return cached;
}

/** SHA-256 hex digest — byte-exact with node createHash("sha256"). */
export async function sha256HexWeb(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const out = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return bytesToHex(new Uint8Array(out));
}

/** HMAC-SHA256 raw bytes — for key derivation chains. */
export async function hmacSha256Web(key: Uint8Array, data: string | Uint8Array): Promise<Uint8Array> {
  const ck = await importHmacKey(key);
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const out = await crypto.subtle.sign("HMAC", ck, bytes as BufferSource);
  return new Uint8Array(out);
}

/** HMAC-SHA256 hex — byte-exact with node createHmac("sha256", key). */
export async function hmacSha256HexWeb(key: Uint8Array, data: string | Uint8Array): Promise<string> {
  return bytesToHex(await hmacSha256Web(key, data));
}

/**
 * Constant-time byte comparison — the timingSafeEqual replacement. Pure JS:
 * XOR-accumulate over the full length, never short-circuit on a mismatch.
 * Length inequality is leaked by construction (acceptable — signatures and
 * digests are fixed-length in every caller). The JIT cannot eliminate the
 * loop because the accumulator escapes into the return value.
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
