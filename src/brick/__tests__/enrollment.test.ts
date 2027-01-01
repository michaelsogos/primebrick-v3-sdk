/**
 * enrollment.test.ts — unit contract of the wave-3 certification math:
 * keypair generation, mesh-root derivation determinism, manifest signature
 * verification, artifact hashing, certificate sign/verify roundtrip, and
 * registry-row signing. The wire-crossing machinery is measured end-to-end
 * by the us-v3 wave-3 spec; here the pure math is pinned.
 */
import { describe, test, expect } from "bun:test";
import {
  generateRuntimeKeypair,
  deriveBrickCertSeed,
  deriveRegistrySignSeed,
  artifactHashOfManifest,
  verifyManifestSignature,
  authorFingerprintOfManifest,
  signCertificate,
  signEnrollmentPop,
  verifyEnrollmentPop,
  buildEnrollmentRequest,
  signServicePayload,
  verifyServicePayloadProof,
  verifyCertificateOffline,
  signRowContent,
  verifyRowContent,
  type BrickRuntimeCertificate,
} from "../enrollment.js";
import { ed25519PublicFromSeed, ed25519Sign, ed25519FingerprintHex } from "../../crypto/ed25519-web.js";
import { bytesToBase64, base64ToBytes } from "../../crypto/random-web.js";
import { canonicalJson } from "@primebrick/dal-pg";
import { extJsonParse, extJsonStringify } from "../../json/ext-json.js";

async function makeSignedManifest(overrides: Record<string, unknown> = {}) {
  const seed = new Uint8Array(32).fill(7);
  const rawPub = await ed25519PublicFromSeed(seed);
  const spki = new Uint8Array(12 + 32);
  spki.set([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00], 0);
  spki.set(rawPub, 12);
  const unsigned: Record<string, unknown> = {
    version: 1,
    brick: { code: "testbrick", name: "Test", version: "1.0.0", author: "tester" },
    key_id: "test-key",
    algo: "sig:v1",
    issued_at: "2026-12-30T00:00:00.000Z",
    files: { "dist/index.js": "ab".repeat(32) },
    public_key: bytesToBase64(spki),
    ...overrides,
  };
  const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
  const sig = await ed25519Sign(seed, message);
  return { manifest: { ...unsigned, signature: bytesToBase64(sig) }, rawPub, seed };
}

describe("generateRuntimeKeypair", () => {
  test("produces a valid ed25519 keypair — sign/verify roundtrip", async () => {
    const kp = await generateRuntimeKeypair();
    expect(kp.seed.length).toBe(32);
    expect(kp.publicKeyRaw.length).toBe(32);
    const spki = new Uint8Array(base64ToBytes(kp.publicKeySpkiBase64));
    expect(spki.length).toBe(44);
    expect(spki.subarray(spki.length - 32)).toEqual(kp.publicKeyRaw);
    expect(kp.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test("two generations never collide — the private key is per-boot entropy", async () => {
    const a = await generateRuntimeKeypair();
    const b = await generateRuntimeKeypair();
    expect(a.publicKeySpkiBase64).not.toBe(b.publicKeySpkiBase64);
  });
});

describe("mesh-root derivation", () => {
  test("is deterministic — same root, same keys, every time", async () => {
    const root = new Uint8Array(32).fill(42);
    const a = await deriveBrickCertSeed(root);
    const b = await deriveBrickCertSeed(root);
    expect(Buffer.from(a).toString("hex")).toBe(Buffer.from(b).toString("hex"));
  });

  test("cert and registry purposes diverge — one root, two independent keys", async () => {
    const root = new Uint8Array(32).fill(42);
    const cert = await deriveBrickCertSeed(root);
    const registry = await deriveRegistrySignSeed(root);
    expect(Buffer.from(cert).toString("hex")).not.toBe(Buffer.from(registry).toString("hex"));
  });

  test("one byte of root difference changes everything", async () => {
    const rootA = new Uint8Array(32).fill(42);
    const rootB = new Uint8Array(32).fill(42);
    rootB[0] = 43;
    const a = await deriveBrickCertSeed(rootA);
    const b = await deriveBrickCertSeed(rootB);
    expect(Buffer.from(a).toString("hex")).not.toBe(Buffer.from(b).toString("hex"));
  });
});

describe("manifest math", () => {
  test("verifyManifestSignature accepts a genuinely signed manifest", async () => {
    const { manifest } = await makeSignedManifest();
    expect(await verifyManifestSignature(manifest)).toBe(true);
  });

  test("verifyManifestSignature rejects a 1-byte tampering", async () => {
    const { manifest } = await makeSignedManifest();
    const tampered = extJsonParse<Record<string, unknown>>(extJsonStringify(manifest)) as typeof manifest;
    const firstFile = Object.keys(tampered.files)[0];
    const h = tampered.files[firstFile];
    tampered.files[firstFile] = (h[0] === "0" ? "1" : "0") + h.slice(1);
    expect(await verifyManifestSignature(tampered)).toBe(false);
  });

  test("verifyManifestSignature rejects a stripped/malformed manifest", async () => {
    expect(await verifyManifestSignature({})).toBe(false);
    expect(await verifyManifestSignature({ signature: "x" })).toBe(false);
    const { manifest } = await makeSignedManifest({ algo: "sig:v2" });
    expect(await verifyManifestSignature(manifest)).toBe(false);
  });

  test("artifactHashOfManifest is signature-independent and content-sensitive", async () => {
    const { manifest } = await makeSignedManifest();
    const h1 = artifactHashOfManifest(manifest);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    const reSigned = { ...manifest, signature: "AAAA" };
    expect(artifactHashOfManifest(reSigned)).toBe(h1);
    const different = extJsonParse<Record<string, unknown>>(extJsonStringify(manifest)) as typeof manifest;
    different.brick.version = "1.0.1";
    expect(artifactHashOfManifest(different)).not.toBe(h1);
  });

  test("authorFingerprintOfManifest matches the keygen-time fingerprint", async () => {
    const { manifest, rawPub } = await makeSignedManifest();
    const fp = await authorFingerprintOfManifest(manifest);
    expect(fp).toBe(await ed25519FingerprintHex(rawPub));
  });
});

describe("certificate math", () => {
  test("sign/verify roundtrip — offline verification needs nothing but the pubkey", async () => {
    const root = new Uint8Array(32).fill(9);
    const certSeed = await deriveBrickCertSeed(root);
    const certPub = await ed25519PublicFromSeed(certSeed);
    const unsigned: Omit<BrickRuntimeCertificate, "signature"> = {
      version: 1,
      cert_type: "brick-runtime-v1",
      module_code: "testbrick",
      artifact_hash: "cd".repeat(32),
      runtime_public_key: "AAAA",
      key_fingerprint: "ef".repeat(32),
      mesh_generation: 1,
      issued_at: "2026-12-30T00:00:00.000Z",
    };
    const cert = await signCertificate(unsigned, certSeed);
    expect(await verifyCertificateOffline(cert, certPub)).toBe(true);
  });

  test("a forged certificate signed by another key dies", async () => {
    const root = new Uint8Array(32).fill(9);
    const certSeed = await deriveBrickCertSeed(root);
    const certPub = await ed25519PublicFromSeed(certSeed);
    const attackerSeed = new Uint8Array(32).fill(1);
    const unsigned: Omit<BrickRuntimeCertificate, "signature"> = {
      version: 1,
      cert_type: "brick-runtime-v1",
      module_code: "evil",
      artifact_hash: "cd".repeat(32),
      runtime_public_key: "AAAA",
      key_fingerprint: "ef".repeat(32),
      mesh_generation: 1,
      issued_at: "2026-12-30T00:00:00.000Z",
    };
    const forged = await signCertificate(unsigned, attackerSeed);
    expect(await verifyCertificateOffline(forged, certPub)).toBe(false);
  });

  test("a 1-bit mutation of any certified field breaks the signature", async () => {
    const root = new Uint8Array(32).fill(9);
    const certSeed = await deriveBrickCertSeed(root);
    const certPub = await ed25519PublicFromSeed(certSeed);
    const unsigned: Omit<BrickRuntimeCertificate, "signature"> = {
      version: 1,
      cert_type: "brick-runtime-v1",
      module_code: "testbrick",
      artifact_hash: "cd".repeat(32),
      runtime_public_key: "AAAA",
      key_fingerprint: "ef".repeat(32),
      mesh_generation: 1,
      issued_at: "2026-12-30T00:00:00.000Z",
    };
    const cert = await signCertificate(unsigned, certSeed);
    const mutated = { ...cert, module_code: "otherbrick" };
    expect(await verifyCertificateOffline(mutated, certPub)).toBe(false);
  });
});

describe("registry-row signatures", () => {
  test("roundtrip — a properly signed row verifies", async () => {
    const root = new Uint8Array(32).fill(5);
    const seed = await deriveRegistrySignSeed(root);
    const pub = await ed25519PublicFromSeed(seed);
    const content = { uuid: "x", author_label: "a", fingerprint: "f", status: "active" };
    const sig = await signRowContent(content, seed);
    expect(await verifyRowContent(content, sig, pub)).toBe(true);
  });

  test("the shared-credential attack: a hand-edited field kills the row", async () => {
    const root = new Uint8Array(32).fill(5);
    const seed = await deriveRegistrySignSeed(root);
    const pub = await ed25519PublicFromSeed(seed);
    const content = { uuid: "x", author_label: "a", fingerprint: "f", status: "active" };
    const sig = await signRowContent(content, seed);
    // the attacker with the DB credential flips the row content by hand
    const tampered = { ...content, status: "revoked" };
    expect(await verifyRowContent(tampered, sig, pub)).toBe(false);
    const tampered2 = { ...content, fingerprint: "attacker-fingerprint" };
    expect(await verifyRowContent(tampered2, sig, pub)).toBe(false);
  });
});

describe("proof-of-possession — CSR semantics (wave-4)", () => {
  async function fixtureSignedManifest() {
    const seed = new Uint8Array(32).fill(7);
    const rawPub = await ed25519PublicFromSeed(seed);
    const spki = new Uint8Array(12 + 32);
    spki.set([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00], 0);
    spki.set(rawPub, 12);
    const manifest: Record<string, unknown> = {
      version: 1,
      brick: { code: "specbrick", name: "Spec Brick", version: "1.0.0", author: "spec-author" },
      key_id: "spec-key",
      algo: "sig:v1",
      issued_at: "2026-12-31T00:00:00.000Z",
      files: { "index.js": "abc123" },
      public_key: Buffer.from(spki).toString("base64"),
    };
    const { canonicalJson } = await import("@primebrick/dal-pg");
    const message = new Uint8Array(Buffer.from(canonicalJson(manifest), "utf8"));
    const sig = await ed25519Sign(seed, message);
    return { ...manifest, signature: Buffer.from(sig).toString("base64") };
  }

  test("buildEnrollmentRequest produces a request whose pop verifies", async () => {
    const manifest = await fixtureSignedManifest();
    const keypair = await generateRuntimeKeypair();
    const req = await buildEnrollmentRequest(manifest, keypair);
    expect(typeof req.pop_signature).toBe("string");
    expect(await verifyEnrollmentPop(req)).toBe(true);
  });

  test("a 1-char corruption of the pop dies", async () => {
    const manifest = await fixtureSignedManifest();
    const keypair = await generateRuntimeKeypair();
    const req = await buildEnrollmentRequest(manifest, keypair);
    const pop = req.pop_signature;
    const corrupted = { ...req, pop_signature: (pop[0] === "A" ? "B" : "A") + pop.slice(1) };
    expect(await verifyEnrollmentPop(corrupted)).toBe(false);
  });

  test("a pop signed by a DIFFERENT key than the certified one dies", async () => {
    const manifest = await fixtureSignedManifest();
    const keypair = await generateRuntimeKeypair();
    const other = await generateRuntimeKeypair();
    const unsigned = {
      version: 1 as const,
      module_code: "specbrick",
      artifact_hash: artifactHashOfManifest(manifest),
      runtime_public_key: keypair.publicKeySpkiBase64,
      manifest,
    };
    // signed by `other` but certifies `keypair` — the imposter construction
    const foreignPop = await signEnrollmentPop(unsigned, other.seed);
    expect(await verifyEnrollmentPop({ ...unsigned, pop_signature: foreignPop })).toBe(false);
  });

  test("a mutation of any certified field after signing breaks the pop", async () => {
    const manifest = await fixtureSignedManifest();
    const keypair = await generateRuntimeKeypair();
    const req = await buildEnrollmentRequest(manifest, keypair);
    const mutated = { ...req, module_code: "evilbrick" };
    expect(await verifyEnrollmentPop(mutated)).toBe(false);
  });

  test("sign/verify pop roundtrip is deterministic in shape — spki extraction is internal", async () => {
    const manifest = await fixtureSignedManifest();
    const keypair = await generateRuntimeKeypair();
    const unsigned = {
      version: 1 as const,
      module_code: "specbrick",
      artifact_hash: artifactHashOfManifest(manifest),
      runtime_public_key: keypair.publicKeySpkiBase64,
      manifest,
    };
    const pop = await signEnrollmentPop(unsigned, keypair.seed);
    expect(await verifyEnrollmentPop({ ...unsigned, pop_signature: pop })).toBe(true);
  });
});

describe("service-payload proof — register/heartbeat signing (wave-4)", () => {
  async function certifiedIdentity() {
    const keypair = await generateRuntimeKeypair();
    const certSeed = await deriveBrickCertSeed(new Uint8Array(32).fill(3));
    const unsignedCert = {
      version: 1 as const,
      cert_type: "brick-runtime-v1" as const,
      module_code: "specbrick",
      artifact_hash: "ab".repeat(32),
      runtime_public_key: keypair.publicKeySpkiBase64,
      key_fingerprint: keypair.fingerprint,
      mesh_generation: 1,
      issued_at: "2026-12-31T00:00:00.000Z",
    };
    return { keypair, certificate: await signCertificate(unsignedCert, certSeed) };
  }

  test("sign/verify roundtrip — the payload proof verifies against the certificate key", async () => {
    const { keypair, certificate } = await certifiedIdentity();
    const payload = { code: "specbrick", instance_id: "abc", http_healthy: true };
    const sig = await signServicePayload(payload, keypair.seed);
    expect(await verifyServicePayloadProof(payload, sig, certificate)).toBe(true);
  });

  test("a 1-bit mutation of any payload field after signing kills the proof", async () => {
    const { keypair, certificate } = await certifiedIdentity();
    const payload = { code: "specbrick", instance_id: "abc", http_healthy: true };
    const sig = await signServicePayload(payload, keypair.seed);
    expect(await verifyServicePayloadProof({ ...payload, http_healthy: false }, sig, certificate)).toBe(false);
    expect(await verifyServicePayloadProof({ ...payload, code: "evilbrick" }, sig, certificate)).toBe(false);
  });

  test("a proof signed by a key other than the certified one dies", async () => {
    const { certificate } = await certifiedIdentity();
    const imposter = await generateRuntimeKeypair();
    const payload = { code: "specbrick" };
    const sig = await signServicePayload(payload, imposter.seed);
    expect(await verifyServicePayloadProof(payload, sig, certificate)).toBe(false);
  });

  test("bigint-bearing payloads survive the canonical-json roundtrip (ext-json wire contract)", async () => {
    const { keypair, certificate } = await certifiedIdentity();
    const payload: Record<string, unknown> = { code: "specbrick", mesh_generation: BigInt(7) };
    const sig = await signServicePayload(payload, keypair.seed);
    expect(await verifyServicePayloadProof(payload, sig, certificate)).toBe(true);
  });
});
