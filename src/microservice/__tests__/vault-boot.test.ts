/**
 * vault-boot migration unit spec — vault lane M10-slice (arch-vault-kms.md).
 *
 * Contract pinned here (migration shape (a) PIENA, ratified):
 * - declared secrets living as plaintext in the service's own config_entries
 *   are seal-stored into the vault and then the plaintext DIES — hard delete,
 *   soft-deleted rows included;
 * - the deletion invariant is "vault demonstrably holds the key first": a
 *   boot crashing between migrate and delete is completed by the NEXT boot
 *   (pass-2 sweep re-judges existence after reload) — plaintext redundancy
 *   never survives, the only copy is never destroyed;
 * - platform-generated keys (generate_bytes) are created when absent
 *   everywhere — the mfa precedent transplanted;
 * - enforcement is fail-closed naming every missing required key at once.
 *
 * Real envelope crypto (AES-256-GCM round-trip); SQL and DEKs are in-memory
 * doubles mirroring the exact statements — same harness pattern as the
 * VaultSecrets spec, extended with the config_entries table.
 */
import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { VaultSecrets } from "../../vault/vault-secrets.js";
import { migrateAndEnforceDeclarations } from "../vault-boot.js";

interface VaultRow {
  scope: string;
  key: string;
  revision: number;
  ciphertext: string;
}
interface ConfigRow {
  uuid: string;
  key: string;
  value: string;
  deleted_at: string | null;
}
interface AuditRow {
  entity_uuid: string;
  delta: Record<string, unknown>;
}

function makeFakePg() {
  const vaultRows: VaultRow[] = [];
  const configRows: ConfigRow[] = [];
  const auditRows: AuditRow[] = [];
  const execute = async (sql: string, params: unknown[]): Promise<{ rows: unknown[] }> => {
    // vault_entries statements (VaultSecrets store)
    if (sql.includes("DISTINCT ON")) {
      const latest = new Map<string, VaultRow>();
      for (const row of vaultRows) {
        const id = `${row.scope}:${row.key}`;
        const cur = latest.get(id);
        if (!cur || row.revision > cur.revision) latest.set(id, row);
      }
      return { rows: [...latest.values()].map(({ scope, key, revision, ciphertext }) => ({ scope, key, revision, ciphertext })) };
    }
    if (sql.includes("INSERT INTO")) {
      const [scope, key, ciphertext] = params as [string, string, string];
      const versions = vaultRows.filter((r) => r.scope === scope && r.key === key).map((r) => r.revision);
      const revision = versions.length === 0 ? 1 : Math.max(...versions) + 1;
      vaultRows.push({ scope, key, revision, ciphertext });
      return { rows: [{ revision }] };
    }
    // audit-twin existence probe — the fake carries an audit table only for
    // the `system` schema (mirroring reality: us-v3 schemas have none)
    if (sql.includes("to_regclass")) {
      const [qualified] = params as [string];
      return { rows: [{ reg: qualified.startsWith("system.") ? qualified : null }] };
    }
    // audit scrub — jsonb_set replaces the whole value node with the marker
    if (sql.includes("UPDATE") && sql.includes("config_entries_audit")) {
      const [uuids] = params as [string[]];
      const hit: unknown[] = [];
      for (const row of auditRows) {
        if (!uuids.includes(row.entity_uuid)) continue;
        const valueNode = row.delta.value as { new?: unknown } | undefined;
        const current = typeof valueNode?.new === "string" ? valueNode.new : "";
        if (!(current.length > 0 && current !== "<vault-migrated>")) continue;
        row.delta.value = "<vault-migrated>";
        hit.push({ entity_uuid: row.entity_uuid });
      }
      return { rows: hit };
    }
    // config_entries statements (migration unit)
    if (sql.includes("SELECT uuid FROM") && sql.includes("config_entries")) {
      const [key] = params as [string];
      return { rows: configRows.filter((r) => r.key === key).map((r) => ({ uuid: r.uuid })) };
    }
    if (sql.includes("SELECT value FROM") && sql.includes("config_entries") && sql.includes("deleted_at IS NULL")) {
      const [key] = params as [string];
      const row = configRows.find((r) => r.key === key && r.deleted_at === null);
      return { rows: row ? [{ value: row.value }] : [] };
    }
    if (sql.includes("DELETE FROM") && sql.includes("config_entries")) {
      const [key] = params as [string];
      for (let i = configRows.length - 1; i >= 0; i--) {
        if (configRows[i].key === key) configRows.splice(i, 1);
      }
      return { rows: [] };
    }
    if (sql.includes("COUNT(*)") && sql.includes("vault_entries")) {
      const [scope, key] = params as [string, string];
      const n = vaultRows.filter((r) => r.scope === scope && r.key === key).length;
      return { rows: [{ n }] };
    }
    throw new Error(`fake pg received unknown SQL: ${sql.slice(0, 100)}`);
  };
  return { vaultRows, configRows, auditRows, execute };
}

function makeFakeDekResolver() {
  const deks = new Map<string, Buffer>();
  return async ({ subject }: { subject: string }): Promise<Buffer> => {
    let dek = deks.get(subject);
    if (!dek) {
      dek = createHash("sha256").update(`fake-dek:${subject}:${randomBytes(8).toString("hex")}`).digest();
      deks.set(subject, dek);
    }
    return dek;
  };
}

async function makeLoadedVault(pg: ReturnType<typeof makeFakePg>) {
  const vault = new VaultSecrets({ execute: pg.execute, resolveDek: makeFakeDekResolver(), schema: "storage" });
  await vault.load();
  return vault;
}

describe("migrateAndEnforceDeclarations — migration shape PIENA", () => {
  it("migrates config plaintext into the vault as sealed ciphertext, then erases it", async () => {
    const pg = makeFakePg();
    pg.configRows.push({ uuid: "u-live", key: "llm_api_key", value: "sk-live-secret", deleted_at: null });
    const vault = await makeLoadedVault(pg);

    await migrateAndEnforceDeclarations(vault, pg.execute, "ai", "ai-service", [{ key: "llm_api_key" }]);

    expect(vault.get("llm_api_key")).toBe("sk-live-secret");
    expect(pg.configRows).toHaveLength(0);
    expect(pg.vaultRows).toHaveLength(1);
    expect(pg.vaultRows[0].ciphertext.startsWith("enc:v1:")).toBe(true);
    expect(pg.vaultRows[0].ciphertext.includes("sk-live-secret")).toBe(false);
  });

  it("erases soft-deleted config rows too — plaintext must die everywhere", async () => {
    const pg = makeFakePg();
    pg.configRows.push({ uuid: "u-live", key: "llm_api_key", value: "sk-live-secret", deleted_at: null });
    pg.configRows.push({ uuid: "u-old", key: "llm_api_key", value: "sk-old-secret", deleted_at: "2025-01-01" });
    const vault = await makeLoadedVault(pg);

    await migrateAndEnforceDeclarations(vault, pg.execute, "ai", "ai-service", [{ key: "llm_api_key" }]);

    expect(pg.configRows).toHaveLength(0);
  });

  it("crash-recovery: key already in vault + plaintext still in config → sweep completes the erasure", async () => {
    const pg = makeFakePg();
    // simulate a previous boot that sealed but crashed before the delete
    const vault = await makeLoadedVault(pg);
    await vault.migratePlaintext({ key: "llm_api_key", plaintext: "sk-live-secret", scope: "global" });
    await vault.load();
    pg.configRows.push({ uuid: "u-live", key: "llm_api_key", value: "sk-live-secret", deleted_at: null });

    await migrateAndEnforceDeclarations(vault, pg.execute, "ai", "ai-service", [{ key: "llm_api_key" }]);

    expect(pg.configRows).toHaveLength(0);
    // no duplicate migration: still exactly one vault revision
    expect(pg.vaultRows).toHaveLength(1);
  });

  it("generates the platform-generated class when absent everywhere", async () => {
    const pg = makeFakePg();
    const vault = await makeLoadedVault(pg);

    await migrateAndEnforceDeclarations(vault, pg.execute, "system", "be", [
      { key: "mfa_challenge_signing_secret", generate_bytes: 32 },
    ]);

    const value = vault.get("mfa_challenge_signing_secret");
    expect(value).not.toBeNull();
    expect(value).toMatch(/^[0-9a-f]{64}$/);
  });

  it("enforcement throws naming every missing required key at once", async () => {
    const pg = makeFakePg();
    const vault = await makeLoadedVault(pg);

    await expect(
      migrateAndEnforceDeclarations(vault, pg.execute, "storage", "storage", [
        { key: "seaweedfs_access_key" },
        { key: "seaweedfs_secret_key" },
      ]),
    ).rejects.toThrow(/seaweedfs_access_key[\s\S]*seaweedfs_secret_key/);
  });

  it("non-required missing keys do not fail the boot", async () => {
    const pg = makeFakePg();
    const vault = await makeLoadedVault(pg);

    await expect(
      migrateAndEnforceDeclarations(vault, pg.execute, "ai", "ai-service", [
        { key: "llm_api_key", required: false },
      ]),
    ).resolves.toBeUndefined();
  });

  it("migrate_from_config: false never copies — and plaintext survives ONLY while the vault does not hold the key (never destroy the only copy)", async () => {
    const pg = makeFakePg();
    pg.configRows.push({ uuid: "u-idp", key: "idp_client_secret", value: "casdoor-secret", deleted_at: null });
    const vault = await makeLoadedVault(pg);

    await expect(
      migrateAndEnforceDeclarations(vault, pg.execute, "system", "be", [
        { key: "idp_client_secret", migrate_from_config: false, required: false },
      ]),
    ).resolves.toBeUndefined();

    expect(pg.configRows).toHaveLength(1);
    expect(pg.vaultRows).toHaveLength(0);
  });

  it("generate-pure: fresh material generated, the well-known plaintext NEVER copied and ALWAYS swept (V2 mfa/notification class)", async () => {
    const pg = makeFakePg();
    // the well-known seed value committed in git — it deserves death, not migration
    pg.configRows.push({ uuid: "u-mfa", key: "mfa_challenge_signing_secret", value: "35493677e866832825daea85b0b73f31aaaa", deleted_at: null });
    const vault = await makeLoadedVault(pg);

    await migrateAndEnforceDeclarations(vault, pg.execute, "system", "be", [
      { key: "mfa_challenge_signing_secret", migrate_from_config: false, generate_bytes: 32 },
    ]);

    const value = vault.get("mfa_challenge_signing_secret");
    expect(value).not.toBeNull();
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(value).not.toBe("35493677e866832825daea85b0b73f31aaaa");
    // PIENA unconditional: custody exists → the plaintext dies even though nothing was copied
    expect(pg.configRows).toHaveLength(0);
  });

  it("audit scrub: plaintext deltas redacted BEFORE the delete — the event survives, the material dies", async () => {
    const pg = makeFakePg();
    pg.configRows.push({ uuid: "u-oidc", key: "oidc_client_secret", value: "oauth-live-secret", deleted_at: null });
    pg.auditRows.push({
      entity_uuid: "u-oidc",
      delta: { key: { new: "oidc_client_secret" }, value: { new: "oauth-live-secret" } },
    });
    const vault = await makeLoadedVault(pg);

    await migrateAndEnforceDeclarations(vault, pg.execute, "system", "be", [{ key: "oidc_client_secret" }]);

    expect(pg.configRows).toHaveLength(0);
    // the audit EVENT survives — the value node is redacted, the rest of the delta intact
    expect(pg.auditRows).toHaveLength(1);
    expect(pg.auditRows[0].delta.value).toBe("<vault-migrated>");
    expect((pg.auditRows[0].delta.key as { new: string }).new).toBe("oidc_client_secret");
    expect(vault.get("oidc_client_secret")).toBe("oauth-live-secret");
  });

  it("no audit twin (us-v3 schemas): migration proceeds without scrubbing — probe is never fatal", async () => {
    const pg = makeFakePg();
    pg.configRows.push({ uuid: "u-ai", key: "llm_api_key", value: "sk-live-secret", deleted_at: null });
    const vault = await makeLoadedVault(pg);

    await migrateAndEnforceDeclarations(vault, pg.execute, "ai", "ai-service", [{ key: "llm_api_key" }]);

    expect(pg.configRows).toHaveLength(0);
    expect(pg.vaultRows).toHaveLength(1);
  });
});
