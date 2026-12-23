/**
 * PARITY PROBE — node-era ciphertexts must open byte-identical after the
 * Web Crypto purge. The vectors are produced HERE by the node algorithm
 * itself (the exact pre-purge construction), so the proof is live, not a
 * frozen constant that could drift from the truth it claims.
 */
import { describe, it, expect } from "bun:test";
import { createCipheriv } from "node:crypto";
import { openFieldValue, sealFieldValue } from "../field-crypto.js";
import { base64ToBytes, bytesToBase64url } from "../random-web.js";

function nodeEraSealField(dek: Uint8Array, subject: string, plaintext: string, iv: Uint8Array): string {
  // la costruzione esatta dell'era node: cipher.update ‖ final ‖ getAuthTag
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(dek), Buffer.from(iv));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${subject}:${Buffer.concat([Buffer.from(iv), ciphertext, tag]).toString("base64url")}`;
}

describe("field-crypto node-era parity", () => {
  const dek = new Uint8Array(32).map((_, i) => i);
  const iv = new Uint8Array(12).map((_, i) => 100 + i);

  it("opens a node-era ciphertext byte-identical", async () => {
    const legacy = nodeEraSealField(dek, "subj-1", "valore riservato àèé", iv);
    expect(await openFieldValue(dek, legacy)).toBe("valore riservato àèé");
  });

  it("roundtrips unicode and empty values through the new implementation", async () => {
    for (const plaintext of ["", "x", "valore àèé mile størm"]) {
      const sealed = await sealFieldValue(dek, "subj-1", plaintext);
      expect(await openFieldValue(dek, sealed)).toBe(plaintext);
    }
  });

  it("new-era ciphertexts open with the node-era algorithm too (inverse parity)", async () => {
    const sealed = await sealFieldValue(dek, "subj-1", "inverse check");
    // decodifica manuale era-node
    const payload = sealed.split(":")[3]!;
    const raw = Buffer.from(payload, "base64url");
    const iv2 = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const ct = raw.subarray(12, raw.length - 16);
    const { createDecipheriv } = await import("node:crypto");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(dek), iv2);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    expect(plain).toBe("inverse check");
  });

  it("base64url codec roundtrips against the node reference", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(bytesToBase64url(bytes)).toBe(Buffer.from(bytes).toString("base64url"));
    expect(Array.from(base64ToBytes(Buffer.from(bytes).toString("base64url")))).toEqual(Array.from(bytes));
  });
});
