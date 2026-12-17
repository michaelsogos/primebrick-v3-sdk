/**
 * FLE M2 — InternalKmsProvider (RED spec, pre-implementation).
 *
 * Contract source: feature-field-security-fle.md pieces 1/10/11:
 * - piece 1: the KmsProvider port survives — the internal provider
 *   implements the SAME interface (wrap/unwrap/rotateKey/healthCheck);
 *   vendor adapters are future drop-ins, never a rewrite.
 * - piece 1: root lives in the memory-mesh ONLY — RAM copies + Redis
 *   rendezvous, never at-rest with the data; KMS-down never stops ops
 *   because wrapping is LOCAL with the mesh-resident root.
 * - piece 10 derivazione #1: wrapped blob self-describing
 *   `wrapped:v1:<gen>:<base64url(iv‖ct‖tag)>` — never a generation column.
 * - piece 1/windowed-generations (fabric precedent): new wraps always use
 *   the CURRENT generation; unwraps accept ANY generation still in-window.
 * - piece 11 F11.3 ratificata: fail-closed until anchor sealed — WRITES
 *   refuse with a codified error while the durability chain is incomplete,
 *   because ciphertext written pre-anchor would violate the key law
 *   (keys must die exactly when the data dies, never before). Reads are
 *   gated on root presence ONLY — the ratified doctrine is write-path
 *   blocking ("mai write parziale", "il resto della piattaforma vive
 *   normale", "KMS spento non blocca nulla in lettura"); corrected
 *   2026-12-17 after the first empirically-observed pre-anchor boot showed
 *   the uniform gate making the ceremony itself circularly impossible.
 * - crypto anatomy inherited from piece 6.5/7.7: AES-256-GCM, 12B random iv
 *   per wrap, 16B tag — same envelope physics as field sealing.
 */

import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  FleCustodyUnsealedError,
  InternalKmsProvider,
  type MeshRootStore,
} from "../internal-kms-provider.js";
import { buildWrappedBlob, parseWrappedBlob } from "../mesh-blob-format.js";
import type { KmsProvider } from "../../crypto/kms-provider.js";

const root = () => randomBytes(32);

/** Test-double mesh root store — the contract surface the provider consumes:
 *  current generation + root key per generation still in-window, plus the
 *  custody seal state. Production store is Redis/RAM mesh-backed; the
 *  provider never knows. */
const storeOf = (opts: {
  roots?: Map<number, Buffer>;
  currentGeneration?: number;
  anchorSealed?: boolean;
}): MeshRootStore => ({
  currentGeneration: () => opts.currentGeneration ?? null,
  rootFor: (gen: number) => opts.roots?.get(gen) ?? null,
  anchorSealed: () => opts.anchorSealed ?? false,
});

describe("InternalKmsProvider — mesh-local wrap/unwrap, port-shaped", () => {
  it("implements the KmsProvider port — the same interface vendors would", () => {
    const provider: KmsProvider = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: true }));
    expect(typeof provider.wrap).toBe("function");
    expect(typeof provider.unwrap).toBe("function");
    expect(typeof provider.rotateKey).toBe("function");
    expect(typeof provider.healthCheck).toBe("function");
  });

  it("wrap produces the self-describing blob with the CURRENT generation embedded", async () => {
    const gen1 = root();
    const provider = new InternalKmsProvider(storeOf({ roots: new Map([[1, gen1]]), currentGeneration: 1, anchorSealed: true }));
    const blob = await provider.wrap(randomBytes(32));
    const parsed = parseWrappedBlob(blob);
    expect(parsed.generation).toBe(1);
    expect(parsed.payload.length).toBeGreaterThan(0);
  });

  it("unwrap(wrap(x)) roundtrips key material losslessly — 32-byte DEKs and arbitrary lengths", async () => {
    const provider = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: true }));
    for (const material of [randomBytes(32), randomBytes(16), randomBytes(64)]) {
      const blob = await provider.wrap(material);
      const opened = await provider.unwrap(blob);
      expect(Buffer.compare(opened, material)).toBe(0);
    }
  });

  it("random iv per wrap — same material+root never yields the same blob twice", async () => {
    const provider = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: true }));
    const material = randomBytes(32);
    const a = await provider.wrap(material);
    const b = await provider.wrap(material);
    expect(a).not.toBe(b);
  });

  it("generations window: unwrap accepts ANY in-window generation, wrap always uses current", async () => {
    const gen1 = root();
    const gen2 = root();
    // a blob wrapped under generation 1 (e.g. before rotation)
    const before = new InternalKmsProvider(storeOf({ roots: new Map([[1, gen1]]), currentGeneration: 1, anchorSealed: true }));
    const material = randomBytes(32);
    const gen1Blob = await before.wrap(material);
    expect(parseWrappedBlob(gen1Blob).generation).toBe(1);
    // after rotation: both generations in-window — old blob still opens,
    // new wraps carry generation 2.
    const after = new InternalKmsProvider(
      storeOf({ roots: new Map([[1, gen1], [2, gen2]]), currentGeneration: 2, anchorSealed: true }),
    );
    const opened = await after.unwrap(gen1Blob);
    expect(Buffer.compare(opened, material)).toBe(0);
    const fresh = await after.wrap(randomBytes(32));
    expect(parseWrappedBlob(fresh).generation).toBe(2);
  });

  it("retired generation (out of window) → unwrap fails, never a wrong plaintext", async () => {
    const gen1 = root();
    const gen2 = root();
    const before = new InternalKmsProvider(storeOf({ roots: new Map([[1, gen1]]), currentGeneration: 1, anchorSealed: true }));
    const gen1Blob = await before.wrap(randomBytes(32));
    // generation 1 retired — only generation 2 in the window
    const after = new InternalKmsProvider(storeOf({ roots: new Map([[2, gen2]]), currentGeneration: 2, anchorSealed: true }));
    await expect(after.unwrap(gen1Blob)).rejects.toThrowError();
  });

  it("tampered blob → authentication failure, NEVER a wrong plaintext", async () => {
    const provider = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: true }));
    const blob = await provider.wrap(randomBytes(32));
    const parsed = parseWrappedBlob(blob);
    const raw = Buffer.from(parsed.payload, "base64url");
    raw[raw.length - 1] ^= 0xff;
    const tampered = buildWrappedBlob(parsed.generation, raw.toString("base64url"));
    await expect(provider.unwrap(tampered)).rejects.toThrowError();
  });

  it("FAIL-CLOSED pre-anchor: wrap refuses with the codified custody error (piece 11 F11.3)", async () => {
    const provider = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: false }));
    await expect(provider.wrap(randomBytes(32))).rejects.toThrow(FleCustodyUnsealedError);
  });

  it("pre-anchor unwrap with a LIVE mesh root SUCCEEDS — reads are never seal-gated (ratified doctrine: the fail-closed block is the write path only)", async () => {
    // same root material in both stores — the seal state is the only variable:
    // a failure here could only ever come from the gate, never from AEAD.
    const shared = root();
    const sealing = new InternalKmsProvider(storeOf({ roots: new Map([[1, shared]]), currentGeneration: 1, anchorSealed: true }));
    const plaintext = randomBytes(32);
    const blob = await sealing.wrap(plaintext);
    const unsealed = new InternalKmsProvider(storeOf({ roots: new Map([[1, shared]]), currentGeneration: 1, anchorSealed: false }));
    const opened = await unsealed.unwrap(blob);
    expect(Buffer.compare(opened, plaintext)).toBe(0);
  });

  it("pre-anchor unwrap with NO root in the mesh still refuses — root presence is the physical precondition", async () => {
    const sealing = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: true }));
    const blob = await sealing.wrap(randomBytes(32));
    const rootless = new InternalKmsProvider(storeOf({ roots: new Map(), currentGeneration: null, anchorSealed: false }));
    await expect(rootless.unwrap(blob)).rejects.toThrow(FleCustodyUnsealedError);
  });

  it("FAIL-CLOSED root absent from mesh: same codified error — never a silent degenerate path", async () => {
    const provider = new InternalKmsProvider(storeOf({ roots: new Map(), currentGeneration: null, anchorSealed: true }));
    await expect(provider.wrap(randomBytes(32))).rejects.toThrow(FleCustodyUnsealedError);
  });

  it("the custody error is machine-readable: codified for the RFC7807 surface (F11.3 binding)", async () => {
    const provider = new InternalKmsProvider(storeOf({ roots: new Map(), currentGeneration: null, anchorSealed: false }));
    const err = await provider.wrap(randomBytes(32)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FleCustodyUnsealedError);
    expect((err as { code?: string }).code).toBe("FLE_CUSTODY_UNSEALED");
  });

  it("healthCheck reflects custody readiness honestly — root present AND anchor sealed", async () => {
    const ready = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: true }));
    expect(await ready.healthCheck()).toBe(true);
    const unsealed = new InternalKmsProvider(storeOf({ roots: new Map([[1, root()]]), currentGeneration: 1, anchorSealed: false }));
    expect(await unsealed.healthCheck()).toBe(false);
    const rootless = new InternalKmsProvider(storeOf({ roots: new Map(), currentGeneration: null, anchorSealed: true }));
    expect(await rootless.healthCheck()).toBe(false);
  });
});
