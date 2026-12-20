/**
 * Mesh client boot sync — the consumer-side pull of piece 11 anatomy point 3
 * (ratified): "Mesh client — SDK-level in OGNI servizio: boot → check Redis
 * (esiste? fetch : genera race-safe SET NX); window generations in RAM;
 * reactive self-heal al primo traffico; reseed anti-stale; hint subscription
 * metadata-only → refresh pull, MAI materiale sul bus."
 *
 * Consumers NEVER generate — genesis ownership in v1 practice belongs to the
 * KMS service boot (always-on in dev); a consumer finding an empty mesh
 * simply observes "no root" and every custody operation fails closed with
 * the unified codified error (piece 11 anatomy point 5: ONE machinery for
 * genesis-incomplete / volatile-loss-pre-ceremony / mesh-down).
 *
 * The anchor-seal state is PG-metadata by contract (piece 11 anatomy point 4:
 * "rotation state machine vive in PG-metadata, MAI in Redis — Redis porta
 * solo materiale vivo"; point 1: "il FE legge stato da PG-metadata/Redis").
 * The pull therefore reads `galahad.root_anchor` EXISTENCE ONLY — metadata,
 * never key material — through the consumer's own PG executor. F11.3 binds
 * the equivalence: anchor-not-sealed ≡ root-unavailable for write purposes.
 *
 * Anti-stale reseed (ratified piece 1): the RAM copy converges to the
 * rendezvous at boot and on hint events. Rotation-window adoption is
 * monotonic-additive; retirement convergence is window-replace — the
 * rendezvous is authoritative (feature-field-security-fle D9.13), safe
 * because retirement happens only when zero stale rows exist fleet-wide.
 */

import { RedisMeshRootStore, KMS_MESH_RENDEZVOUS_KEY } from "./redis-mesh-root-store.js";
import { decodeMeshWindow } from "./mesh-payload.js";

export interface MeshSyncPorts {
  /** Redis GET on the rendezvous key — null when absent. */
  redisGet: (key: string) => Promise<string | null>;
  /** PG-metadata probe: true when the anchor row exists (ceremony committed).
   *  Metadata-only — the query is an existence check, never key material. */
  anchorExists: () => Promise<boolean>;
}

export interface MeshSyncOutcome {
  action: "adopted" | "mesh-empty";
  generation: number | null;
  anchor_sealed: boolean;
}

/** Boot/hint sync — pull the mesh rendezvous into the RAM store and pin the
 *  custody-seal fact. Idempotent and monotonic: safe on every hint event. */
export async function syncMeshFromInfra(
  store: RedisMeshRootStore,
  ports: MeshSyncPorts,
): Promise<MeshSyncOutcome> {
  const raw = await ports.redisGet(KMS_MESH_RENDEZVOUS_KEY);
  const sealed = await ports.anchorExists();
  if (sealed) {
    store.markAnchorSealed();
  }
  if (raw === null) {
    return { action: "mesh-empty", generation: null, anchor_sealed: sealed };
  }
  // Window-replace semantics (feature-field-security-fle D9.13): the
  // rendezvous payload IS the authoritative window — adoption is monotonic
  // for rotation joins, but retirement can only converge through replace.
  // A generation absent from the payload dies from RAM; nothing physical
  // can reference it because retirement happens only at total sweep
  // completion.
  const window = decodeMeshWindow(raw);
  store.replaceWindow(window);
  let current: number | null = null;
  for (const generation of window.keys()) {
    if (current === null || generation > current) current = generation;
  }
  return { action: "adopted", generation: current, anchor_sealed: sealed };
}

/** Canonical PG-metadata anchor probe — existence only, never key material.
 *  Wired by the consumer with its own dal pool executor. */
export async function anchorExistsPg(
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>,
): Promise<boolean> {
  const r = await execute("SELECT 1 AS one FROM galahad.root_anchor LIMIT 1", []);
  return r.rows.length > 0;
}
