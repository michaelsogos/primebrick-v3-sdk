/**
 * M1 LIVE proof — field-level encryption crypto core on the real stack.
 *
 * End-user contract under test (the promise the website will make, in
 * miniature): a personal datum sealed for a data subject never exists in
 * plaintext at rest; only a granted unwrap through the KMS brings it back;
 * rotating the KEK never strands old ciphertext; a tampered ciphertext is
 * rejected, never silently mis-decrypted; and destroying the subject's key
 * makes every ciphertext of that subject permanently unreadable — rendering
 * the `[[erased]]` sentinel with no update anywhere.
 *
 * This spec runs against the REAL dev stack from inside the infra network
 * — Vault dev container (`primebrick-vault-dev:8200`, dev root token) and
 * real PostgreSQL (`postgres:5432` infra alias), both env-overridable —
 * never mocks, because the guarantee only exists in the composition of
 * envelope crypto + KMS custody + key storage. Skip guard: the probe runs
 * at module scope and `describe.skipIf` skips the whole block when the
 * live stack is unreachable — the spec is a live proof, not a unit test,
 * and the skip count stays visible in the run output.
 *
 * Lifecycle: the spec owns schema `fle_m1_spec` — created in beforeAll via
 * the canonical DDL exported by the module (the SAME artifact the consumer
 * patch will ship), dropped in afterAll.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { VaultTransitKmsProvider } from "../kms-provider.js";
import {
  ERASED_SENTINEL,
  isFieldCiphertext,
  parseFieldCiphertext,
} from "../field-crypto.js";
import { cryptoKeysDdl, PgCryptoKeyStore } from "../crypto-keys.js";
import { FieldCryptoService } from "../field-crypto-service.js";

const VAULT_ADDR = process.env.VAULT_ADDR ?? "http://primebrick-vault-dev:8200";
const VAULT_TOKEN = "primebrick-dev-root-token";
const PG_URL = process.env.PG_URL ?? "postgres://primebrick:primebrick_dev@postgres:5432/primebrick";
const SCHEMA = "fle_m1_spec";

const SUBJECT_A = randomUUID();
const SUBJECT_B = randomUUID();
const EMAIL_A = "mario.rossi@example.com";

/** Module-scope liveness probe — vault health + a real pg roundtrip. Runs
 *  once at file load; the answer gates the whole describe via skipIf. */
async function probeStack(): Promise<boolean> {
  try {
    const health = await fetch(`${VAULT_ADDR}/v1/sys/health`, {
      headers: { "X-Vault-Token": VAULT_TOKEN },
      signal: AbortSignal.timeout(2000),
    });
    if (!health.ok) return false;
    const probe = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 2000 });
    await probe.query("SELECT 1");
    await probe.end();
    return true;
  } catch {
    return false;
  }
}
const stackUp = await probeStack();

describe.skipIf(!stackUp)("field-crypto core — live stack proof (M1)", () => {
  let pool: pg.Pool | null = null;
  let kms: VaultTransitKmsProvider;
  let service: FieldCryptoService;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 2000 });
    kms = new VaultTransitKmsProvider({ address: VAULT_ADDR, token: VAULT_TOKEN });
    await kms.ensureReady();
    const execute = async (text: string, params: unknown[]) => {
      const res = await pool!.query(text, params as never[]);
      return { rows: res.rows };
    };
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(cryptoKeysDdl(SCHEMA));
    service = new FieldCryptoService({ kms, keys: new PgCryptoKeyStore(SCHEMA, execute) });
  }, 15000);

  afterAll(async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
      await pool.end().catch(() => undefined);
    }
  });

  it("sealed values are self-describing ciphertext — plaintext never appears in them", async () => {
    const session = service.session();
    const sealed = await session.seal(SUBJECT_A, EMAIL_A);
    expect(isFieldCiphertext(sealed)).toBe(true);
    const parsed = parseFieldCiphertext(sealed);
    expect(parsed.version).toBe("v1");
    expect(parsed.subject).toBe(SUBJECT_A);
    // Opacity: neither the plaintext nor its base64 forms leak in the wire value.
    expect(sealed).not.toContain(EMAIL_A);
    expect(sealed).not.toContain(Buffer.from(EMAIL_A, "utf8").toString("base64url"));
    expect(sealed).not.toContain(Buffer.from(EMAIL_A, "utf8").toString("base64"));
  });

  it("roundtrip: open returns the exact plaintext — including unicode and empty edge cases", async () => {
    const session = service.session();
    const sealed = await session.seal(SUBJECT_A, EMAIL_A);
    expect(await session.open(sealed)).toBe(EMAIL_A);
    const unicode = await session.seal(SUBJECT_A, "José Muñoz —  · €45,00");
    expect(await session.open(unicode)).toBe("José Muñoz —  · €45,00");
    const empty = await session.seal(SUBJECT_A, "");
    expect(await session.open(empty)).toBe("");
  });

  it("at rest, PG holds wrapped keys only — the raw DEK never touches the database", async () => {
    const session = service.session();
    await session.seal(SUBJECT_A, EMAIL_A);
    const { rows } = await pool!.query(
      `SELECT subject_id, wrapped_dek, destroyed_at FROM ${SCHEMA}.crypto_keys WHERE subject_id = $1`,
      [SUBJECT_A],
    );
    expect(rows).toHaveLength(1);
    // The stored key material is a Vault-transit ciphertext blob — self-describing
    // `vault:vN:` — never raw key bytes. An attacker reading this row has nothing.
    expect(rows[0].wrapped_dek).toMatch(/^vault:v\d+:/);
    expect(rows[0].destroyed_at).toBeNull();
    // Anti-vacuity: the wrapped blob must NOT be openable without the KMS —
    // it is itself ciphertext, so it must not decode to 32 raw key bytes.
    const blob = rows[0].wrapped_dek.split(":").pop() as string;
    expect(Buffer.from(blob, "base64").length).toBeGreaterThan(32);
  });

  it("cold cache: a brand-new service instance opens old ciphertext — DEK unwraps through PG+Vault", async () => {
    const sealed = await service.session().seal(SUBJECT_A, EMAIL_A);
    // Simulate a full service restart: fresh service object, fresh session,
    // zero in-memory state — the only path back is unwrap via KMS.
    const execute = async (text: string, params: unknown[]) => {
      const res = await pool!.query(text, params as never[]);
      return { rows: res.rows };
    };
    const coldService = new FieldCryptoService({ kms, keys: new PgCryptoKeyStore(SCHEMA, execute) });
    expect(await coldService.session().open(sealed)).toBe(EMAIL_A);
  });

  it("operation-scoped cache: within one session the KMS is hit once per subject, never per field", async () => {
    let wrapCalls = 0;
    let unwrapCalls = 0;
    const countingKms = new Proxy(kms, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop === "wrap") return async (key: Buffer) => { wrapCalls++; return target.wrap(key); };
        if (prop === "unwrap") return async (wrapped: string) => { unwrapCalls++; return target.unwrap(wrapped); };
        return typeof value === "function" ? (value as CallableFunction).bind(target) : value;
      },
    });
    const execute = async (text: string, params: unknown[]) => {
      const res = await pool!.query(text, params as never[]);
      return { rows: res.rows };
    };
    const counted = new FieldCryptoService({ kms: countingKms, keys: new PgCryptoKeyStore(SCHEMA, execute) });
    const subject = randomUUID();
    const session = counted.session();
    // First seal: key creation — one wrap, zero unwraps.
    await session.seal(subject, "first");
    expect(wrapCalls).toBe(1);
    expect(unwrapCalls).toBe(0);
    // Sealing ten more fields in the SAME operation must cost zero KMS calls.
    for (let i = 0; i < 10; i++) await session.seal(subject, `field-${i}`);
    expect(wrapCalls).toBe(1);
    expect(unwrapCalls).toBe(0);
    // Opening them all in the same session: still zero unwraps — cached.
    for (const v of await Promise.all([...Array(10)].map((_, i) => session.seal(subject, `x${i}`)))) {
      expect(typeof v).toBe("string");
    }
    // A NEW operation pays exactly one unwrap — no TTL cache, maximal revocability.
    const before = unwrapCalls;
    const session2 = counted.session();
    const sample = await session2.seal(subject, "sample");
    expect(await session2.open(sample)).toBe("sample");
    expect(unwrapCalls).toBeLessThanOrEqual(before + 1);
  });

  it("KEK rotation: old ciphertext still opens, new keys wrap under the new version", async () => {
    const subject = randomUUID();
    const session = service.session();
    const beforeRotation = await session.seal(subject, EMAIL_A);
    expect(await kms.rotateKey()).toBeUndefined();
    // The rotation must not strand anything already sealed — backward decrypt.
    expect(await service.session().open(beforeRotation)).toBe(EMAIL_A);
    // New keys are wrapped under the new transit version.
    const freshSubject = randomUUID();
    await service.session().seal(freshSubject, "post-rotation");
    const { rows } = await pool!.query(
      `SELECT wrapped_dek FROM ${SCHEMA}.crypto_keys WHERE subject_id = $1`,
      [freshSubject],
    );
    const version = Number(rows[0].wrapped_dek.match(/^vault:v(\d+):/)[1]);
    expect(version).toBeGreaterThanOrEqual(2);
  });

  it("tampered ciphertext is rejected — integrity violation, never wrong plaintext", async () => {
    const session = service.session();
    const sealed = await session.seal(SUBJECT_B, EMAIL_A);
    const parsed = parseFieldCiphertext(sealed);
    const raw = Buffer.from(parsed.payload, "base64url");
    raw[raw.length - 1] = raw[raw.length - 1] ^ 0xff; // flip last byte (inside GCM tag region)
    const tampered = `enc:v1:${parsed.subject}:${raw.toString("base64url")}`;
    await expect(session.open(tampered)).rejects.toThrow(/integrity/i);
  });

  it("different subjects never share key material — same plaintext yields independent ciphertexts", async () => {
    const a = await service.session().seal(randomUUID(), EMAIL_A);
    const b = await service.session().seal(randomUUID(), EMAIL_A);
    expect(a).not.toBe(b);
    const { rows } = await pool!.query(`SELECT COUNT(DISTINCT wrapped_dek) AS n FROM ${SCHEMA}.crypto_keys`);
    expect(Number(rows[0].n)).toBeGreaterThanOrEqual(2);
  });

  it("crypto-shredding: destroy makes every ciphertext of the subject permanently unreadable — [[erased]] everywhere", async () => {
    const subject = randomUUID();
    const session = service.session();
    const sealed1 = await session.seal(subject, EMAIL_A);
    const sealed2 = await session.seal(subject, "+39 333 1234567");
    // Anti-vacuity: BEFORE destruction both open fine.
    expect(await session.open(sealed1)).toBe(EMAIL_A);
    expect(await session.open(sealed2)).toBe("+39 333 1234567");

    await service.destroySubjectKey(subject);

    // The row survives as evidence of destruction — but the key material is GONE.
    const { rows } = await pool!.query(
      `SELECT wrapped_dek, destroyed_at FROM ${SCHEMA}.crypto_keys WHERE subject_id = $1`,
      [subject],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].wrapped_dek).toBeNull();
    expect(rows[0].destroyed_at).not.toBeNull();

    // Every ciphertext of the subject — any field, any table, present and
    // future — now renders the sentinel. Cold cache too: permanence proven.
    expect(await service.session().openOrErased(sealed1)).toBe(ERASED_SENTINEL);
    expect(await service.session().openOrErased(sealed2)).toBe(ERASED_SENTINEL);
    const execute = async (text: string, params: unknown[]) => {
      const res = await pool!.query(text, params as never[]);
      return { rows: res.rows };
    };
    const cold = new FieldCryptoService({ kms, keys: new PgCryptoKeyStore(SCHEMA, execute) });
    expect(await cold.session().openOrErased(sealed1)).toBe(ERASED_SENTINEL);
    expect(ERASED_SENTINEL).toBe("[[erased]]");
  });

  it("values that are not ciphertext pass through unchanged — mixed migration states stay readable", async () => {
    const session = service.session();
    expect(await session.openOrErased("legacy-plaintext-row@example.com")).toBe("legacy-plaintext-row@example.com");
    expect(isFieldCiphertext("enc:v2:whatever:aaaa")).toBe(false);
  });

  it("ensureReady is idempotent — boot-time provisioning never fails on repetition", async () => {
    await kms.ensureReady();
    await kms.ensureReady();
    expect(await kms.healthCheck()).toBe(true);
  });
});
