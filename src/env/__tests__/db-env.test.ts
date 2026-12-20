import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDbEnv, assertValidSchemaList } from "../db-env.js";

const GOOD_URL = "postgres://primebrick:pw@127.0.0.1:5432/primebrick";

describe("assertDbEnv — closed-set DB env contract (URL only)", () => {
  const originalEnv = { ...process.env };
  let cwd: string;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_SCHEMA;
    cwd = mkdtempSync(join(tmpdir(), "dbenv-"));
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(cwd, { recursive: true, force: true });
  });

  it("returns { url } for the happy path", async () => {
    process.env.DATABASE_URL = GOOD_URL;
    expect(await assertDbEnv(cwd)).toEqual({ url: GOOD_URL });
  });

  it("accepts a PG keyword connection string", async () => {
    process.env.DATABASE_URL = "host=127.0.0.1 dbname=primebrick user=primebrick";
    expect((await assertDbEnv(cwd)).url).toContain("dbname=primebrick");
  });

  it("crashes when DATABASE_URL is missing or empty", async () => {
    await expect(assertDbEnv(cwd)).rejects.toThrow(/DATABASE_URL is required/);
    process.env.DATABASE_URL = "   ";
    await expect(assertDbEnv(cwd)).rejects.toThrow(/DATABASE_URL is required/);
  });

  it("crashes when DATABASE_URL is not parseable", async () => {
    process.env.DATABASE_URL = "not-a-conn-string";
    await expect(assertDbEnv(cwd)).rejects.toThrow(/DATABASE_URL is neither/);
  });

  it("crashes when DATABASE_SCHEMA is set in process.env — schema identity is code, env injection is a violation", async () => {
    process.env.DATABASE_URL = GOOD_URL;
    process.env.DATABASE_SCHEMA = "ai"; // docker env injection attempt
    await expect(assertDbEnv(cwd)).rejects.toThrow(/env 'DATABASE_SCHEMA'.*reserved/);
  });

  it("crashes when DATABASE_SCHEMA appears in the .env file", async () => {
    process.env.DATABASE_URL = GOOD_URL;
    writeFileSync(join(cwd, ".env"), "DATABASE_URL=x\nDATABASE_SCHEMA=ai\n");
    await expect(assertDbEnv(cwd)).rejects.toThrow(/\.env contains 'DATABASE_SCHEMA'/);
  });

  it("crashes on extra keys in the .env file", async () => {
    process.env.DATABASE_URL = GOOD_URL;
    writeFileSync(join(cwd, ".env"), "DATABASE_URL=x\nREDIS_URL=redis://x\n");
    await expect(assertDbEnv(cwd)).rejects.toThrow(/\.env contains 'REDIS_URL'/);
  });

  it("crashes on stray DATABASE_*/DB_* process env keys", async () => {
    process.env.DATABASE_URL = GOOD_URL;
    process.env.DB_SCHEMA = "ai";
    await expect(assertDbEnv(cwd)).rejects.toThrow(/env 'DB_SCHEMA'.*reserved/);
  });
});

describe("assertValidSchemaList — code-declared schema identity", () => {
  it("accepts a single schema", async () => {
    expect(assertValidSchemaList(["ai"])).toEqual(["ai"]);
  });

  it("dedupes and preserves declaration order (first = primary)", async () => {
    expect(assertValidSchemaList(["system", "public", "system", "custom"])).toEqual([
      "system",
      "public",
      "custom",
    ]);
  });

  it("crashes on an empty list", async () => {
    expect(() => assertValidSchemaList([])).toThrow(/non-empty/);
  });

  it("crashes on invalid schema names", async () => {
    expect(() => assertValidSchemaList(["1bad", "ok_name", "SCREAMING"])).toThrow(
      /invalid name\(s\) \[1bad, SCREAMING\]/,
    );
  });
});
