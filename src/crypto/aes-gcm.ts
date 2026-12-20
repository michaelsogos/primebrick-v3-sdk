/**
 * aes-gcm — Web Crypto AES-256-GCM primitives (the node:crypto cipher purge,
 * arch-dynamic-port-fabric R.26 doctrine).
 *
 * Format contract — byte-exact with the node:createCipheriv era by
 * construction: subtle.encrypt emits `ciphertext ‖ 16-byte GCM tag` in one
 * buffer, which is exactly what the node-era code assembled by hand
 * (cipher.update ‖ final ‖ getAuthTag). Every stored ciphertext and wire
 * envelope written before the purge opens identically after it — a drift
 * here is data loss, never a refactor detail.
 *
 * Keys are imported once per key-material object (WeakMap cache): the key
 * provider's generation windows are long-lived, so import cost is paid once
 * per rotation, never per message.
 */

const keyCache = new WeakMap<Uint8Array, Promise<CryptoKey>>();

function importAesGcmKey(key: Uint8Array): Promise<CryptoKey> {
  let cached = keyCache.get(key);
  if (!cached) {
    cached = crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
    keyCache.set(key, cached);
  }
  return cached;
}

/** Seal plaintext — returns `ciphertext ‖ tag` exactly as the node era assembled. */
export async function aesGcmSeal(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const ck = await importAesGcmKey(key);
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, ck, plaintext as BufferSource);
  return new Uint8Array(out);
}

/** Open `ciphertext ‖ tag` — throws on tampering, GCM authentication is the integrity proof. */
export async function aesGcmOpen(key: Uint8Array, iv: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  const ck = await importAesGcmKey(key);
  const out = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, ck, sealed as BufferSource);
  return new Uint8Array(out);
}
