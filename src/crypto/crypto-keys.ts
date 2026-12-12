/**
 * Crypto keys — canonical DDL + storage for wrapped DEKs (FLE, M1).
 *
 * Shape verbatim from the ratified canon: `(subject_id, wrapped_dek,
 * destroyed_at)`. Destruction NULLs the key material and stamps
 * `destroyed_at` — the row survives as EVIDENCE of destruction (subject +
 * timestamp), but the key bytes are physically gone. "NOT tombstone" in the
 * canon refers to the business data (cryptographically dead, not flagged) —
 * the key row is the proof-of-destruction artifact.
 *
 * Port injection doctrine (same as MessageKeyProvider): the store NEVER
 * owns the connection — the consumer wires a query executor. The sdk has
 * no pg dependency by design.
 *
 * Tenancy: one table per owning schema (`<schema>.crypto_keys`) — schema
 * sovereignty is a platform invariant; v1 consumer is `crm.crypto_keys`.
 */

/** Minimal query executor port — implemented by the consumer's DAL wiring. */
export type QueryExecutor = (text: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export interface CryptoKeyRow {
  subject_id: string;
  /** NULL after destruction — the key material is gone. */
  wrapped_dek: string | null;
  created_at: Date;
  /** Non-NULL = the subject's key was destroyed (crypto-shredding). */
  destroyed_at: Date | null;
}

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * Canonical DDL for a schema-owned crypto_keys table. This is THE artifact:
 * consumer signed patches are generated from this same constant — the spec
 * lifecycle schema and the production table can never drift apart.
 */
export function cryptoKeysDdl(schema: string): string {
  if (!IDENTIFIER_RE.test(schema)) throw new Error(`invalid schema identifier: ${schema}`);
  return [
    `CREATE SCHEMA IF NOT EXISTS "${schema}";`,
    `CREATE TABLE IF NOT EXISTS "${schema}".crypto_keys (`,
    `  subject_id text PRIMARY KEY,`,
    `  wrapped_dek text NULL,`,
    `  created_at timestamptz NOT NULL DEFAULT now(),`,
    `  destroyed_at timestamptz NULL`,
    `);`,
  ].join("\n");
}

export class PgCryptoKeyStore {
  private readonly schema: string;
  private readonly execute: QueryExecutor;

  constructor(schema: string, execute: QueryExecutor) {
    if (!IDENTIFIER_RE.test(schema)) throw new Error(`invalid schema identifier: ${schema}`);
    this.schema = schema;
    this.execute = execute;
  }

  private table(): string {
    return `"${this.schema}".crypto_keys`;
  }

  async findBySubject(subject: string): Promise<CryptoKeyRow | null> {
    const { rows } = await this.execute(
      `SELECT subject_id, wrapped_dek, created_at, destroyed_at FROM ${this.table()} WHERE subject_id = $1`,
      [subject],
    );
    return (rows[0] as unknown as CryptoKeyRow | undefined) ?? null;
  }

  /**
   * Insert a freshly wrapped DEK. `ON CONFLICT DO NOTHING` + RETURNING makes
   * the concurrent-creation race deterministic: exactly one writer wins;
   * losers get zero rows back and must re-read the winner's key.
   * Returns true when THIS call inserted the row.
   */
  async insertWrapped(subject: string, wrappedDek: string): Promise<boolean> {
    const { rows } = await this.execute(
      `INSERT INTO ${this.table()} (subject_id, wrapped_dek) VALUES ($1, $2)
       ON CONFLICT (subject_id) DO NOTHING RETURNING subject_id`,
      [subject, wrappedDek],
    );
    return rows.length === 1;
  }

  /**
   * Crypto-shredding: the key material is physically erased from the row
   * (NULLed — never overwritten with a blob that could still unwrap), the
   * destruction is stamped. Idempotent: re-destruction is a no-op because
   * the evidence must reflect the FIRST erasure.
   */
  async markDestroyed(subject: string): Promise<void> {
    await this.execute(
      `UPDATE ${this.table()} SET wrapped_dek = NULL, destroyed_at = now()
       WHERE subject_id = $1 AND destroyed_at IS NULL`,
      [subject],
    );
  }
}
