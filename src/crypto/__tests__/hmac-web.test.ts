/**
 * hmac-web known-answer proofs — the node:crypto purge parity contract.
 * Known-answer vectors are runtime-agnostic (no node:crypto in the test,
 * so the proof survives the harness migration to bun test): if the Web
 * Crypto wiring ever drifts, these fail instead of signatures/digests
 * silently changing value across the fleet.
 */
import { describe, expect, it } from "vitest";
import { hmacSha256HexWeb, sha256HexWeb, timingSafeEqualBytes } from "../hmac-web.js";

describe("hmac-web known answers", () => {
  it("sha256('abc') matches the FIPS 180-4 known answer", async () => {
    expect(await sha256HexWeb("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("sha256 of the empty string matches the known answer", async () => {
    expect(await sha256HexWeb("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("HMAC-SHA256 matches RFC 4231 test case 1", async () => {
    // key = 0x0b repeated 20 times, data = "Hi There"
    const key = new Uint8Array(20).fill(0x0b);
    expect(await hmacSha256HexWeb(key, "Hi There")).toBe("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
  });

  it("HMAC-SHA256 matches RFC 4231 test case 2", async () => {
    // key = "Jefe", data = "what do ya want for nothing?"
    const key = new TextEncoder().encode("Jefe");
    expect(await hmacSha256HexWeb(key, "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });

  it("timingSafeEqualBytes — equal bytes true, different bytes false, length mismatch false", () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 4]);
    const cDiff = new Uint8Array([1, 2, 3, 5]);
    const d = new Uint8Array([1, 2, 3]);
    expect(timingSafeEqualBytes(a, b)).toBe(true);
    expect(timingSafeEqualBytes(a, cDiff)).toBe(false);
    expect(timingSafeEqualBytes(a, d)).toBe(false);
  });
});
