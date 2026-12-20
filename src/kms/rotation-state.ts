/**
 * Rotation state — the PG-metadata read surface of the rotation state
 * machine (feature-field-security-fle piece 11 anatomy point 4, ratified:
 * "rotation state machine vive in PG-metadata, MAI in Redis — Redis porta
 * solo materiale vivo"). The KMS service is the ONLY writer; every consumer
 * reads metadata-only rows through its own executor.
 *
 * Consumers use this for the boot self-heal pull (piece 10 fork C + D9.5):
 * a service that missed the rotation event discovers the in-flight rotation
 * at boot and executes its pending sweep in background — completion never
 * depends on having been online at the right moment.
 */

import type { QueryExecutor } from "../crypto/crypto-keys.js";

export interface ActiveRotation {
  rotation_id: string;
  /** The NEW generation the fleet is rotating to — the sweep target. */
  generation: number;
  state: "rotating" | "sweeping";
  started_at: Date;
}

/** Pull the in-flight rotation, if any — singular by design (D9.3), so at
 *  most one row can be active. Retired rotations are history, not state. */
export async function readActiveRotation(execute: QueryExecutor): Promise<ActiveRotation | null> {
  const { rows } = await execute(
    `SELECT rotation_id, generation, state, started_at FROM galahad.rotation
     WHERE state IN ('rotating', 'sweeping')
     ORDER BY generation DESC LIMIT 1`,
    [],
  );
  const row = rows[0] as { rotation_id: string; generation: number | string; state: string; started_at: Date } | undefined;
  if (!row) return null;
  return {
    rotation_id: row.rotation_id,
    generation: Number(row.generation),
    state: row.state as ActiveRotation["state"],
    started_at: row.started_at,
  };
}

/** Does the given schema still hold live rows below the target generation?
 *  The service-local completion probe — small-table reality makes the scan
 *  irrelevant cost-wise (piece 10: il costo è irrilevante). */
export async function schemaHasStaleRows(
  execute: QueryExecutor,
  schema: string,
  belowGeneration: number,
): Promise<boolean> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`invalid schema identifier: ${schema}`);
  const { rows } = await execute(
    `SELECT 1 FROM "${schema}".crypto_keys
     WHERE wrapped_dek IS NOT NULL
       AND substring(wrapped_dek from '^wrapped:v1:([0-9]+):')::int < $1
     LIMIT 1`,
    [belowGeneration],
  );
  return rows.length > 0;
}
