/**
 * FLE M2 — mesh wrapped-blob format (RED spec, pre-implementation).
 *
 * Contract source: feature-field-security-fle.md piece 10 derivazione forced
 * #1 — the wrapped blob is SELF-DESCRIBING `wrapped:v1:<gen>:<base64url>`
 * following the exact doctrine of `enc:v1` (piece 7.7 frozen) and the
 * platform wire envelopes (message-envelope.ts generationed): NEVER a
 * generation column, because the vault doctrine forbids "a duplicated
 * pointer that can diverge". The generation embedded in the blob is what
 * makes mixed-generation states legal during rotation windows, rewrap
 * crash-resumable for free, and forensic inspection self-evident.
 *
 * Scope: pure data format — parse/build/guard. Never crypto here: wrapping
 * itself is an operation of the mesh-root holder (InternalKmsProvider).
 */

import { describe, expect, it } from "vitest";
import {
  buildWrappedBlob,
  isWrappedBlob,
  parseWrappedBlob,
  WRAPPED_BLOB_VERSION,
  WrappedBlobFormatError,
} from "../mesh-blob-format.js";

describe("mesh wrapped-blob — frozen self-describing format wrapped:v1", () => {
  it("exposes the version constant v1 — format version is data, not convention", () => {
    expect(WRAPPED_BLOB_VERSION).toBe("v1");
  });

  it("parse decomposes a well-formed blob into exact segments — generation embedded", () => {
    const parsed = parseWrappedBlob("wrapped:v1:3:AAAAbbbbCCCC");
    expect(parsed.version).toBe("v1");
    expect(parsed.generation).toBe(3);
    expect(parsed.payload).toBe("AAAAbbbbCCCC");
  });

  it("build is the exact inverse — parse(build(x)) identity, generation serialized decimal", () => {
    const blob = buildWrappedBlob(7, "DEADbeef00_-");
    expect(blob).toBe("wrapped:v1:7:DEADbeef00_-");
    const parsed = parseWrappedBlob(blob);
    expect(parsed.generation).toBe(7);
    expect(parsed.payload).toBe("DEADbeef00_-");
  });

  it("generation zero/one are legitimate — genesis is generation 1 by convention, never special-cased", () => {
    expect(parseWrappedBlob("wrapped:v1:1:AAAA").generation).toBe(1);
  });

  it("isWrappedBlob type-guard accepts well-formed and rejects everything else", () => {
    expect(isWrappedBlob("wrapped:v1:2:AAAA")).toBe(true);
    expect(isWrappedBlob("wrapped:v1:2:")).toBe(false);
    expect(isWrappedBlob("wrapped:v2:2:AAAA")).toBe(false);
    expect(isWrappedBlob("enc:v1:subj:AAAA")).toBe(false);
    expect(isWrappedBlob("vault:v4:AAAA")).toBe(false); // frozen M1 provider shape — dead forever
    expect(isWrappedBlob("wrapped:v1:abc:AAAA")).toBe(false); // generation must be decimal integer
    expect(isWrappedBlob("wrapped:v1:-1:AAAA")).toBe(false);
    expect(isWrappedBlob("plaintext")).toBe(false);
    expect(isWrappedBlob(42)).toBe(false);
    expect(isWrappedBlob(null)).toBe(false);
    expect(isWrappedBlob(undefined)).toBe(false);
  });

  it("rejects malformed shapes with the typed format error — never silent misparse", () => {
    for (const bad of [
      "",
      "wrapped:v1::AAAA", // missing generation
      "wrapped:v1:3", // missing payload
      "wrapped:v1:3:AAAA:extra", // extra segment
      "wrapped:v1:3:AAAA+BB/", // non-base64url charset
      "wrapped:v1:3.5:AAAA", // non-integer generation
    ]) {
      expect(() => parseWrappedBlob(bad), `must reject: ${bad}`).toThrow(WrappedBlobFormatError);
    }
  });

  it("payload charset is base64url — url-safe alphabet, padding tolerated if present", () => {
    expect(isWrappedBlob("wrapped:v1:1:ABCdef123_-")).toBe(true);
    expect(isWrappedBlob("wrapped:v1:1:ABCdef123_-=")).toBe(true);
  });

  it("generations compare as integers — anti-stale mesh arithmetic is numeric, never lexical", () => {
    // the mesh reseed invariant (piece 1: reseed only if memory-generation >
    // redis-generation) is integer arithmetic: generation 10 > 2 even though
    // lexical ordering would invert it. The parse must produce a number.
    const g10 = parseWrappedBlob("wrapped:v1:10:AAAA").generation;
    const g2 = parseWrappedBlob("wrapped:v1:2:AAAA").generation;
    expect(typeof g10).toBe("number");
    expect(g10 > g2).toBe(true);
  });
});
