/**
 * Field crypto — seal/open primitives for field-level encryption (FLE, M1).
 *
 * Same AES-256-GCM idioms the fabric already runs in production on NATS
 * envelopes (12B random iv, 16B GCM tag — a ciphertext that decrypts was
 * necessarily produced by a key holder), shaped for at-rest field values:
 *
 *   enc:v1:<subject>:<base64url(iv ‖ ciphertext ‖ tag)>
 *
 * The value is self-describing BY DESIGN (ratified canon): `v1` is the
 * algorithm/format version (future rotations stay readable), `<subject>`
 * names the data subject whose DEK opens it — so after key destruction
 * every read can render `[[erased]]` with NO update anywhere.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const FIELD_CRYPTO_VERSION = "v1";
export const ERASED_SENTINEL = "[[erased]]";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const FORMAT_RE = /^enc:v1:([^:]+):([A-Za-z0-9_-]+)$/;

/** The ciphertext failed GCM authentication — tampered, foreign, or opened
 *  with the wrong key. NEVER a wrong plaintext: rejection is the contract. */
export class FieldIntegrityViolationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FieldIntegrityViolationError";
  }
}

/** Input claims the `enc:` shape but violates the format grammar. */
export class FieldCiphertextFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FieldCiphertextFormatError";
  }
}

export interface ParsedFieldCiphertext {
  version: string;
  subject: string;
  /** base64url segment — iv ‖ ciphertext ‖ tag. */
  payload: string;
}

/** Type guard — the value is a well-formed v1 field ciphertext. */
export function isFieldCiphertext(value: unknown): value is string {
  return typeof value === "string" && FORMAT_RE.test(value);
}

/** Parse a ciphertext value into its self-describing segments.
 *  Throws FieldCiphertextFormatError on malformed input. */
export function parseFieldCiphertext(value: string): ParsedFieldCiphertext {
  const match = FORMAT_RE.exec(value);
  if (!match) throw new FieldCiphertextFormatError("not a v1 field ciphertext");
  return { version: "v1", subject: match[1], payload: match[2] };
}

/**
 * Seal a plaintext field value under the subject's DEK.
 * `subject` must never contain `:` — the format grammar forbids it
 * (uuids satisfy this by construction).
 */
export function sealFieldValue(dek: Buffer, subject: string, plaintext: string): string {
  if (dek.length !== 32) throw new FieldCiphertextFormatError("DEK must be 32 bytes");
  if (subject.includes(":")) throw new FieldCiphertextFormatError("subject must not contain ':'");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", dek, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${FIELD_CRYPTO_VERSION}:${subject}:${Buffer.concat([iv, ciphertext, tag]).toString("base64url")}`;
}

/**
 * Open a sealed field value. Authentication failure ALWAYS throws
 * FieldIntegrityViolationError — a tampered or foreign ciphertext is never
 * silently mis-decrypted.
 */
export function openFieldValue(dek: Buffer, value: string): string {
  const parsed = parseFieldCiphertext(value);
  const raw = Buffer.from(parsed.payload, "base64url");
  if (raw.length < IV_BYTES + TAG_BYTES) {
    throw new FieldCiphertextFormatError("payload too short to be authentic");
  }
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(raw.length - TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", dek, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (err) {
    throw new FieldIntegrityViolationError("field ciphertext integrity violation", { cause: err });
  }
}
