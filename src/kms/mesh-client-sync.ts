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
import { decodeMeshWindow, encodeMeshWindow } from "./mesh-payload.js";

export interface MeshSyncPorts {
  /** Redis GET on the rendezvous key — null when absent. */
  redisGet: (key: string) => Promise<string | null>;
  /** PG-metadata probe: true when the anchor row exists (ceremony committed).
   *  Metadata-only — the query is an existence check, never key material. */
  anchorExists: () => Promise<boolean>;
  /** Collective-memory self-heal capability (user directive 2026-12-21 — the
   *  ratified anatomy's "reactive self-heal al primo traffico", implemented
   *  after the Dec-19 walking-dead incident): SET NX on the rendezvous.
   *  Optional — consumers wiring it enable republication; absent means
   *  read-only sync exactly as before. */
  redisSetNx?: (key: string, value: string) => Promise<boolean>;
  /** Anti-regression oracle — the max generation anchored in PG metadata.
   *  Republication fires only when RAM-current equals it: a stale consumer
   *  (rotation hint lost) can never regress the mesh by republishing a
   *  retired window. Metadata-only, never key material. */
  maxAnchorGeneration?: () => Promise<number | null>;
  /** Watchdog interval override — test/dev shortening; default 30s. */
  selfHealIntervalMs?: number;
}

export interface MeshSyncOutcome {
  action: "adopted" | "mesh-empty";
  generation: number | null;
  anchor_sealed: boolean;
}


/** Collective-memory watchdog registry — one interval per store, started on
 *  the first adoption with write-capable ports. The periodic re-sync IS the
 *  "first occasion" of the ratified anatomy: loss-while-alive heals within
 *  one interval instead of waiting for a hint that may never come. */
const selfHealWatchdogs = new WeakSet<RedisMeshRootStore>();
function ensureSelfHealWatchdog(store: RedisMeshRootStore, ports: MeshSyncPorts): void {
  if (ports.redisSetNx === undefined || ports.maxAnchorGeneration === undefined) return;
  if (selfHealWatchdogs.has(store)) return;
  selfHealWatchdogs.add(store);
  const interval = ports.selfHealIntervalMs ?? Number(process.env.KMS_MESH_SELFHEAL_INTERVAL_MS ?? 30_000);
  const timer = setInterval(() => {
    syncMeshFromInfra(store, ports).catch(() => {
      // fail-silent by design: a transient Redis/PG error must never kill the
      // watchdog — the next interval is the next occasion.
    });
  }, interval);
  timer.unref();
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
    // COLLECTIVE-MEMORY SELF-HEAL — the rendezvous is gone but this process
    // holds legitimate material in RAM. Guards, all mandatory:
    //  1. anchor sealed — the durability chain was complete when the material
    //     was adopted, so the material is legitimate custody, never minting;
    //  2. RAM-current == max anchored generation — anti-regression: a stale
    //     consumer (rotation hint lost) refuses, the fresh one heals;
    //  3. SET NX — first writer wins atomically; concurrent healers race
    //     harmlessly, everyone converges via window-replace on next sync.
    // Same-material republication ONLY — this path never mints new material
    // (minting over existing ciphertext is the shredding nightmare piece 11
    // correctly forbids; republishing what the fleet already trusts is not).
    const ramCurrent = store.currentGeneration();
    if (
      sealed && ramCurrent !== null &&
      ports.redisSetNx !== undefined && ports.maxAnchorGeneration !== undefined
    ) {
      const anchored = await ports.maxAnchorGeneration();
      if (anchored !== null && ramCurrent === anchored) {
        const window = new Map<number, Buffer>();
        for (const generation of store.windowGenerations()) {
          const material = store.rootFor(generation);
          if (material !== null) window.set(generation, material);
        }
        const won = await ports.redisSetNx(KMS_MESH_RENDEZVOUS_KEY, encodeMeshWindow(window));
        if (won) return { action: "adopted", generation: ramCurrent, anchor_sealed: sealed };
      }
    }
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
  ensureSelfHealWatchdog(store, ports);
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

/** Canonical PG-metadata max-generation oracle — the anti-regression guard
 *  input. Metadata-only: generation numbers, never key material. */
export async function maxAnchorGenerationPg(
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>,
): Promise<number | null> {
  const r = await execute("SELECT max(generation) AS max_gen FROM galahad.root_anchor", []);
  const row = r.rows[0] as { max_gen: number | null } | undefined;
  return row?.max_gen ?? null;
}
