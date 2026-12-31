/**
 * SecretVault — the architectural component for rotating internal secrets
 * (WP-A5, arch/nats-durability). First ref: `service_message_key_material`,
 * the rotating parte_B of the fabric message-encryption split key.
 *
 * Why a component and not a config_entries row: config_entries is an
 * audited entity — every write copies the value into the audit trail, so
 * trimming the live row would never erase historical key material and
 * forward secrecy would be cosmetic. This table is deliberately NOT a
 * governed entity: no CRUD endpoints, no OpenAPI/MCP exposure, no entity
 * audit of the material, ever.
 *
 * Model:
 *
 *   PG      <schema>.secret_vault_generations — ONE ROW PER GENERATION:
 *           (scope, name, generation, material, rotated_at, crypto_scheme)
 *           PK (scope, name, generation). The current generation is simply
 *           max(generation) — no duplicated pointer that can diverge.
 *           Rows older than the retention window are physically deleted;
 *           the rows present ARE the key window — readers need no policy.
 *
 *   Writer  SecretVault — instantiated by the owning service (the BE
 *           today; any module tomorrow — the capability lives in the SDK,
 *           writer ownership is a deploy decision). Rotation is serialized
 *           by a PostgreSQL transaction-scoped advisory lock: re-read after
 *           lock acquisition, SQL-only critical section, broadcast after
 *           commit. Boot self-heals missing material; hourly cadence
 *           rotates; every rotation trims the window in the same tx.
 *
 *   Reader  SecretVaultReader — direct-DAL read-only access for services
 *           (A6 wiring). The output shape matches MessageKeyMaterial, so
 *           feeding the MessageKeyProvider is a one-liner. Key material
 *           NEVER transits on NATS: the only message ever published is the
 *           `secret_vault.rotated` metadata hint (scope/name/generation/
 *           rotated_at — no material), and only AFTER the commit.
 *
 * The hint subject is DEDICATED, never the legacy `secret.rotated`: consumers
 * of the legacy subject react by re-fetching the secret through the governed
 * `secret.get` correlation route — legitimate for Redis-distributed shared
 * secrets, but a banned channel for vault material. The vault hint means
 * "re-read through direct DAL", a different consumer reaction, so it must
 * never be multiplexed onto the legacy subject (TOC discovery, A5).
 *
 * crypto_scheme is 'raw-v1' today: encryption-at-rest is NOT simulated.
 * A vault key stored in PG would be security theater; one stored in the
 * SDK artifact adds nothing beyond the existing split-key dual control.
 * When external key custody lands (KMS/attestation endgame), the column
 * carries the envelope format without a contract change.
 */

import { randomBytesWeb, bytesToBase64url, base64ToBytes } from "../crypto/random-web.js";
import { aesGcmSeal, aesGcmOpen } from "../crypto/aes-gcm.js";
import { buildWrappedBlob, parseWrappedBlob, isWrappedBlob } from "../kms/mesh-blob-format.js";
import type { MeshRootStore } from "../kms/internal-kms-provider.js";
import { NatsClient } from "../nats/nats-client.js";
import { logger } from "../lifecycle/logger.js";


// ─── Structural SQL port — satisfied by pg.Pool without a hard pg dep ───────

export interface SqlQueryResult {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
}

export interface SqlClientPort {
  query(text: string, params?: unknown[]): Promise<SqlQueryResult>;
  release(): void;
}

export interface SqlPoolPort {
  query(text: string, params?: unknown[]): Promise<SqlQueryResult>;
  connect(): Promise<SqlClientPort>;
}

// ─── Contract ───────────────────────────────────────────────────────────────

export interface VaultSecretRef {
  /** "global" for fleet-wide secrets, or a service/module scope. */
  scope: string;
  name: string;
}

export interface VaultEntryPolicy {
  ref: VaultSecretRef;
  /** Rotation cadence — rotation happens when the current generation is
   *  older than this (checked at boot and on the interval). */
  rotationMs: number;
  /** Retention window — generations older than this are physically deleted
   *  inside every rotation transaction. */
  retentionMs: number;
}

/** The fabric message-key material — rotating parte_B of the split key. */
export const MESSAGE_KEY_MATERIAL_REF: VaultSecretRef = {
  scope: "global",
  name: "service_message_key_material",
};

/** Ratified policy: hourly rotation, 7-day key window (the retention cap). */
export const MESSAGE_KEY_MATERIAL_POLICY: VaultEntryPolicy = {
  ref: MESSAGE_KEY_MATERIAL_REF,
  rotationMs: 60 * 60 * 1000,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
};

/**
 * Reader output — shaped exactly like MessageKeyMaterial so the A6 wiring
 * is `new MessageKeyProvider(() => reader.readGenerations(ref))`.
 */
export interface VaultGenerations {
  generation: number;
  generations: Record<string, string>;
}

/**
 * Governed hint subjects — metadata only, never material. DEDICATED to the
 * vault: never multiplex onto the legacy `secret.rotated` (see the module
 * doc for why the consumer reaction differs).
 */
export const VAULT_SUBJECTS = {
  ROTATED: "secret_vault.rotated",
} as const;

const TABLE = "secret_vault_generations";
const CRYPTO_SCHEME_RAW = "raw-v1";
const CRYPTO_SCHEME_WRAPPED = "wrapped:v1";

/**
 * Custody fail-closed violation (wave-5, FLE piece-11 ratified): a wrapped
 * row cannot be opened — the mesh root generation that sealed it is absent
 * from the local RAM view (never synced, retired, or the reader was wired
 * without a mesh store at all). Machine-readable by class, never silent:
 * consumers must stay unavailable and retry, never fall back to treating
 * the wrapped blob as key material.
 */
export class VaultUnwrapUnavailableError extends Error {
  constructor(detail: string) {
    super(`VAULT_UNWRAP_UNAVAILABLE: ${detail}`);
    this.name = "VaultUnwrapUnavailableError";
  }
}

const WRAP_IV_BYTES = 12;

/** Wrap one plaintext material string under the CURRENT mesh root generation.
 *  Returns the self-describing blob, or null when no root exists in the local
 *  mesh view (fresh install pre-genesis, sync not yet happened) — the caller
 *  decides between skip-with-retry (graduated writer) and raw write (gate off). */
async function wrapMaterialWithMesh(meshStore: MeshRootStore, plaintextMaterial: string): Promise<string | null> {
  const generation = meshStore.currentGeneration();
  if (generation === null) return null;
  const root = meshStore.rootFor(generation);
  if (!root) return null;
  const iv = randomBytesWeb(WRAP_IV_BYTES);
  const sealed = await aesGcmSeal(root, iv, new TextEncoder().encode(plaintextMaterial));
  const payload = bytesToBase64url(Buffer.concat([Buffer.from(iv), Buffer.from(sealed)]));
  return buildWrappedBlob(generation, payload);
}

/** Unwrap one self-describing blob — the inverse of wrapMaterialWithMesh.
 *  Fail-closed typed: never returns garbage, never swallows. */
async function unwrapMaterialWithMesh(meshStore: MeshRootStore, stored: string): Promise<string> {
  let parsed;
  try {
    parsed = parseWrappedBlob(stored);
  } catch (error) {
    throw new VaultUnwrapUnavailableError(`malformed wrapped blob in vault row: ${error instanceof Error ? error.message : String(error)}`);
  }
  const root = meshStore.rootFor(parsed.generation);
  if (!root) {
    throw new VaultUnwrapUnavailableError(
      `mesh root generation ${parsed.generation} absent from the local RAM view — sync missing or generation retired`,
    );
  }
  const raw = base64ToBytes(parsed.payload);
  const iv = raw.subarray(0, WRAP_IV_BYTES);
  const sealed = raw.subarray(WRAP_IV_BYTES);
  try {
    const plaintext = await aesGcmOpen(root, iv, sealed);
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new VaultUnwrapUnavailableError(`GCM authentication failed on vault row sealed by mesh generation ${parsed.generation}`);
  }
}

/**
 * Advisory lock identity — two-int form (namespace, resource). The namespace
 * is a fixed platform constant documented here; the resource is a stable
 * FNV-1a hash of `<scope>/<name>` so different refs never serialize against
 * each other. Collisions are benign (false sharing, never incorrectness).
 * Advisory locks are cooperative: they work because this component is the
 * ONLY sanctioned writer of the table.
 */
const LOCK_NAMESPACE = 920001;

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
}

const lockKeyOf = (ref: VaultSecretRef) => fnv1a32(`${ref.scope}/${ref.name}`);

function assertValidSchema(schema: string): void {
  // Schema names cannot be query parameters in SQL — they are interpolated,
  // so the identifier is validated by construction at component setup.
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`SECRET_VAULT_SCHEMA_INVALID: "${schema}" is not a safe SQL identifier`);
  }
}

const newMaterial = () => bytesToBase64url(randomBytesWeb(32));

// ─── Writer engine ──────────────────────────────────────────────────────────

export class SecretVault {
  private readonly rotationTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly qualifiedTable: string;

  constructor(
    private readonly deps: {
      pool: SqlPoolPort;
      /** Schema owning the vault table (e.g. "system" for the BE fleet vault). */
      schema: string;
      /** Rotation/retention policies this writer owns — closed registry in code,
       *  never user-facing configuration. */
      policies: readonly VaultEntryPolicy[];
      /** Hint publisher — injectable for tests; defaults to the governed
       *  ephemeral broadcast. Metadata only, never material. */
      publishHint?: (ref: VaultSecretRef, meta: { generation: number; rotated_at: number }) => Promise<void>;
      /** Local mesh RAM view (wave-5 custody) — required for wrapped writes
       *  and migration. Absent = the writer behaves exactly as pre-wave
       *  (raw-v1), which is also the graduation-off path. */
      meshStore?: MeshRootStore;
      /** Graduation gate — consulted freshly at every write decision, never
       *  cached: the operator flip propagates without a restart. Absent or
       *  false = raw writes (pre-wave behavior, byte-identical). True =
       *  wrapped writes + migration/rewrap sweeps on every rotation pass. */
      wrapGate?: () => Promise<boolean>;
    },
  ) {
    assertValidSchema(deps.schema);
    this.qualifiedTable = `${deps.schema}.${TABLE}`;
  }

  private async publishHint(ref: VaultSecretRef, meta: { generation: number; rotated_at: number }): Promise<void> {
    if (this.deps.publishHint) {
      await this.deps.publishHint(ref, meta);
      return;
    }
    await NatsClient.publishEphemeralLossy(VAULT_SUBJECTS.ROTATED, {
      scope: ref.scope,
      name: ref.name,
      generation: meta.generation,
      rotated_at: meta.rotated_at,
    });
  }

  /**
   * Rotate-if-needed: allocate the next generation when the ref has no
   * material yet (boot self-healing) or the current generation is older
   * than the policy cadence. Trimming of expired generations happens in
   * the SAME transaction either way.
   *
   * Critical-section discipline (ratified):
   *   BEGIN → pg_advisory_xact_lock → RE-READ state → maybe INSERT →
   *   DELETE expired → COMMIT → hint broadcast AFTER commit.
   * The lock is transaction-scoped: released automatically on
   * commit/rollback/crash — no TTL, no orphan locks, no second infra.
   */
  async rotateIfNeeded(policy: VaultEntryPolicy): Promise<{ rotated: boolean; generation: number | null }> {
    const { pool } = this.deps;
    // Gate resolution BEFORE the critical section: the flip is an operator
    // decision, not serialized state — a one-pass-stale read is harmless
    // (the migration sweep converges the rows at the next cadence).
    const wrapping = this.deps.meshStore !== undefined && this.deps.wrapGate !== undefined && (await this.deps.wrapGate());
    const client = await pool.connect();
    let rotated = false;
    let generation: number | null = null;
    let rotatedAtMs: number | null = null;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [LOCK_NAMESPACE, lockKeyOf(policy.ref)]);
      // Re-read AFTER lock acquisition — never before: the whole point of
      // the lock is that this read observes any concurrent winner's write.
      const current = await client.query(
        `SELECT generation, EXTRACT(EPOCH FROM rotated_at) * 1000 AS rotated_ms
         FROM ${this.qualifiedTable}
         WHERE scope = $1 AND name = $2
         ORDER BY generation DESC LIMIT 1`,
        [policy.ref.scope, policy.ref.name],
      );
      const row = current.rows[0];
      const currentGeneration = row ? Number(row.generation) : null;
      const currentRotatedMs = row ? Number(row.rotated_ms) : null;
      const due = currentGeneration === null || currentRotatedMs === null || Date.now() - currentRotatedMs >= policy.rotationMs;
      if (due) {
        const nextGeneration = (currentGeneration ?? 0) + 1;
        // wave-5 custody: gate-on writes wrap the material under the current
        // mesh root BEFORE it ever touches the database — plaintext never
        // persists in any form. Mesh unavailable (fresh install pre-genesis,
        // sync gap) = skip-with-retry, never a raw fallback: the in-window
        // rows keep the bus alive while the mesh converges.
        const rawMaterial = newMaterial();
        let storedMaterial = rawMaterial;
        let scheme = CRYPTO_SCHEME_RAW;
        let writeable = true;
        if (wrapping) {
          const blob = await wrapMaterialWithMesh(this.deps.meshStore!, rawMaterial);
          if (blob) {
            storedMaterial = blob;
            scheme = CRYPTO_SCHEME_WRAPPED;
          } else {
            writeable = false;
            logger.warn("secret vault rotation skipped — wrap gate on but no mesh root in local view; retry at next cadence", {
              tags: ["secret-vault"],
              scope: policy.ref.scope,
              name: policy.ref.name,
            });
          }
        }
        if (writeable) {
          // ON CONFLICT DO NOTHING + rowcount — defense in depth even against
          // a writer bypassing the advisory lock: a lost race is detected,
          // never silently overwritten.
          const inserted = await client.query(
            `INSERT INTO ${this.qualifiedTable} (scope, name, generation, material, rotated_at, crypto_scheme)
             VALUES ($1, $2, $3, $4, now(), $5)
             ON CONFLICT (scope, name, generation) DO NOTHING`,
            [policy.ref.scope, policy.ref.name, nextGeneration, storedMaterial, scheme],
          );
          if ((inserted.rowCount ?? 0) > 0) {
            rotated = true;
            generation = nextGeneration;
          } else {
            generation = currentGeneration;
          }
        } else {
          generation = currentGeneration;
        }
      } else {
        generation = currentGeneration;
      }
      // Trimming runs on every pass — rotation or not — so the window stays
      // physical even if a rotation cadence is skipped by downtime.
      await client.query(
        `DELETE FROM ${this.qualifiedTable}
         WHERE scope = $1 AND name = $2 AND rotated_at < now() - ($3 * interval '1 millisecond')`,
        [policy.ref.scope, policy.ref.name, policy.retentionMs],
      );
      // wave-5 migration sweep — same pass, same lock: raw rows from the
      // pre-wave world get rewrapped in place, and rows sealed under a mesh
      // generation that is no longer current get re-sealed under the live
      // one, so in-window rows never outlive the root that protects them.
      if (wrapping) {
        await this.migrateRowsTx(client, policy.ref);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    if (rotated && generation !== null) {
      rotatedAtMs = Date.now();
      // AFTER commit, never inside the transaction: no network I/O inside
      // the lock's critical section.
      await this.publishHint(policy.ref, { generation, rotated_at: rotatedAtMs }).catch((error) => {
        logger.warn("secret vault rotation hint publish failed — consumers refresh on next cadence or boot", {
          tags: ["secret-vault"],
          scope: policy.ref.scope,
          name: policy.ref.name,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      logger.info("secret vault rotation committed", {
        tags: ["secret-vault"],
        scope: policy.ref.scope,
        name: policy.ref.name,
        generation,
      });
    }
    return { rotated, generation };
  }

  /**
   * Migration worker — tx-scoped, MUST run inside the owning advisory lock.
   * Two row classes converge here:
   *   1. raw-v1 plaintext rows (pre-wave writes or graduation-off writes) —
   *      rewrapped under the current mesh root;
   *   2. wrapped rows sealed under a mesh generation that is no longer
   *      current — re-sealed under the live root, so the trim window of the
   *      vault never outlives the mesh window that protects it.
   * Rows sealed under an already-retired mesh generation are unopenable by
   *   construction — logged loud and left for the trim, never silently dropped.
   */
  private async migrateRowsTx(client: SqlClientPort, ref: VaultSecretRef): Promise<number> {
    const meshStore = this.deps.meshStore!;
    const rows = await client.query(
      `SELECT generation, material, crypto_scheme FROM ${this.qualifiedTable}
       WHERE scope = $1 AND name = $2 ORDER BY generation`,
      [ref.scope, ref.name],
    );
    const currentGen = meshStore.currentGeneration();
    if (currentGen === null) return 0;
    let migrated = 0;
    for (const row of rows.rows) {
      const generation = Number(row.generation);
      const stored = String(row.material);
      let plaintext: string | null = null;
      let needsRewrap = false;
      if (!isWrappedBlob(stored)) {
        plaintext = stored;
        needsRewrap = true;
      } else {
        let blobGen: number | null = null;
        try {
          blobGen = parseWrappedBlob(stored).generation;
        } catch {
          blobGen = null;
        }
        if (blobGen !== null && blobGen !== currentGen) {
          try {
            plaintext = await unwrapMaterialWithMesh(meshStore, stored);
            needsRewrap = true;
          } catch (error) {
            logger.warn("secret vault migration: row sealed under retired/unavailable mesh root — left for trim, never silently dropped", {
              tags: ["secret-vault"],
              scope: ref.scope,
              name: ref.name,
              generation,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      if (!needsRewrap || plaintext === null) continue;
      const blob = await wrapMaterialWithMesh(meshStore, plaintext);
      if (!blob) break; // root vanished mid-pass — next cadence converges
      const updated = await client.query(
        `UPDATE ${this.qualifiedTable} SET material = $4, crypto_scheme = $5
         WHERE scope = $1 AND name = $2 AND generation = $3`,
        [ref.scope, ref.name, generation, blob, CRYPTO_SCHEME_WRAPPED],
      );
      if ((updated.rowCount ?? 0) > 0) migrated++;
    }
    if (migrated > 0) {
      logger.info("secret vault migration sweep committed", { tags: ["secret-vault"], scope: ref.scope, name: ref.name, migrated });
    }
    return migrated;
  }

  /**
   * Public migration entry — one self-contained pass over one ref, for boot
   * wiring and operator-driven convergence. Inert by construction when the
   * graduation gate is off or no mesh store is wired.
   */
  async migrateToWrapped(ref: VaultSecretRef): Promise<{ migrated: number }> {
    if (!this.deps.meshStore || !this.deps.wrapGate) return { migrated: 0 };
    if (!(await this.deps.wrapGate())) return { migrated: 0 };
    const { pool } = this.deps;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [LOCK_NAMESPACE, lockKeyOf(ref)]);
      const migrated = await this.migrateRowsTx(client, ref);
      await client.query("COMMIT");
      return { migrated };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Boot provisioning — ensure every owned ref has live material. */
  async ensureAll(): Promise<void> {
    for (const policy of this.deps.policies) {
      await this.rotateIfNeeded(policy);
    }
  }

  /** Interval driver — ensure now, then check every policy cadence.
   *  Idempotent per ref: a lifecycle re-run must not stack intervals. */
  startAutoRotation(): void {
    for (const policy of this.deps.policies) {
      const timerKey = `${policy.ref.scope}/${policy.ref.name}`;
      if (this.rotationTimers.has(timerKey)) continue;
      void this.rotateIfNeeded(policy).catch((error) =>
        logger.error("secret vault boot provisioning failed", {
          tags: ["secret-vault"],
          scope: policy.ref.scope,
          name: policy.ref.name,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      const timer = setInterval(() => {
        void this.rotateIfNeeded(policy).catch((error) =>
          logger.error("secret vault scheduled rotation failed — retrying at next cadence", {
            tags: ["secret-vault"],
            scope: policy.ref.scope,
            name: policy.ref.name,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }, policy.rotationMs);
      this.rotationTimers.set(timerKey, timer);
    }
  }

  /** Stop all cadence timers (shutdown/tests). */
  stop(): void {
    for (const timer of this.rotationTimers.values()) clearInterval(timer);
    this.rotationTimers.clear();
  }
}

// ─── Reader port ────────────────────────────────────────────────────────────

/**
 * Read-only access to the vault generations of a ref. Services consume this
 * through direct DAL — never over NATS. No policy knowledge required: rows
 * older than the retention window no longer exist, so everything present
 * belongs to the live key window.
 */
export class SecretVaultReader {
  private readonly qualifiedTable: string;
  private readonly deps: { pool: SqlPoolPort; schema: string; meshStore?: MeshRootStore };

  constructor(deps: { pool: SqlPoolPort; schema: string; meshStore?: MeshRootStore }) {
    assertValidSchema(deps.schema);
    this.deps = deps;
    this.qualifiedTable = `${deps.schema}.${TABLE}`;
  }

  /** null when the ref has no material yet (pre-boot or after a wipe — the
   *  owning writer self-heals it; consumers stay unavailable and retry).
   *
   *  wave-5 custody: rows are self-describing per record — `wrapped:v1`
   *  blobs open through the wired mesh RAM view, raw rows pass through
   *  unchanged (graduation window tolerance). A wrapped row without mesh
   *  root material is a typed fail-closed violation, never silent garbage. */
  async readGenerations(ref: VaultSecretRef): Promise<VaultGenerations | null> {
    const result = await this.deps.pool.query(
      `SELECT generation, material FROM ${this.qualifiedTable}
       WHERE scope = $1 AND name = $2
       ORDER BY generation DESC`,
      [ref.scope, ref.name],
    );
    if (result.rows.length === 0) return null;
    const generations: Record<string, string> = {};
    for (const row of result.rows) {
      const stored = String(row.material);
      if (isWrappedBlob(stored)) {
        if (!this.deps.meshStore) {
          throw new VaultUnwrapUnavailableError(
            `wrapped vault rows present for ${ref.scope}/${ref.name} but the reader has no mesh store wired — custody configuration defect`,
          );
        }
        generations[String(Number(row.generation))] = await unwrapMaterialWithMesh(this.deps.meshStore, stored);
      } else {
        generations[String(Number(row.generation))] = stored;
      }
    }
    return {
      generation: Number(result.rows[0].generation),
      generations,
    };
  }
}
