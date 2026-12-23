/**
 * Mesh wrapped-blob format — the frozen self-describing shape
 * `wrapped:v1:<gen>:<base64url>` for root-wrapped key material.
 *
 * Contract source: feature-field-security-fle.md piece 10 derivazione forced
 * #1 — self-describing following the exact doctrine of `enc:v1` (piece 7.7)
 * and the platform's generationed wire envelopes: NEVER a generation column,
 * because a duplicated pointer can diverge. The embedded generation makes
 * mixed-generation states legal during rotation windows, rewrap
 * crash-resumable for free, and forensic inspection self-evident.
 *
 * Pure data module — parse/build/guard only, zero crypto here.
 */

export const WRAPPED_BLOB_VERSION = "v1";

/** Input claims the `wrapped:` shape but violates the format grammar. */
export class WrappedBlobFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrappedBlobFormatError";
  }
}

export interface ParsedWrappedBlob {
  version: string;
  /** Root generation the blob is wrapped under — integer arithmetic for
   *  the anti-stale mesh invariant (reseed only if memory-gen > redis-gen). */
  generation: number;
  /** base64url segment — iv ‖ ciphertext ‖ tag. */
  payload: string;
}

const FORMAT_RE = /^wrapped:v1:(\d+):([A-Za-z0-9_-]+=*)$/;

/** Type guard — the value is a well-formed v1 wrapped blob. */
export function isWrappedBlob(value: unknown): value is string {
  return typeof value === "string" && FORMAT_RE.test(value);
}

/** Parse a wrapped blob into its self-describing segments.
 *  Throws WrappedBlobFormatError on malformed input. */
export function parseWrappedBlob(value: string): ParsedWrappedBlob {
  const match = FORMAT_RE.exec(value);
  if (!match) throw new WrappedBlobFormatError("not a v1 wrapped blob");
  const generation = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new WrappedBlobFormatError("generation must be a positive integer");
  }
  return { version: WRAPPED_BLOB_VERSION, generation, payload: match[2] };
}

/** Compose the frozen blob shape — the inverse of parse, for producers
 *  that already hold ciphertext bytes. */
export function buildWrappedBlob(generation: number, payload: string): string {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new WrappedBlobFormatError("generation must be a positive integer");
  }
  return `wrapped:${WRAPPED_BLOB_VERSION}:${generation}:${payload}`;
}
