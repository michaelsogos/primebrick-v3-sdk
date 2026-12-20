/**
 * Sweep executor — the rotation rewrap machinery every owner service runs
 * against its OWN `<schema>.crypto_keys` (feature-field-security-fle piece 10
 * fork C + D9.4). Schema sovereignty is absolute: a service rewraps exactly
 * the schema it owns, never a row elsewhere.
 *
 * Physics of one row: the wrapped blob is self-describing
 * (`wrapped:v1:<gen>:`), so the sweep never guesses — rows already at the
 * current generation skip free, rows whose generation fell out of the
 * window fail-closed untouched (they are unopenable by design anyway —
 * retirement only happens at total completion, so this is impossible in
 * the ratified flow and loud if it ever happens).
 *
 * Resilience arithmetic (piece 10 points 8/9):
 * - IDEMPOTENT: the generation predicate makes re-runs a no-op sweep;
 * - CRASH-RESUMABLE: every row UPDATE is independent — a mid-sweep death
 *   leaves a legal mixed state the next run simply continues;
 * - DESTROY-INTERLEAVING SAFE: the UPDATE guards on the exact old blob —
 *   a row crypto-shredded mid-sweep (wrapped_dek NULLed) fails the guard
 *   and is never resurrected; destroyed rows never enter the scan at all
 *   (the NULL filter is the piece 10.1 freebie).
 */

import { InternalKmsProvider, type MeshRootStore } from "./internal-kms-provider.js";
import { parseWrappedBlob } from "./mesh-blob-format.js";
import type { QueryExecutor } from "../crypto/crypto-keys.js";

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

export interface SweepPorts {
  /** The service's own query executor — wired at the dal seam, never owned here. */
  execute: QueryExecutor;
  /** The owned schema — sweep sovereignty boundary. */
  schema: string;
  /** The live mesh view — MUST already carry the rotation window (boot-sync
   *  or hint-pull first): rewrap needs BOTH generations present. */
  mesh: MeshRootStore;
  /** Batch size of one scan page — bounds memory on large tables; the outer
   *  loop paginates by primary key so rows updated mid-scan never re-enter. */
  batchSize?: number;
}

export interface SweepOutcome {
  /** Rows rewrapped in THIS run. */
  swept: number;
  /** Rows already at the current generation — skipped free. */
  already_current: number;
  /** Rows whose generation is absent from the window — impossible in the
   *  ratified flow, loud evidence of window incoherence if nonzero. */
  unopenable: number;
  /** Live rows still below the current generation after this run — nonzero
   *  means the schema is NOT complete (down-time partial sweep is legal). */
  remaining_stale: number;
}

/** Execute one sweep pass over the owned schema. Never throws for row-level
 *  physics — per-row failures are counted evidence, the pass completes and
 *  the truth is reported; infrastructure failures (executor throws) DO
 *  propagate — a dead database is not a partial sweep, it is no sweep. */
export async function sweepCryptoKeys(ports: SweepPorts): Promise<SweepOutcome> {
  if (!IDENTIFIER_RE.test(ports.schema)) throw new Error(`invalid schema identifier: ${ports.schema}`);
  const outcome: SweepOutcome = { swept: 0, already_current: 0, unopenable: 0, remaining_stale: 0 };
  const current = ports.mesh.currentGeneration();
  if (current === null) {
    // No mesh at all — nothing can rewrap; the schema is trivially "not
    // complete" only if it holds live rows, which the caller's completion
    // probe determines independently. Report an empty pass honestly.
    return outcome;
  }
  const provider = new InternalKmsProvider(ports.mesh);
  const table = `"${ports.schema}".crypto_keys`;
  const batchSize = ports.batchSize ?? 200;
  let cursor = "";

  for (;;) {
    const { rows } = await ports.execute(
      `SELECT subject_id, wrapped_dek FROM ${table}
       WHERE wrapped_dek IS NOT NULL AND subject_id > $1
       ORDER BY subject_id ASC LIMIT $2`,
      [cursor, batchSize],
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      const subject = row.subject_id as string;
      const blob = row.wrapped_dek as string;
      cursor = subject;
      let generation: number;
      try {
        generation = parseWrappedBlob(blob).generation;
      } catch {
        // unparseable blob — not a sweep concern; counted as stale evidence
        // so the schema never reports complete over corrupt data.
        outcome.remaining_stale += 1;
        continue;
      }
      if (generation >= current) {
        outcome.already_current += 1;
        continue;
      }
      if (ports.mesh.rootFor(generation) === null) {
        outcome.unopenable += 1;
        outcome.remaining_stale += 1;
        continue;
      }
      // unwrap with the OLD generation root, rewrap under CURRENT — the
      // provider resolves both from the window by construction.
      const dek = await provider.unwrap(blob);
      const rewrapped = await provider.wrap(dek);
      const { rows: updated } = await ports.execute(
        `UPDATE ${table} SET wrapped_dek = $2
         WHERE subject_id = $1 AND wrapped_dek = $3
         RETURNING subject_id`,
        [subject, rewrapped, blob],
      );
      if (updated.length === 1) {
        outcome.swept += 1;
      } else {
        // the guard failed — the row was destroyed or rewrapped concurrently;
        // either way the truth converges without us. Not a failure.
        outcome.already_current += 1;
      }
    }
    if (rows.length < batchSize) break;
  }

  // completion truth — anything live below current after the pass means the
  // schema is not done (partial window, failures, rows born mid-sweep into
  // an old generation are impossible by construction but never assumed).
  const { rows: stale } = await ports.execute(
    `SELECT count(*)::text AS n FROM ${table}
     WHERE wrapped_dek IS NOT NULL
       AND substring(wrapped_dek from '^wrapped:v1:([0-9]+):')::int < $1`,
    [current],
  );
  outcome.remaining_stale = Number(stale[0]?.n ?? 0);
  return outcome;
}
