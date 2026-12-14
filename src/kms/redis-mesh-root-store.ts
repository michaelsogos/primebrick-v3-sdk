/**
 * RedisMeshRootStore — the RAM-resident fleet mesh view backing custody
 * ops (feature-field-security-fle piece 1). The mesh IS memory: Redis is
 * only the rendezvous substrate that lets RAM copies converge across
 * processes and survive any single process death (piece 1 economics —
 * steady-state custody never depends on the KMS service being alive).
 *
 * The store is a pure state holder implementing the MeshRootStore
 * contract consumed by InternalKmsProvider: genesis resolution (adopt-
 * or-mint, SET NX race) lives in the service-side genesis engine; this
 * class only keeps the truthful local view. Sync accessors by design —
 * steady-state wrap/unwrap is a local memory operation, never a network
 * round-trip.
 */

import type { MeshRootStore } from "./internal-kms-provider.js";

/** The rendezvous key — fleet-wide constant, pinned by the M2 live spec
 *  (`kms:mesh:*` survival scan). Consumers never hardcode their own. */
export const KMS_MESH_RENDEZVOUS_KEY = "kms:mesh:root";

export class RedisMeshRootStore implements MeshRootStore {
  private readonly roots = new Map<number, Buffer>();
  private current: number | null = null;
  private sealed = false;

  currentGeneration(): number | null {
    return this.current;
  }

  rootFor(generation: number): Buffer | null {
    return this.roots.get(generation) ?? null;
  }

  anchorSealed(): boolean {
    return this.sealed;
  }

  /** Adopt root material into the RAM view — generation arithmetic is
   *  monotonic: a newer generation always wins the current pointer; older
   *  generations stay in-window for unwraps of historical ciphertext. */
  adoptRoot(generation: number, rootMaterial: Buffer): void {
    this.roots.set(generation, rootMaterial);
    if (this.current === null || generation > this.current) {
      this.current = generation;
    }
  }

  /** The custody seal flips exactly once per generation lifecycle — when
   *  the anchor ceremony commits. Never flips back: unsealing would mean
   *  the durability chain broke, which is a platform-fatal operator
   *  procedure, not a runtime state. */
  markAnchorSealed(): void {
    this.sealed = true;
  }
}
