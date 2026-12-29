/**
 * SHA-256 hashing for API keys.
 *
 * API keys are never stored in plaintext. The `api_keys` table stores only
 * the SHA-256 hash. This module provides the hashing function used by both
 * the key generation side (BE admin UI) and the verification side (SDK
 * verifyApiKey()).
 *
 * Runtime-agnostic: prefers `Bun.CryptoHasher` (native, sync) when the
 * process runs on Bun — which is every US microservice — and falls back to
 * `node:crypto` on Node (the BE today). Signature stays sync either way.
 */

import { sha256HexWeb } from "../crypto/hmac-web.js";
import { randomBytesWeb } from "../crypto/random-web.js";

/**
 * Hash an API key string using SHA-256.
 * Returns a hex-encoded string.
 *
 * Async Web Crypto (the node:crypto purge — R.26 doctrine): byte-identical
 * digests by algorithm definition, so every stored key hash verifies after
 * the purge. Async cost is noise — this runs once per API-key-authenticated
 * request, beside the network round-trip it gates.
 */
export async function hashApiKey(key: string): Promise<string> {
  return sha256HexWeb(key);
}

/**
 * Generate a new random API key string.
 * Format: `pbk_<48 random hex chars>` — 24 bytes of WebCrypto entropy,
 * runtime-agnostic (the node:crypto purge doctrine, same as hashApiKey).
 * The prefix exposed for display is the first 12 chars (`pbk_` + 8 hex):
 * enough to recognize a key in a list, useless for authentication.
 */
export function generateApiKey(): { key: string; prefix: string } {
  const bytes = randomBytesWeb(24);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const key = `pbk_${hex}`;
  return { key, prefix: key.slice(0, 12) };
}
