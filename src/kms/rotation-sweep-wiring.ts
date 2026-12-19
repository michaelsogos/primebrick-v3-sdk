/**
 * Rotation sweep wiring — the ONE shared composition every FLE owner
 * service wires identically (feature-field-security-fle piece 10 fork C +
 * D9.5). Two independent triggers, one convergent executor:
 *
 *   1. EVENT-DRIVEN (liveness): `galahad.rotation_committed` arrives → re-sync
 *      the mesh window from the rendezvous (the new generation must be in
 *      RAM BEFORE any rewrap can happen) → sweep the owned schema. Queue-
 *      grouped per schema: one replica sweeps, the row-guard arithmetic
 *      makes even a race harmless.
 *   2. BOOT SELF-HEAL (the down-service truth): a service that was down
 *      misses the event entirely — at boot it pulls the rotation state
 *      from PG-metadata, and if its schema is stale it sweeps in
 *      background. NEVER boot-blocking: reads stay correct through the
 *      whole window (piece 10.7 — mixed generation is a legal steady
 *      state), so the sweep is hygiene, never a gate.
 *
 * Both paths are idempotent crash-resumable by the sweep executor's own
 * arithmetic — wiring never adds coordination, only convergence.
 */

import { NatsClient } from "../nats/nats-client.js";
import { logger as defaultLogger } from "../lifecycle/logger.js";
import type { RedisMeshRootStore } from "./redis-mesh-root-store.js";
import { sweepCryptoKeys } from "./sweep-crypto-keys.js";
import { readActiveRotation, schemaHasStaleRows } from "./rotation-state.js";
import type { QueryExecutor } from "../crypto/crypto-keys.js";

export interface RotationSweepWiringPorts {
  /** Owned schema — sovereignty boundary, the only schema ever swept. */
  schema: string;
  /** The service's live mesh view — shared with the custody provider. */
  meshStore: RedisMeshRootStore;
  /** The service's own query executor — dal-pool wired. */
  execute: QueryExecutor;
  /** Mesh re-sync — the service's existing boot-sync closure (redis pull +
   *  window replace). Invoked before every sweep: rewrapping requires the
   *  new generation in RAM. */
  syncMesh: () => Promise<void>;
  log?: (message: string, meta: Record<string, unknown>) => void;
}

/** Wire both triggers. Returns nothing — the wiring is fire-and-forget
 *  lifecycle machinery, and every failure mode inside is loud-but-never-
 *  fatal (the next trigger or the next boot converges). */
export async function wireRotationSweep(ports: RotationSweepWiringPorts): Promise<void> {
  const log =
    ports.log ??
    ((message: string, meta: Record<string, unknown>) => defaultLogger.info(message, meta));
  const tags = ["fle", "rotation", ports.schema];

  const runSweep = async (trigger: string): Promise<void> => {
    try {
      // mesh first — the new generation must be resident before any rewrap
      // physics can run. Pull-based by ratified doctrine: the event never
      // carries material, the rendezvous does.
      await ports.syncMesh();
      const rotation = await readActiveRotation(ports.execute);
      if (rotation === null) return; // no active rotation — nothing to do
      if (!(await schemaHasStaleRows(ports.execute, ports.schema, rotation.generation))) return;
      const outcome = await sweepCryptoKeys({
        execute: ports.execute,
        schema: ports.schema,
        mesh: ports.meshStore,
      });
      log("rotation sweep pass completed", {
        tags,
        trigger,
        generation: rotation.generation,
        swept: outcome.swept,
        remaining_stale: outcome.remaining_stale,
        unopenable: outcome.unopenable,
      });
    } catch (err) {
      // loud-never-fatal: a failed pass leaves a legal mixed state; the next
      // trigger/boot converges. The rotation stays honestly in-progress in
      // the meantime (retirement is never forced).
      defaultLogger.warn("rotation sweep pass failed — will converge at the next trigger", {
        tags,
        trigger,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // boot self-heal — fire-and-forget, never blocking the boot sequence.
  void runSweep("boot-self-heal");

  // event-driven liveness — queue-grouped per schema: exactly one replica
  // runs the sweep pass per fleet notification.
  try {
    await NatsClient.subscribe("galahad.rotation_committed", async () => {
      await runSweep("rotation-event");
    }, { queue: `${ports.schema}-rotation-sweep` });
    // retirement convergence — the retired generation must leave the RAM
    // mesh of LIVE consumers too (the mesh IS memory — piece 1). Re-sync
    // pulls the post-retirement rendezvous and replaceWindow drops it.
    await NatsClient.subscribe("galahad.rotation_retired", async () => {
      try {
        await ports.syncMesh();
      } catch (err) {
        defaultLogger.warn("retirement mesh re-sync failed — next boot converges", {
          tags,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, { queue: `${ports.schema}-rotation-resync` });
  } catch (err) {
    // subscription failure never kills the service — boot self-heal still
    // covers the rotation, just without liveness.
    defaultLogger.warn("rotation event subscription failed — boot self-heal remains the convergence path", {
      tags,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
