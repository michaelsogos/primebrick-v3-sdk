/**
 * VaultSecrets — the config-secret custody reader/writer (vault lane M10-slice,
 * `ai-plans/arch-vault-kms.md` binding design).
 *
 * Why a component separate from ConfigLoader — the ratified five reasons:
 * secrets never live in config_entries (migration shape PIENA — the keys die
 * there entirely); visibility IS enforcement (a `vaultSecrets.require(...)`
 * call site is greppable and teaches; a transparent resolution inside the
 * config cache would hide the sensitive material and re-open the leak bug
 * class); failure semantics differ (missing required secret = the service
 * must not boot — fail-closed, never the config loader's tolerated empty);
 * rotation lifecycles differ; the stores are physically distinct.
 *
 * Physical layout (binding #3): ciphertext rests inline in PG rows of the
 * VaultStorage surface itself — `avalon.vault_entries`, ONE ROW PER VERSION
 * (fabric SecretVault precedent: current = max(revision), never a duplicated
 * pointer that can diverge). NEVER byte-path/SeaweedFS: the payload is tiny,
 * platform-written, and already ciphertext — safe-in-backup by construction
 * (piece 10 argument). The scan pipeline never applies: this is not an
 * upload.
 *
 * Custody composition (binding: una sola custody boundary): each secret has
 * its own DEK in `avalon.crypto_keys` under subject `vault:<scope>:<key>`,
 * wrapped by the mesh root — the identical envelope machinery as FLE. Value
 * encryption is `sealFieldValue`/`openFieldValue` — the ciphertext carries
 * the `enc:v1:` envelope shape. The plaintext DEK never persists anywhere.
 *
 * Consumption physics: direct-DAL, NEVER NATS (the fabric boot precedent —
 * NATS is not up yet when the loader runs). Load once at boot → in-memory
 * cache → get()/require() on the hot path with zero DB hits. Plaintexts
 * live only in this process's RAM, never at rest, never on the wire.
 */

import { openFieldValue, sealFieldValue } from "../crypto/field-crypto.js";

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
const KEY_RE = /^[a-z_][a-z0-9_]*$/;
const SCOPE_RE = /^[a-z_][a-z0-9_]*$/;

/** The DEK custody subject for a vault secret — one DEK per secret, the
 *  unit of crypto-shredding and rotation. DASH-separated, never colons:
 *  the envelope grammar embeds the subject in the ciphertext itself
 *  (`enc:v1:<subject>:<payload>` — field-crypto.ts), so colons are format-
 *  forbidden. Dash is unambiguous because scope/key are snake-only
 *  identifiers (`[a-z0-9_]`) — the separator can never appear inside them. */
export function vaultSubject(scope: string, key: string): string {
  return `vault-${scope}-${key}`;
}

/** Codified missing-required-secret refusal — the message MUST carry the
 *  key name: an operator reading the boot failure knows exactly what is
 *  missing. Spec gate G5 pins this contract. */
export class VaultSecretMissingError extends Error {
  readonly code = "VAULT_SECRET_MISSING";
  constructor(scope: string, key: string) {
    super(`Missing required vault secret: ${key} (scope ${scope}) — the service cannot boot without it`);
    this.name = "VaultSecretMissingError";
  }
}

/** Minimal SQL executor port — satisfied by a pg pool adapter at the boot
 *  seam (the same shape the mesh custody consumes), never a hard pg dep. */
export type VaultSqlExecutor = (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;

/** Minimal DEK resolution port — production wires MeshDekCustody.resolveDek
 *  (get-or-create, race-safe); tests inject deterministic doubles. The DEK
 *  is the plaintext key material of exactly one secret, resolved inside
 *  the process and never persisted. */
export type VaultDekResolver = (input: {
  schema: string;
  subject: string;
  execute: VaultSqlExecutor;
}) => Promise<Uint8Array>;

export interface VaultEntryRow {
  scope: string;
  key: string;
  revision: number;
  ciphertext: string;
}

export interface VaultSecretsDeps {
  execute: VaultSqlExecutor;
  resolveDek: VaultDekResolver;
  /** Schema owning the vault tables — `avalon` per the binding placement;
   *  injectable for tests. */
  schema?: string;
}

export class VaultSecrets {
  private readonly execute: VaultSqlExecutor;
  private readonly resolveDek: VaultDekResolver;
  private readonly schema: string;
  private cache: Map<string, string> | null = null;

  constructor(deps: VaultSecretsDeps) {
    const schema = deps.schema ?? "avalon";
    if (!IDENTIFIER_RE.test(schema)) throw new Error(`invalid schema identifier: ${schema}`);
    this.execute = deps.execute;
    this.resolveDek = deps.resolveDek;
    this.schema = schema;
  }

  private table(): string {
    return `"${this.schema}".vault_entries`;
  }

  private static assertKey(key: string): void {
    if (!KEY_RE.test(key)) throw new Error(`invalid vault key identifier: ${key}`);
  }

  private static assertScope(scope: string): void {
    if (!SCOPE_RE.test(scope)) throw new Error(`invalid vault scope identifier: ${scope}`);
  }

  private cacheKey(scope: string, key: string): string {
    return `${scope}:${key}`;
  }

  /** Latest revision of every alive entry — DISTINCT ON keeps exactly the
   *  max-revision row per (scope, key); readers never apply window policy. */
  private async readLatestRows(): Promise<VaultEntryRow[]> {
    const { rows } = await this.execute(
      `SELECT DISTINCT ON (scope, key) scope, key, revision, ciphertext
       FROM ${this.table()}
       WHERE deleted_at IS NULL
       ORDER BY scope, key, revision DESC`,
      [],
    );
    return rows as unknown as VaultEntryRow[];
  }

  /** Boot load — pull every vault entry, open each ciphertext in-process
   *  with its subject DEK, cache the plaintexts. NEVER NATS, never lazy:
   *  a secret the service needs must be present before service-specific
   *  init runs (pena il servizio non parte — the ratified rule). */
  async load(): Promise<void> {
    const rows = await this.readLatestRows();
    const cache = new Map<string, string>();
    for (const row of rows) {
      const dek = await this.resolveDek({
        schema: this.schema,
        subject: vaultSubject(row.scope, row.key),
        execute: this.execute,
      });
      cache.set(this.cacheKey(row.scope, row.key), await openFieldValue(dek, row.ciphertext));
    }
    this.cache = cache;
  }

  /** Re-pull after a rotation hint — idempotent, monotonic with the store. */
  async reload(): Promise<void> {
    await this.load();
  }

  /** Cache read — null when absent. Throws if load() never ran: consuming
   *  before the boot slot is a programming error and must be loud. */
  get(key: string, scope = "global"): string | null {
    VaultSecrets.assertKey(key);
    VaultSecrets.assertScope(scope);
    if (this.cache === null) {
      throw new Error("VaultSecrets.load() must be called before get()");
    }
    return this.cache.get(this.cacheKey(scope, key)) ?? null;
  }

  /** Cache read, fail-closed — the missing-required refusal names the key
   *  so the boot failure is actionable. Pena il servizio non parte. */
  require(key: string, scope = "global"): string {
    const value = this.get(key, scope);
    if (value === null || value === "") {
      throw new VaultSecretMissingError(scope, key);
    }
    return value;
  }

  /** Seal a plaintext for a governed write — the sealing half of `write()`,
   *  without the INSERT. The governed write surface (arch-vault-kms V3)
   *  rides the DAL entity create so the @AuditTrail machinery produces the
   *  fact-of-change audit row; the sealing itself — DEK resolution, subject
   *  derivation, envelope format — must remain THIS class's single source
   *  of truth or the custody invariants fork. The plaintext never leaves
   *  the caller's memory: what comes back is the envelope ciphertext only. */
  async sealForWrite(input: { key: string; plaintext: string; scope?: string }): Promise<{ scope: string; key: string; ciphertext: string }> {
    const scope = input.scope ?? "global";
    VaultSecrets.assertKey(input.key);
    VaultSecrets.assertScope(scope);
    const subject = vaultSubject(scope, input.key);
    const dek = await this.resolveDek({ schema: this.schema, subject, execute: this.execute });
    return { scope, key: input.key, ciphertext: await sealFieldValue(dek, subject, input.plaintext) };
  }

  /** Write a new revision of a secret — rotation IS a new row (versioning
   *  IS rotation, the ratified surface doctrine). The plaintext is sealed
   *  BEFORE touching the store: the value at rest is always the envelope
   *  ciphertext, in rows, in audit, in backups. Returns the revision. */
  async write(input: { key: string; plaintext: string; scope?: string; actor?: string | null }): Promise<number> {
    const scope = input.scope ?? "global";
    VaultSecrets.assertKey(input.key);
    VaultSecrets.assertScope(scope);
    const subject = vaultSubject(scope, input.key);
    const dek = await this.resolveDek({ schema: this.schema, subject, execute: this.execute });
    const ciphertext = await sealFieldValue(dek, subject, input.plaintext);

    // Version allocation inside the INSERT's own CTE — concurrent writers
    // race on the (scope, key, revision) unique constraint; the loser retries
    // once against the winner's row, exactly like the custody DEK race.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { rows } = await this.execute(
          `WITH cur AS (
             SELECT COALESCE(MAX(revision), 0) AS v FROM ${this.table()} WHERE scope = $1 AND key = $2
           )
           INSERT INTO ${this.table()} (scope, key, revision, ciphertext, created_by)
           SELECT $1, $2, cur.v + 1, $3, $4 FROM cur
           RETURNING revision`,
          [scope, input.key, ciphertext, input.actor ?? null],
        );
        const revision = Number((rows[0] as { revision: number | bigint }).revision);
        if (this.cache !== null) {
          this.cache.set(this.cacheKey(scope, input.key), input.plaintext);
        }
        return revision;
      } catch (error) {
        const message = (error as Error).message ?? "";
        const isRace = message.includes("duplicate key") || message.includes("unique constraint");
        if (!isRace || attempt === 1) throw error;
      }
    }
    throw new Error("unreachable — vault write retry loop");
  }

  /** Just-in-time migration (fabric boot-self-heal precedent): when the
   *  vault has NO row for the key but a plaintext legacy config value
   *  exists, seal it in as revision 1. Returns true when THIS call migrated.
   *  The caller owns deleting the legacy config row in the same boot —
   *  migration shape PIENA: the plaintext dies, no zombie pointer. */
  async migratePlaintext(input: { key: string; plaintext: string; scope?: string; actor?: string | null }): Promise<boolean> {
    const scope = input.scope ?? "global";
    VaultSecrets.assertKey(input.key);
    VaultSecrets.assertScope(scope);
    const { rows } = await this.execute(
      `SELECT COUNT(*) AS n FROM ${this.table()} WHERE scope = $1 AND key = $2`,
      [scope, input.key],
    );
    const count = Number((rows[0] as { n: number | bigint }).n);
    if (count > 0) return false;
    await this.write({ key: input.key, plaintext: input.plaintext, scope, actor: input.actor ?? null });
    return true;
  }
}
