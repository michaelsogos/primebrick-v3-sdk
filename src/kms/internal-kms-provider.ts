/**
 * InternalKmsProvider — the Primebrick internal KMS custody provider.
 *
 * Contract source: feature-field-security-fle.md pieces 1/10/11:
 * - the root lives in the memory-mesh ONLY (RAM copies + Redis rendezvous,
 *   never at-rest with the data); wrapping is LOCAL with the mesh-resident
 *   root — KMS-service-down never stops custody ops (piece 1 economics).
 * - wrapped blob self-describing `wrapped:v1:<gen>:<base64url(iv‖ct‖tag)>`
 *   (piece 10 derivazione #1) — never a generation column.
 * - windowed generations (fabric precedent): new wraps use the CURRENT
 *   generation; unwraps accept ANY generation still in-window.
 * - fail-closed until anchor sealed (piece 11 F11.3): wrap/unwrap refuse
 *   with the codified custody error while the durability chain is
 *   incomplete — ciphertext written pre-anchor would violate the key law
 *   (keys die exactly when the data dies, never before).
 * - crypto anatomy inherited from piece 6.5: AES-256-GCM `node:crypto`
 *   sync physics (12B random iv, 16B tag) — the port shape stays async
 *   because vendor adapters (network KMS) share the same interface.
 *
 * The provider never knows HOW the mesh store is backed — Redis/RAM mesh
 * in production, in-memory doubles in tests. It only knows the contract.
 */

import { aesGcmOpen, aesGcmSeal } from "../crypto/aes-gcm.js";
import { base64ToBytes, bytesToBase64url, randomBytesWeb } from "../crypto/random-web.js";
import type { KmsProvider } from "../crypto/kms-provider.js";
import { KmsOperationError } from "../crypto/kms-provider.js";
import { buildWrappedBlob, parseWrappedBlob, WrappedBlobFormatError } from "./mesh-blob-format.js";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The mesh root contract the provider consumes — a local RAM view of the
 *  fleet mesh: current generation, root material per in-window generation,
 *  and the custody seal state. Sync because the mesh is memory-resident by
 *  design (piece 1: steady-state custody is local, never a network op). */
export interface MeshRootStore {
  /** Current root generation — null when no root exists in the mesh. */
  currentGeneration(): number | null;
  /** Root material for an in-window generation — null when absent/retired. */
  rootFor(generation: number): Uint8Array | null;
  /** Custody seal state — true only after the anchor ceremony committed. */
  anchorSealed(): boolean;
}

/** Custody fail-closed violation — the durability chain is incomplete
 *  (no root in mesh, or anchor not yet sealed). Machine-readable `code`
 *  for the RFC7807 surface (piece 11 F11.3 binding). */
export class FleCustodyUnsealedError extends Error {
  readonly code = "FLE_CUSTODY_UNSEALED";
  constructor(message: string) {
    super(message);
    this.name = "FleCustodyUnsealedError";
  }
}

export class InternalKmsProvider implements KmsProvider {
  private readonly mesh: MeshRootStore;

  constructor(mesh: MeshRootStore) {
    this.mesh = mesh;
  }

  /** The fail-closed write gate — ciphertext birth requires the complete
   *  durability chain (root in mesh AND anchor sealed). The ratified law
   *  (piece 1/F11.3) is about WRITES: ciphertext born unsealed would be
   *  undurable. Reads never are — see unwrap. */
  private requireSealedRoot(): { generation: number; root: Uint8Array } {
    const { generation, root } = this.requireRoot();
    if (!this.mesh.anchorSealed()) {
      throw new FleCustodyUnsealedError(
        "FLE custody unsealed: the anchor ceremony has not committed — writing ciphertext now would violate the key-durability law (keys die exactly when data dies)",
      );
    }
    return { generation, root };
  }

  /** Root presence only — the physical precondition of ANY custody operation.
   *  Without the root nothing can be read or written, whatever the seal state. */
  private requireRoot(): { generation: number; root: Uint8Array } {
    const generation = this.mesh.currentGeneration();
    const root = generation === null ? null : this.mesh.rootFor(generation);
    if (generation === null || root === null) {
      throw new FleCustodyUnsealedError(
        "FLE custody unavailable: no root key present in the memory-mesh — the platform is pre-genesis or the mesh lost coherence",
      );
    }
    return { generation, root };
  }

  async wrap(plaintextKey: Uint8Array): Promise<string> {
    const { generation, root } = this.requireSealedRoot();
    const iv = randomBytesWeb(IV_BYTES);
    // aesGcmSeal emette ciphertext ‖ tag — byte-identico all'assemblaggio
    // manuale dell'era node: i wrapped blob esistenti restano apribili.
    const sealed = await aesGcmSeal(root, iv, plaintextKey);
    const packed = new Uint8Array(iv.length + sealed.length);
    packed.set(iv, 0);
    packed.set(sealed, iv.length);
    return buildWrappedBlob(generation, bytesToBase64url(packed));
  }

  async unwrap(wrappedKey: string): Promise<Uint8Array> {
    // unwrap is gated on ROOT PRESENCE ONLY — never on the anchor seal.
    // Ratified doctrine (feature-field-security-fle.md F11.3 + KMS anatomy):
    // the fail-closed block is the WRITE path ("mai write parziale"), the
    // platform pre-anchor "vive normale" outside FSE writes, and reads are
    // local steady-state operations on the live mesh key ("KMS spento non
    // blocca nulla in lettura"). Reading existing ciphertext with live keys
    // violates no durability law — and gating it would make the anchor
    // ceremony itself impossible whenever ciphertext pre-exists the seal
    // (disaster/reset hybrid state: KMS boot would circularly die in
    // vault-load). The blob generation is resolved from the mesh window
    // below — a wrong/retired key fails AEAD-intrinsically regardless.
    this.requireRoot();
    let parsed;
    try {
      parsed = parseWrappedBlob(wrappedKey);
    } catch (err) {
      if (err instanceof WrappedBlobFormatError) throw err;
      throw err;
    }
    const root = this.mesh.rootFor(parsed.generation);
    if (root === null) {
      throw new KmsOperationError(
        `root generation ${parsed.generation} is not in the mesh window — retired or never existed; the blob is unopenable by design`,
      );
    }
    const raw = base64ToBytes(parsed.payload);
    if (raw.length < IV_BYTES + TAG_BYTES) {
      throw new WrappedBlobFormatError("payload too short to be authentic");
    }
    const iv = raw.subarray(0, IV_BYTES);
    // ciphertext ‖ tag contigui — la forma nativa di subtle.decrypt.
    const sealed = raw.subarray(IV_BYTES);
    try {
      return await aesGcmOpen(root, iv, sealed);
    } catch (err) {
      throw new KmsOperationError("wrapped blob integrity violation — tampered or foreign", { cause: err });
    }
  }

  async rotateKey(): Promise<void> {
    // Rotation is NEVER a direct call in the internal KMS — it is a human
    // ceremony by ratified arithmetic (piece 10: the anchor rewrap requires
    // the passphrase, which the system never knows). The ceremony state
    // machine owns generation advancement.
    throw new KmsOperationError(
      "rotateKey is not a direct operation of the internal KMS — root rotation is a human ceremony (piece 10 ratified): use the ceremony surface",
    );
  }

  async healthCheck(): Promise<boolean> {
    const generation = this.mesh.currentGeneration();
    if (generation === null) return false;
    if (this.mesh.rootFor(generation) === null) return false;
    return this.mesh.anchorSealed();
  }
}
