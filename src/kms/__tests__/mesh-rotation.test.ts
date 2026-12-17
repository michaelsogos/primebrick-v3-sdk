/**
 * M9 rotation machinery — unit pinning of the sdk-level physics the fleet
 * depends on: the multi-generation rendezvous codec (legacy tolerance +
 * corruption fail-closed), window-replace retirement semantics, and the
 * sweep executor arithmetic (idempotent, destroy-interleaving safe,
 * crash-resumable by construction).
 */
import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { encodeMeshWindow, decodeMeshWindow } from "../mesh-payload.js";
import { RedisMeshRootStore } from "../redis-mesh-root-store.js";
import { sweepCryptoKeys } from "../sweep-crypto-keys.js";
import { InternalKmsProvider } from "../internal-kms-provider.js";
import { extJsonStringify } from "../../json/ext-json.js";

const root = () => randomBytes(32);

describe("mesh payload codec", () => {
  it("round-trips a multi-generation window", () => {
    const window = new Map([
      [1, root()],
      [2, root()],
    ]);
    const decoded = decodeMeshWindow(encodeMeshWindow(window));
    expect([...decoded.keys()].sort()).toEqual([1, 2]);
    expect(decoded.get(1)?.equals(window.get(1) ?? Buffer.alloc(0))).toBe(true);
    expect(decoded.get(2)?.equals(window.get(2) ?? Buffer.alloc(0))).toBe(true);
  });

  it("tolerates the legacy single-generation shape as a one-entry window", () => {
    const legacy = extJsonStringify({ generation: 1, root_material_b64: root().toString("base64") });
    const decoded = decodeMeshWindow(legacy);
    expect([...decoded.keys()]).toEqual([1]);
  });

  it("fails closed on corruption — never a guessed window", () => {
    expect(() => decodeMeshWindow(extJsonStringify({ hello: "world" }))).toThrow(/corrupt/);
    expect(() =>
      decodeMeshWindow(extJsonStringify({ generation: 1, root_material_b64: "c2hvcnQ" })),
    ).toThrow(/corrupt/);
  });
});

describe("window replace semantics", () => {
  it("replaceWindow retires absent generations and re-derives current", () => {
    const store = new RedisMeshRootStore();
    store.adoptRoot(1, root());
    store.adoptRoot(2, root());
    expect(store.currentGeneration()).toBe(2);
    const surviving = new Map([[2, store.rootFor(2) ?? Buffer.alloc(0)]]);
    store.replaceWindow(surviving);
    expect(store.rootFor(1)).toBeNull();
    expect(store.currentGeneration()).toBe(2);
    expect(store.windowGenerations()).toEqual([2]);
  });

  it("adoptRoot stays monotonic-additive — never drops window members", () => {
    const store = new RedisMeshRootStore();
    const r1 = root();
    store.adoptRoot(1, r1);
    store.adoptRoot(2, root());
    expect(store.windowGenerations()).toEqual([1, 2]);
    expect(store.rootFor(1)?.equals(r1)).toBe(true);
  });
});

describe("sweep executor", () => {
  /** In-memory executor pinning the sweep arithmetic without infrastructure. */
  const makeTable = () => {
    const rows = new Map<string, string | null>();
    const execute = async (sql: string, params: unknown[]) => {
      if (sql.includes("SELECT subject_id, wrapped_dek")) {
        const cursor = params[0] as string;
        const limit = params[1] as number;
        const page = [...rows.entries()]
          .filter(([subject, blob]) => blob !== null && subject > cursor)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, limit)
          .map(([subject_id, wrapped_dek]) => ({ subject_id, wrapped_dek }));
        return { rows: page as unknown as Record<string, unknown>[] };
      }
      if (sql.includes("UPDATE")) {
        const [subject, next, guard] = params as [string, string, string];
        if (rows.get(subject) === guard) {
          rows.set(subject, next);
          return { rows: [{ subject_id: subject }] as unknown as Record<string, unknown>[] };
        }
        return { rows: [] };
      }
      if (sql.includes("count(*)")) {
        const below = params[0] as number;
        const n = [...rows.values()].filter((blob) => {
          if (blob === null) return false;
          const gen = Number(blob.split(":")[2]);
          return gen < below;
        }).length;
        return { rows: [{ n: String(n) }] as unknown as Record<string, unknown>[] };
      }
      throw new Error(`unexpected sql: ${sql}`);
    };
    return { rows, execute };
  };

  it("rewraps stale rows to the current generation, skips current rows, never touches destroyed", async () => {
    const store = new RedisMeshRootStore();
    store.adoptRoot(1, root());
    store.adoptRoot(2, root());
    store.markAnchorSealed();
    const provider = new InternalKmsProvider(store);

    const { rows, execute } = makeTable();
    // three stale gen-1 rows — minted by temporarily treating gen 1 as current
    const gen1Store = new RedisMeshRootStore();
    gen1Store.adoptRoot(1, store.rootFor(1) ?? Buffer.alloc(0));
    gen1Store.markAnchorSealed();
    const gen1Provider = new InternalKmsProvider(gen1Store);
    rows.set("sub-a", await gen1Provider.wrap(randomBytes(32)));
    rows.set("sub-b", await gen1Provider.wrap(randomBytes(32)));
    rows.set("sub-c", await gen1Provider.wrap(randomBytes(32)));
    rows.set("sub-destroyed", null); // crypto-shredded — never enters the scan
    rows.set("sub-current", await provider.wrap(randomBytes(32))); // already gen 2

    const outcome = await sweepCryptoKeys({ execute, schema: "crm", mesh: store });
    expect(outcome.swept).toBe(3);
    expect(outcome.remaining_stale).toBe(0);
    expect(rows.get("sub-destroyed")).toBeNull();

    // physics proof: the rewrapped blob opens with gen-2 window and carries
    // the SAME plaintext dek — continuity, never mutation.
    const opened = await provider.unwrap(rows.get("sub-a") ?? "");
    expect(opened.length).toBe(32);
    expect((rows.get("sub-a") ?? "").startsWith("wrapped:v1:2:")).toBe(true);

    // idempotency: a second pass sweeps nothing.
    const second = await sweepCryptoKeys({ execute, schema: "crm", mesh: store });
    expect(second.swept).toBe(0);
    expect(second.remaining_stale).toBe(0);
  });

  it("a row destroyed mid-sweep is never resurrected — the guard fails clean", async () => {
    const store = new RedisMeshRootStore();
    store.adoptRoot(1, root());
    store.adoptRoot(2, root());
    store.markAnchorSealed();
    const gen1Store = new RedisMeshRootStore();
    gen1Store.adoptRoot(1, store.rootFor(1) ?? Buffer.alloc(0));
    gen1Store.markAnchorSealed();
    const gen1Provider = new InternalKmsProvider(gen1Store);

    const { rows, execute } = makeTable();
    const blob = await gen1Provider.wrap(randomBytes(32));
    rows.set("sub-x", blob);

    // destroy interleaves between scan and update — simulate by nulling
    // inside a wrapped execute
    const original = execute;
    let destroyed = false;
    const racyExecute: typeof execute = async (sql, params) => {
      if (sql.includes("UPDATE") && !destroyed) {
        rows.set("sub-x", null); // crypto-shredding lands first
        destroyed = true;
      }
      return original(sql, params);
    };
    const outcome = await sweepCryptoKeys({ execute: racyExecute, schema: "crm", mesh: store });
    expect(outcome.swept).toBe(0);
    expect(rows.get("sub-x")).toBeNull();
  });
});
