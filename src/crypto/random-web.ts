/**
 * random-web — web-standard cryptographic randomness and byte encoding.
 *
 * The node:crypto purge layer (arch-dynamic-port-fabric R.26, user doctrine:
 * "togliersi dalle palle node per sempre"). These primitives are TRUE web
 * standards — identical semantics on Bun, Node ≥20, Deno, browsers — so the
 * consumers compile and run everywhere with zero compatibility surface.
 *
 * Byte-encoding parity contract: bytesToHex/bytesToBase64url/bytesToBase64
 * are byte-exact with node's Buffer.toString for every input (the parity
 * was probe-verified against node reference outputs in the lancelot purge
 * — same implementations). Existing stored digests and tokens never drift.
 */

/** Cryptographically secure random bytes — web-standard, sync. */
export function randomBytesWeb(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

const HEX = "0123456789abcdef";

/** Lowercase hex — byte-exact with Buffer.toString("hex"). */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += HEX[b >> 4]! + HEX[b & 0xf]!;
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64Padded(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : undefined;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : undefined;
    out += B64[a >> 2]!;
    out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    out += b === undefined ? "=" : B64[((b & 0xf) << 2) | ((c ?? 0) >> 6)]!;
    out += c === undefined ? "=" : B64[c & 0x3f]!;
  }
  return out;
}

/** Standard base64 — byte-exact with Buffer.toString("base64"). */
export function bytesToBase64(bytes: Uint8Array): string {
  return bytesToBase64Padded(bytes);
}

/** Unpadded base64url — byte-exact with Buffer.toString("base64url"). */
export function bytesToBase64url(bytes: Uint8Array): string {
  return bytesToBase64Padded(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Hex-decode — byte-exact inverse of bytesToHex. */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("hex string must have even length");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** base64-decode — byte-exact inverse of bytesToBase64 (accepts padded
 *  standard base64; base64url alphabet tolerated, padding optional). */
export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = clean.slice(i, i + 4);
    const v0 = B64.indexOf(chunk[0]!);
    const v1 = B64.indexOf(chunk[1]!);
    const v2 = chunk.length > 2 ? B64.indexOf(chunk[2]!) : -1;
    const v3 = chunk.length > 3 ? B64.indexOf(chunk[3]!) : -1;
    if (v0 < 0 || v1 < 0) throw new Error("invalid base64 input");
    out[o++] = (v0 << 2) | (v1 >> 4);
    if (v2 >= 0) out[o++] = ((v1 & 0xf) << 4) | (v2 >> 2);
    if (v3 >= 0) out[o++] = ((v2 & 3) << 6) | v3;
  }
  return out.subarray(0, o);
}
