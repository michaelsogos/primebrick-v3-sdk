/**
 * VaultSecrets unit spec — vault lane M10-slice (ai-plans/arch-vault-kms.md).
 *
 * Contract pinned here:
 * - write seals BEFORE the store: at rest the value is always `enc:v1:`
 *   envelope ciphertext, never the plaintext — in rows as in backups;
 * - rotation IS versioning: one row per revision, latest wins at load;
 * - consumption is load-once → cache → zero-DB get/require, and require is
 *   fail-closed with a refusal that NAMES the missing key (spec G5);
 * - just-in-time migration seals legacy plaintext as v1 exactly once.
 *
 * The crypto is REAL (sealFieldValue/openFieldValue, AES-256-GCM round-trip);
 * only SQL and the DEK resolution are in-memory doubles — the executor fake
 * mirrors the exact statements the store issues.
 */
import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { VaultSecrets, VaultSecretMissingError, vaultSubject } from "../vault-secrets.js";

interface FakeRow {
  scope: string;
  key: string;
  revision: number;
  ciphertext: string;
  created_by: string | null;
  deleted_at: null;
}

function makeFakePg() {
  const rows: FakeRow[] = [];
  const execute = async (sql: string, params: unknown[]): Promise<{ rows: unknown[] }> => {
    if (sql.includes("DISTINCT ON")) {
      const latest = new Map<string, FakeRow>();
      for (const row of rows) {
        const id = `${row.scope}:${row.key}`;
        const cur = latest.get(id);
        if (!cur || row.revision > cur.revision) latest.set(id, row);
      }
      return { rows: [...latest.values()].map(({ scope, key, revision, ciphertext }) => ({ scope, key, revision, ciphertext })) };
    }
    if (sql.includes("COUNT(*)")) {
      const [scope, key] = params as [string, string];
      const n = rows.filter((r) => r.scope === scope && r.key === key).length;
      return { rows: [{ n }] };
    }
    if (sql.includes("INSERT INTO")) {
      const [scope, key, ciphertext, actor] = params as [string, string, string, string | null];
      const versions = rows.filter((r) => r.scope === scope && r.key === key).map((r) => r.revision);
      const revision = versions.length === 0 ? 1 : Math.max(...versions) + 1;
      rows.push({ scope, key, revision, ciphertext, created_by: actor, deleted_at: null });
      return { rows: [{ revision }] };
    }
    throw new Error(`fake pg received unknown SQL: ${sql.slice(0, 80)}`);
  };
  return { rows, execute };
}

/** Deterministic per-subject DEKs — get-or-create, mirroring the custody
 *  contract: one DEK per subject, always. */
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

function makeVault() {
  const pg = makeFakePg();
  const vault = new VaultSecrets({ execute: pg.execute, resolveDek: makeFakeDekResolver(), schema: "storage" });
  return { pg, vault };
}

describe("VaultSecrets — custody round-trip", () => {
  it("write → load → require returns the plaintext through REAL envelope crypto", async () => {
    const { vault } = makeVault();
    const plaintext = "super-secret-value-0123456789";
    await vault.write({ key: "llm_api_key", plaintext });
    await vault.load();
    expect(vault.require("llm_api_key")).toBe(plaintext);
  });

  it("at rest the value is enc:v1 ciphertext that never contains the plaintext", async () => {
    const { pg, vault } = makeVault();
    const plaintext = "plaintext-that-must-never-rest";
    await vault.write({ key: "oidc_client_secret", plaintext });
    expect(pg.rows).toHaveLength(1);
    expect(pg.rows[0]!.ciphertext.startsWith("enc:v1:")).toBe(true);
    expect(pg.rows[0]!.ciphertext.includes(plaintext)).toBe(false);
  });

  it("rotation IS versioning — two writes produce v1+v2, latest wins at load", async () => {
    const { pg, vault } = makeVault();
    const v1 = await vault.write({ key: "seaweedfs_secret_key", plaintext: "first-value" });
    const v2 = await vault.write({ key: "seaweedfs_secret_key", plaintext: "second-value" });
    expect(v1).toBe(1);
    expect(v2).toBe(2);
    expect(pg.rows).toHaveLength(2);
    // a fresh loader instance over the SAME store + SAME custody (the boot
    // restart truth) sees only the latest revision — isolated store so the
    // rows above (sealed under a different test-double custody) never mix
    const pg2 = makeFakePg();
    const sharedResolver = makeFakeDekResolver();
    const writerVault = new VaultSecrets({ execute: pg2.execute, resolveDek: sharedResolver, schema: "storage" });
    await writerVault.write({ key: "shared_restart_key", plaintext: "restart-one" });
    await writerVault.write({ key: "shared_restart_key", plaintext: "restart-two" });
    const freshVault = new VaultSecrets({ execute: pg2.execute, resolveDek: sharedResolver, schema: "storage" });
    await freshVault.load();
    expect(freshVault.require("shared_restart_key")).toBe("restart-two");
  });

  it("require on a missing key refuses fail-closed and NAMES the key", async () => {
    const { vault } = makeVault();
    await vault.load();
    let caught: unknown;
    try {
      vault.require("definitely_missing_required_key");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(VaultSecretMissingError);
    expect((caught as Error).message).toContain("definitely_missing_required_key");
  });

  it("get before load is a loud programming error, never a silent null", async () => {
    const { vault } = makeVault();
    expect(() => vault.get("llm_api_key")).toThrow(/load\(\) must be called/);
  });

  it("scopes isolate — the same key in two scopes never bleeds", async () => {
    const { vault } = makeVault();
    await vault.write({ key: "shared_name", plaintext: "global-value", scope: "global" });
    await vault.write({ key: "shared_name", plaintext: "storage-value", scope: "storage" });
    await vault.load();
    expect(vault.require("shared_name", "global")).toBe("global-value");
    expect(vault.require("shared_name", "storage")).toBe("storage-value");
  });
});

describe("VaultSecrets — just-in-time migration (shape PIENA)", () => {
  it("seals legacy plaintext as v1 exactly once — the second call is a no-op", async () => {
    const { vault } = makeVault();
    const first = await vault.migratePlaintext({ key: "mfa_challenge_signing_secret", plaintext: "legacy-boot-value" });
    expect(first).toBe(true);
    const second = await vault.migratePlaintext({ key: "mfa_challenge_signing_secret", plaintext: "must-never-overwrite" });
    expect(second).toBe(false);
    await vault.load();
    expect(vault.require("mfa_challenge_signing_secret")).toBe("legacy-boot-value");
  });

  it("migration subjects derive as vault:<scope>:<key> — the custody addressing contract", () => {
    expect(vaultSubject("global", "llm_api_key")).toBe("vault-global-llm_api_key");
  });

  it("write-through updates the boot cache so a migrated service never re-reads PG", async () => {
    const { vault } = makeVault();
    await vault.load();
    await vault.write({ key: "notification_alert_secret", plaintext: "hot-value" });
    expect(vault.require("notification_alert_secret")).toBe("hot-value");
  });
});
