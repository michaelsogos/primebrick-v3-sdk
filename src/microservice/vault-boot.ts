/**
 * VaultSecretLoader boot wiring — arch-vault-kms binding #8 (boot-order
 * evidence): the loader sits AFTER Redis cache init (the mesh rendezvous is
 * Redis — root unavailable before it) and BEFORE `onReady`, inside the
 * factory for every service, exactly where piece 11 ("SDK-level in OGNI
 * servizio") wants the mesh sync.
 *
 * What this module does, in order:
 *   1. mesh sync — RedisMeshRootStore + MeshDekCustody, the same machinery
 *      the FLE custody uses, dedicated store instance for the vault path
 *      (services keep their own FLE mesh store — convergence is part B);
 *   2. VaultSecrets load — direct-DAL never-NATS (fabric precedent) against
 *      `avalon.vault_entries`, retrying on undefined-table (42P01): on a
 *      fresh install the storage brick may apply its migration seconds
 *      after a sibling service boots — fabric's own boot self-heal shape;
 *   3. just-in-time migration — declared secrets still living as plaintext
 *      in the service's own `<schema>.config_entries` are seal-stored into
 *      the vault and HARD-DELETED from config (soft-deleted rows too: the
 *      plaintext must die everywhere, migration shape (a) PIENA ratified).
 *      `generate_bytes` declarations (platform-generated class — mfa
 *      precedent) are created when absent everywhere;
 *   4. enforcement — a declared `required` secret still missing after load
 *      + migration is a fatal boot error naming every missing key (the
 *      ratified "pena il servizio non parte" rule), never a silent
 *      degraded boot;
 *   5. rotation propagation — the `vault.rotated` metadata-only hint
 *      (pinned in the plan: scope/key/version, never material) triggers a
 *      reload + auth re-resolution, so a rotation converges the fleet
 *      without restarts; the same hint doubles as the self-heal trigger.
 */

import { randomBytesWeb, bytesToHex } from "../crypto/random-web.js";
import { VaultSecrets, type VaultSqlExecutor } from "../vault/vault-secrets.js";
import { setVaultSecrets } from "../vault/vault-holder.js";
import { RedisMeshRootStore } from "../kms/redis-mesh-root-store.js";
import { MeshDekCustody } from "../kms/dek-custody.js";
import { syncMeshFromInfra, anchorExistsPg, maxAnchorGenerationPg } from "../kms/mesh-client-sync.js";
import { getRedisClient } from "../cache/redis-client.js";
import { invalidateAuthConfig, loadAuthConfig } from "../auth/auth-config-cache.js";
import type { SqlPoolPort } from "../secrets/secret-vault.js";
import { logger } from "../lifecycle/logger.js";
import { NatsClient } from "../nats/nats-client.js";
import { extJsonStringify } from "../json/ext-json.js";

/** NATS subject carrying rotation hints — metadata only (scope/key/version),
 *  never key material. Pinned in arch-vault-kms.md design section. */
export const VAULT_ROTATED_SUBJECT = "vault.rotated";

/** JetStream stream carrying the vault event family — ensured at every boot
 *  of the vault machinery, because the platform publish primitive is
 *  JetStream-durable: publishing to a subject no stream captures never
 *  receives its PubAck and the client times out (the exact failure observed
 *  2026-12-17 — rotations converged through best-effort core delivery while
 *  every publish errored). Hints are ephemeral by nature — a service down
 *  during a rotation reloads the vault at boot anyway — so retention is a
 *  short staleness bound, never a replay log. */
export const VAULT_EVENTS_STREAM = "VAULT";
const VAULT_HINTS_MAX_AGE_SECS = 3600;

/** Declaration of one secret the service consumes — drives just-in-time
 *  migration from config_entries and boot-time enforcement. snake_case per
 *  data-model conventions (shared wire-visible type). */
export interface VaultSecretDeclaration {
  /** Vault key — the same name it had in config_entries, never renamed. */
  key: string;
  /** Scope — default "global" (fleet-wide secrets). */
  scope?: string;
  /** Default true — missing after migration+load = fatal boot error. */
  required?: boolean;
  /** Default true — migrate plaintext found in the service's own
   *  config_entries into the vault, then hard-delete the config rows. */
  migrate_from_config?: boolean;
  /** Platform-generated class: byte length to generate when the key is
   *  absent everywhere (mfa_challenge_signing_secret precedent). Undefined
   *  = operator-provided class, never generated. */
  generate_bytes?: number;
}

/** Minimal NATS port — the subscription primitive the factory connection
 *  already exposes, structurally typed to keep this module decoupled. */
export interface VaultBootNatsPort {
  subscribe(subject: string, handler: (payload: unknown) => Promise<void>): Promise<unknown>;
}

export interface VaultBootDeps {
  pool: SqlPoolPort;
  /** The service's own schema (schemas[0]) — where its config_entries live. */
  ownSchema: string;
  /** Service name — migration authorship + log attribution. */
  serviceName: string;
  /** Declared secrets — migration + enforcement source of truth. */
  secrets: readonly VaultSecretDeclaration[];
  nats: VaultBootNatsPort;
}

const IDENTIFIER = /^[a-z][a-z0-9_]*$/;
const UNDEFINED_TABLE = "42P01";
const INFRA_RETRY_ATTEMPTS = 6;
const INFRA_RETRY_DELAY_MS = 2500;

function assertIdentifier(name: string, what: string): void {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`vault-boot: invalid ${what} identifier: ${extJsonStringify(name)}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isUndefinedTable(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === UNDEFINED_TABLE;
}

/** The audit twin `<schema>.config_entries_audit` exists only where the
 *  entity carries @AuditTrail — system schema does (V2 finding: 3 rows
 *  trapped plaintext deltas), us-v3 schemas do not. Probe once per boot:
 *  to_regclass is the cheapest existence oracle, never throws. */
async function auditTwinExists(execute: VaultSqlExecutor, schema: string): Promise<boolean> {
  try {
    const { rows } = await execute(`SELECT to_regclass($1) AS reg`, [`${schema}.config_entries_audit`]);
    return (rows[0] as { reg?: unknown } | undefined)?.reg != null;
  } catch {
    return false;
  }
}

export async function bootVaultSecrets(deps: VaultBootDeps): Promise<VaultSecrets | null> {
  const { pool, ownSchema, serviceName, nats } = deps;
  assertIdentifier(ownSchema, "schema");
  const declarations = deps.secrets ?? [];
  const required = declarations.filter((d) => d.required !== false);

  // standards-exempt: pool.query — boot infra seam mirroring the migration-engine
  // sanctioned pattern (same shape emailsender uses for anchorExistsPg).
  const execute: VaultSqlExecutor = async (sql, params) => {
    const r = await pool.query(sql, params);
    return { rows: r.rows as unknown[] };
  };

  // 1. Mesh sync — the vault DEKs unwrap through the same mesh custody the
  //    platform already runs. No Redis → no mesh root → no vault: degraded
  //    unless the service declared required secrets, in which case the boot
  //    must not succeed on guesswork.
  const redis = getRedisClient();
  if (!redis) {
    if (required.length > 0) {
      throw new Error(
        `VaultSecretLoader: no Redis client — mesh root unreachable, ` +
          `required secrets unavailable (${required.map((d) => d.key).join(", ")})`,
      );
    }
    logger.warn("vault boot skipped — no Redis client, mesh root unreachable", { tags: ["core"] });
    return null;
  }
  const meshStore = new RedisMeshRootStore();
  await syncMeshFromInfra(meshStore, {
    redisGet: async (key) => redis.get(key),
    anchorExists: () => anchorExistsPg(execute),
    redisSetNx: async (key, value) => (await redis.set(key, value, { NX: true })) !== null,
    maxAnchorGeneration: () => maxAnchorGenerationPg(execute),
  });
  const custody = new MeshDekCustody(meshStore);
  const vault = new VaultSecrets({
    execute,
    resolveDek: (input) => custody.resolveDek(input),
  });

  // 2. Load — with the fresh-install tolerance: the vault table lives in the
  //    storage schema and its migration is applied by the storage brick; a
  //    sibling service booting concurrently retries briefly before judging.
  let loaded = false;
  let infraError: unknown = null;
  for (let attempt = 0; attempt < INFRA_RETRY_ATTEMPTS && !loaded; attempt++) {
    try {
      await vault.load();
      loaded = true;
    } catch (err) {
      if (!isUndefinedTable(err)) throw err;
      infraError = err;
      await sleep(INFRA_RETRY_DELAY_MS);
    }
  }

  if (!loaded) {
    if (required.length > 0) {
      throw new Error(
        `VaultSecretLoader: avalon.vault_entries unreachable after ${INFRA_RETRY_ATTEMPTS} attempts — ` +
          `required secrets unavailable (${required.map((d) => d.key).join(", ")}): ` +
          `${infraError instanceof Error ? infraError.message : String(infraError)}`,
      );
    }
    logger.error("vault boot degraded — avalon.vault_entries not reachable yet, self-heal on rotation hint", {
      tags: ["core"],
      error: infraError,
    });
    // degraded-empty: consumers using require() fail-closed per call, the
    // service itself keeps booting only because it declared nothing required.
    setVaultSecrets(vault);
    wireRotationHint(vault, nats);
    return vault;
  }

  // 3+4. Just-in-time migration, generation, enforcement — extracted unit.
  await migrateAndEnforceDeclarations(vault, execute, ownSchema, serviceName, declarations);

  // 5. Publish + propagate. The just-in-time migration may have MOVED the
  // auth-relevant secrets out of config plaintext, so the auth cache must be
  // reloaded, never just invalidated — an invalidate without the reload leaves
  // getAuthConfig() throwing on every subsequent authed request (the same
  // invalidate+reload pair the rotation hint and the config.changed handler run).
  setVaultSecrets(vault);
  invalidateAuthConfig();
  await loadAuthConfig();
  wireRotationHint(vault, nats);
  logger.done("VaultSecretLoader ready — secrets cached, zero-DB hot path", { tags: ["core"] });
  return vault;
}

/** Just-in-time migration + generation + fail-closed enforcement, extracted
 *  from the boot wiring so the unit is testable without Redis/NATS singletons.
 *  Exported for the persistent spec — not a consumer API. */
export async function migrateAndEnforceDeclarations(
  vault: VaultSecrets,
  execute: VaultSqlExecutor,
  ownSchema: string,
  serviceName: string,
  declarations: readonly VaultSecretDeclaration[],
): Promise<void> {
  // Pass 1 — ensure existence: migrate the config plaintext or generate the
  // platform class. Never deletes anything here: the deletion invariant is
  // "the vault demonstrably holds the key first", and only pass 2 may judge.
  for (const d of declarations) {
    const scope = d.scope ?? "global";
    if (vault.get(d.key, scope) !== null) continue;
    let migrated = false;
    if (d.migrate_from_config !== false) {
      const { rows } = await execute(
        `SELECT value FROM ${ownSchema}.config_entries WHERE key = $1 AND deleted_at IS NULL`,
        [d.key],
      );
      const row = rows[0] as { value?: unknown } | undefined;
      if (row && typeof row.value === "string" && row.value.length > 0) {
        migrated = await vault.migratePlaintext({
          key: d.key,
          plaintext: row.value,
          scope,
          actor: `migration:${serviceName}`,
        });
      }
    }
    if (!migrated && d.generate_bytes && vault.get(d.key, scope) === null) {
      const generated = bytesToHex(randomBytesWeb(d.generate_bytes));
      await vault.migratePlaintext({
        key: d.key,
        plaintext: generated,
        scope,
        actor: `generated:${serviceName}`,
      });
      logger.done(`vault seed: ${d.key} generated and sealed (platform-generated class)`, { tags: ["core"] });
    }
  }
  if (declarations.length > 0) {
    await vault.load();
  }

  // Pass 2 — plaintext-death sweep. For every declared key the vault now
  // provably holds, hard-delete the config rows (soft-deleted included: the
  // plaintext must die everywhere, migration shape (a) PIENA). Runs even
  // when pass 1 migrated nothing — a boot crashing between migrate and
  // delete must not immortalize the plaintext; the next boot completes the
  // erasure because existence in the vault is re-judged after the reload.
  // The sweep is UNCONDITIONAL on migrate_from_config: generate-pure keys
  // (mfa/notification class — fresh material generated, never copied) must
  // see their well-known plaintext die exactly like copy-migrated keys —
  // PIENA is universal, custody existing anywhere condemns plaintext
  // everywhere (V2 design, arch-vault-kms).
  const auditTwin = await auditTwinExists(execute, ownSchema);
  for (const d of declarations) {
    if (vault.get(d.key, d.scope ?? "global") === null) continue;
    const { rows } = await execute(
      `SELECT uuid FROM ${ownSchema}.config_entries WHERE key = $1`,
      [d.key],
    );
    if (rows.length === 0) continue;
    // Audit scrub BEFORE the delete — the entity_uuid join dies with the
    // rows (V2 design: redact-in-place, never delete-row — the audit EVENT
    // survives governance-immutable, the secret MATERIAL dies). The delta
    // shape is nested {field: {old, new}}; the scrub replaces the whole
    // `value` node with the redaction marker, self-describing in audit UX.
    if (auditTwin) {
      const uuids = rows.map((r) => String((r as { uuid?: unknown }).uuid));
      const { rows: scrubbed } = await execute(
        `UPDATE ${ownSchema}.config_entries_audit SET delta = jsonb_set(delta, '{value}', '"<vault-migrated>"'::jsonb) ` +
          `WHERE entity_uuid::text = ANY($1) AND delta ? 'value' AND coalesce(delta->'value'->>'new', '') NOT IN ('', '<vault-migrated>') RETURNING entity_uuid`,
        [uuids],
      );
      if (scrubbed.length > 0) {
        logger.done(`vault migration: ${d.key} audit deltas scrubbed (${scrubbed.length} rows — event survives, material dies)`, { tags: ["core"] });
      }
    }
    await execute(`DELETE FROM ${ownSchema}.config_entries WHERE key = $1`, [d.key]);
    logger.done(`vault migration: ${d.key} plaintext erased from config_entries (${rows.length} rows)`, { tags: ["core"] });
  }

  // Enforcement — fail-closed naming every missing key, one error.
  const missing = declarations.filter(
    (d) => d.required !== false && vault.get(d.key, d.scope ?? "global") === null,
  );
  if (missing.length > 0) {
    throw new Error(
      `VaultSecretLoader: required vault secrets missing after migration — ` +
        missing.map((d) => `${d.key} (scope ${d.scope ?? "global"})`).join(", ") +
        ` — the service cannot boot without them`,
    );
  }
}

function wireRotationHint(vault: VaultSecrets, nats: VaultBootNatsPort): void {
  // Stream ensure first — idempotent, every boot of every service. Without
  // it the publisher's ack never arrives (timeout noise on every rotation)
  // and the durability the platform mandates for state-carrying traffic is
  // absent. The subscription proceeds regardless: core delivery converges
  // live services even if the ensure itself fails.
  void NatsClient.ensureStream(VAULT_EVENTS_STREAM, [VAULT_ROTATED_SUBJECT], {
    maxAgeSecs: VAULT_HINTS_MAX_AGE_SECS,
    discard: "old",
  }).catch((err) => logger.error("vault stream ensure failed — rotation hints lose durability", { tags: ["core"], error: err }));
  void nats
    .subscribe(VAULT_ROTATED_SUBJECT, async () => {
      try {
        await vault.reload();
        invalidateAuthConfig();
        await loadAuthConfig();
      } catch (err) {
        logger.error("vault rotation reload failed", { tags: ["core"], error: err });
      }
    })
    .catch((err) => logger.error("vault.rotated subscription failed", { tags: ["core"], error: err }));
}
