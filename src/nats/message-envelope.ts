/**
 * Message envelope — AEAD encryption for NATS payloads (WP-A, arch/nats-durability).
 *
 * Every durable/ephemeral message crossing the fabric is sealed inside an
 * encrypted envelope: the business payload AND the sensitive user-auth headers
 * travel in ciphertext; only non-confidential transport metadata (otel trace,
 * job correlation ids, identity stamps) stays in cleartext NATS headers.
 *
 * Wire format (ext-json):
 *   { enc: 1, gen: N, iv: b64url(12B), data: b64url(ciphertext || 16B GCM tag) }
 * where plaintext = extJsonStringify({ p: payload, h: sensitiveHeaders }).
 *
 * Properties:
 * - AES-256-GCM: confidentiality AND integrity — a ciphertext that decrypts was
 *   necessarily produced by a key holder (no separate freshness/forgery header).
 * - Decryption failure NEVER delivers to handlers: tampered or foreign messages
 *   are rejected at the plumbing layer.
 */
import { randomBytesWeb, bytesToBase64url, base64ToBytes } from "../crypto/random-web.js";
import { aesGcmSeal, aesGcmOpen } from "../crypto/aes-gcm.js";
import { extJsonStringify, extJsonParse } from "../json/ext-json.js";

export const ENVELOPE_MARKER = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface MessageEnvelope {
  enc: typeof ENVELOPE_MARKER;
  gen: number;
  iv: string;
  data: string;
}

export interface OpenedEnvelope {
  payload: unknown;
  headers: Record<string, string>;
}

/** Type guard — a parsed wire object is an encrypted envelope. */
export function isEnvelope(parsed: unknown): parsed is MessageEnvelope {
  if (typeof parsed !== "object" || parsed === null) return false;
  const o = parsed as Record<string, unknown>;
  // ext-json wire contract: ALL integer-valued numbers parse back to bigint —
  // enc/gen arrive as bigint, so compare through Number().
  const genOk = typeof o.gen === "number" || typeof o.gen === "bigint";
  return Number(o.enc) === ENVELOPE_MARKER && genOk && typeof o.iv === "string" && typeof o.data === "string";
}

/**
 * Seal payload + sensitive headers into the wire envelope string.
 * `key` is the 32-byte generation key from the MessageKeyProvider.
 */
export async function sealEnvelope(
  key: Uint8Array,
  generation: number,
  payload: unknown,
  headers: Record<string, string>,
): Promise<string> {
  const iv = randomBytesWeb(IV_BYTES);
  const plaintext = extJsonStringify({ p: payload ?? null, h: headers });
  // Web Crypto emits ciphertext‖tag in one buffer — byte-exact with the
  // node-era manual assembly (update ‖ final ‖ getAuthTag).
  const sealed = await aesGcmSeal(key, iv, new TextEncoder().encode(plaintext));
  return extJsonStringify({
    enc: ENVELOPE_MARKER,
    gen: generation,
    iv: bytesToBase64url(iv),
    data: bytesToBase64url(sealed),
  } satisfies MessageEnvelope);
}

export class MessageKeyUnknownError extends Error {
  constructor(generation: number) {
    super(`MESSAGE_KEY_GENERATION_UNKNOWN: no key available for generation ${generation}`);
    this.name = "MessageKeyUnknownError";
  }
}

export class MessagePlaintextRejectedError extends Error {
  constructor() {
    super("MESSAGE_PLAINTEXT_REJECTED: inbound payload is not a sealed envelope — plaintext on the NATS wire is rejected by construction");
    this.name = "MessagePlaintextRejectedError";
  }
}

export class MessageIntegrityViolationError extends Error {
  constructor() {
    super("MESSAGE_INTEGRITY_VIOLATION: ciphertext failed GCM authentication — tampered or foreign");
    this.name = "MessageIntegrityViolationError";
  }
}

/**
 * Open a wire envelope. `keyResolver` maps a generation to its 32-byte key
 * (or null when the generation is outside the retained key window).
 * Throws MessageKeyUnknownError / MessageIntegrityViolationError — callers
 * must never fall back to delivering undecryptable content.
 */
/** Decrypt to the RAW plaintext string — never parsed. Shared by open
 *  (which parses the frame) and rewrap (which must never). */
async function decryptRawPlaintext(envelope: MessageEnvelope, key: Uint8Array): Promise<string> {
  const sealed = base64ToBytes(envelope.data);
  const iv = base64ToBytes(envelope.iv);
  try {
    // subtle.decrypt authenticates tag-in-tail internally — the same proof,
    // no manual tag splitting needed (kept for wire-format documentation).
    return new TextDecoder().decode(await aesGcmOpen(key, iv, sealed));
  } catch {
    throw new MessageIntegrityViolationError();
  }
}

export async function openEnvelope(
  envelope: MessageEnvelope,
  keyResolver: (generation: number) => Uint8Array | null,
): Promise<OpenedEnvelope> {
  const generation = Number(envelope.gen); // bigint on the wire — generations are small counters
  const key = keyResolver(generation);
  if (!key) throw new MessageKeyUnknownError(generation);
  const plaintext = await decryptRawPlaintext(envelope, key);
  const frame = extJsonParse(plaintext) as { p: unknown; h: Record<string, string> };
  return { payload: frame.p, headers: frame.h ?? {} };
}

/**
 * Cryptographic copy — the KMS ReEncrypt primitive (TOC-5b, D2-(ii)
 * ratified 2026-12-09): decrypt the ciphertext and re-encrypt the EXACT
 * same plaintext bytes under the current generation, a fresh iv the only
 * difference. The plaintext is never parsed and never re-serialized —
 * byte-identity holds even if the payload schema or the ext-json codec
 * evolves under a long-lived schedule. FABRIC MACHINERY ONLY: the sole
 * legitimate caller is the payload-source resealer; business code must
 * never rewrap — it publishes fresh messages instead.
 */
export async function rewrapEnvelope(
  envelope: MessageEnvelope,
  keyResolver: (generation: number) => Uint8Array | null,
  newKey: Uint8Array,
  newGeneration: number,
): Promise<string> {
  const generation = Number(envelope.gen);
  const key = keyResolver(generation);
  if (!key) throw new MessageKeyUnknownError(generation);
  const plaintext = await decryptRawPlaintext(envelope, key);
  const iv = randomBytesWeb(IV_BYTES);
  const sealed = await aesGcmSeal(newKey, iv, new TextEncoder().encode(plaintext));
  return extJsonStringify({
    enc: ENVELOPE_MARKER,
    gen: newGeneration,
    iv: bytesToBase64url(iv),
    data: bytesToBase64url(sealed),
  } satisfies MessageEnvelope);
}
