/**
 * DEK custody — the consumer-side implementation of the dal-pg
 * FieldKeyCustodyPort (piece 4 Q4.3: custody is a port injected in the
 * DAL/bootstrap; the DAL is a leaf and never sees this module).
 *
 * Shape ported from the M1-frozen prototype evidence
 * (`sdk/src/crypto/crypto-keys.ts` — canonical table shape, never imported
 * as a dependency) and wired to the mesh custody of piece 1:
 *
 * - the per-record DEK is born lazy at the first secured write: 32 bytes
 *   of entropy, wrapped with the mesh-resident root, stored in
 *   `<schema>.crypto_keys` as `wrapped:v1:<gen>:` — the plaintext DEK never
 *   persists anywhere;
 * - resolution is get-or-create within the caller's transaction (the dal
 *   write-path passes its tx-scoped executor): key row + base row + ext
 *   row commit atomically;
 * - concurrent first-writes race on the PRIMARY KEY: the loser re-reads
 *   the winner's wrapped DEK — one key per subject, always;
 * - a shredded key (`destroyed_at` set) is terminal evidence: resolving it
 *   is a codified error, never a silent re-mint — re-creating custody over
 *   a shredded subject would resurrect erased data.
 *
 * Fail-closed inheritance: an unsealed mesh makes unwrap/wrap throw inside
 * the provider — the write fails closed, exactly as piece 11 F11.3 binds.
 */

import { randomBytesWeb } from "../crypto/random-web.js";
import { FleKeyDestroyedError, type FieldKeyCustodyPort } from "@primebrick/dal-pg";
import { InternalKmsProvider } from "./internal-kms-provider.js";

/** The subject's key was crypto-shredded — terminal evidence state, never
 *  a silent re-mint. The class is owned by the dal custody-port contract
 *  (the port owner defines destruction semantics); re-exported here so
 *  existing consumers keep one import surface. */
export { FleKeyDestroyedError };

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

interface CryptoKeyRow {
  subject_id: string;
  wrapped_dek: string | null;
  destroyed_at: unknown;
}

export class MeshDekCustody implements FieldKeyCustodyPort {
  private readonly provider: InternalKmsProvider;

  constructor(mesh: ConstructorParameters<typeof InternalKmsProvider>[0]) {
    this.provider = new InternalKmsProvider(mesh);
  }

  async resolveDek(input: {
    schema: string;
    subject: string;
    execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
  }): Promise<Uint8Array> {
    const { schema, subject, execute } = input;
    if (!IDENTIFIER_RE.test(schema)) throw new Error(`invalid schema identifier: ${schema}`);
    const table = `"${schema}".crypto_keys`;

    const found = await execute(
      `SELECT subject_id, wrapped_dek, destroyed_at FROM ${table} WHERE subject_id = $1`,
      [subject],
    );
    const existing = found.rows[0] as CryptoKeyRow | undefined;
    if (existing !== undefined) {
      if (existing.destroyed_at !== null && existing.destroyed_at !== undefined) {
        throw new FleKeyDestroyedError(
          `crypto key for subject ${subject} was destroyed — the data is erased by construction and custody never resurrects it`,
        );
      }
      if (typeof existing.wrapped_dek === "string") {
        return this.provider.unwrap(existing.wrapped_dek);
      }
    }

    // Absent (or null-wrapped legacy row): mint fresh custody — 32B entropy,
    // mesh-root wrapped, inserted race-safe. The loser's re-read observes
    // the winner's row: exactly one DEK per subject, fleet-wide.
    const dek = randomBytesWeb(32);
    const wrapped = await this.provider.wrap(dek);
    await execute(
      `INSERT INTO ${table} (subject_id, wrapped_dek) VALUES ($1, $2) ON CONFLICT (subject_id) DO NOTHING`,
      [subject, wrapped],
    );
    const winner = await execute(
      `SELECT subject_id, wrapped_dek, destroyed_at FROM ${table} WHERE subject_id = $1`,
      [subject],
    );
    const winnerRow = winner.rows[0] as CryptoKeyRow | undefined;
    if (winnerRow?.wrapped_dek !== undefined && winnerRow?.wrapped_dek !== null) {
      return this.provider.unwrap(winnerRow.wrapped_dek);
    }
    throw new Error(`crypto key resolution for subject ${subject} failed after insert — inconsistent custody state`);
  }
}
