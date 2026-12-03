/**
 * check-exists — the derived unique-probe route contract.
 *
 * Contract (ai-plans/remote-check-autowire.md):
 *  - `GET /api/v1/entities/<entity>/check-exists` registers IFF the served
 *    meta carries at least one `uniques` group AND the service implements
 *    `exists` — same derivation discipline as `duplicate`/auditActors.
 *  - Query is the STANDARD `filters[i][field]/[op]/[value]` serialization.
 *  - The equality field set must EXACTLY match one unique group (members +
 *    predicate columns — both carry the group key in served meta).
 *  - The ONLY allowed extra filter is `<uid> != <uuid>` (update surface
 *    self-exclusion); anything else → 400-class ValidationError.
 *  - Default handler: `service.exists({ filters })` → `{ available }` —
 *    never count, never row fetch.
 */
import { describe, it, expect } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { makeServiceRoutes } from "../service-routes.js";
import type { EntityServiceLike } from "../entity-router.js";
import type { EntityMeta, MetaColumn } from "@primebrick/core";
import { extJsonParse } from "../../json/ext-json.js";
import {
  deriveCheckExistsGroups,
  validateCheckExistsFilters,
} from "../check-exists.js";

function col(key: string, uniques?: string[]): MetaColumn {
  return {
    key,
    label_key: `x.${key}`,
    type: "text",
    order: 1,
    ...(uniques ? { uniques } : {}),
  } as MetaColumn;
}

function meta(columns: MetaColumn[]): EntityMeta {
  return {
    entity: "job_trigger",
    translation_key: "job_trigger",
    uid: "uuid",
    display_field: "name",
    columns,
  } as EntityMeta;
}

describe("deriveCheckExistsGroups", () => {
  it("collects columns sharing a group key into one member set", () => {
    const groups = deriveCheckExistsGroups(
      meta([col("name", ["solo:name"]), col("system_key", ["sys_uq"]), col("note")]),
    );
    expect(groups.get("solo:name")).toEqual(new Set(["name"]));
    expect(groups.get("sys_uq")).toEqual(new Set(["system_key"]));
    expect(groups.size).toBe(2);
  });

  it("composite + predicate columns merge into the same set", () => {
    const groups = deriveCheckExistsGroups(
      meta([
        col("code", ["part_uq"]),
        col("base_url", ["part_uq"]),
        col("is_behind_scaler", ["part_uq"]),
      ]),
    );
    expect(groups.get("part_uq")).toEqual(new Set(["code", "base_url", "is_behind_scaler"]));
  });

  it("no uniques in meta → no groups", () => {
    expect(deriveCheckExistsGroups(meta([col("name")]))?.size ?? 0).toBe(0);
  });
});

describe("validateCheckExistsFilters", () => {
  const m = meta([col("name", ["solo:name"]), col("uuid")]);

  it("accepts an exact solo-group match", () => {
    const out = validateCheckExistsFilters(m, [{ field: "name", op: "=", value: "abc" }]);
    expect(out).toEqual([{ field: "name", op: "=", value: "abc" }]);
  });

  it("accepts the uid `!=` self-exclusion as the ONLY extra filter", () => {
    const out = validateCheckExistsFilters(m, [
      { field: "name", op: "=", value: "abc" },
      { field: "uuid", op: "!=", value: "123e4567-e89b-42d3-a456-426614174000" },
    ]);
    expect(out).toHaveLength(2);
  });

  it("rejects when a group member is missing", () => {
    const composite = meta([col("org", ["pair"]), col("slug", ["pair"])]);
    expect(() => validateCheckExistsFilters(composite, [{ field: "org", op: "=", value: "a" }])).toThrow();
  });

  it("rejects extra non-uid fields even when the group matches", () => {
    expect(() =>
      validateCheckExistsFilters(m, [
        { field: "name", op: "=", value: "abc" },
        { field: "note", op: "=", value: "x" },
      ]),
    ).toThrow();
  });

  it("rejects uid with any operator other than `!=`", () => {
    expect(() =>
      validateCheckExistsFilters(m, [
        { field: "name", op: "=", value: "abc" },
        { field: "uuid", op: "=", value: "123e4567-e89b-42d3-a456-426614174000" },
      ]),
    ).toThrow();
  });

  it("rejects non-equality operators on group members", () => {
    expect(() => validateCheckExistsFilters(m, [{ field: "name", op: "ILIKE", value: "%a%" }])).toThrow();
  });

  it("rejects empty / unknown field sets", () => {
    expect(() => validateCheckExistsFilters(m, [])).toThrow();
    expect(() => validateCheckExistsFilters(m, [{ field: "nope", op: "=", value: "x" }])).toThrow();
  });
});

describe("makeServiceRoutes — check-exists registration", () => {
  function stubRes(chunks?: string[], status?: { code: number }): ServerResponse {
    return {
      writeHead: (code: number) => { if (status) status.code = code; return stubRes(chunks, status); },
      setHeader: () => {},
      end: (b?: string) => { if (b) chunks?.push(b); },
    } as unknown as ServerResponse;
  }

  async function hits(
    h: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>,
    method: string,
    path: string,
  ): Promise<boolean> {
    const status = { code: 0 };
    try {
      const r = await h({ method, headers: {} } as IncomingMessage, stubRes(undefined, status), new URL(`http://x${path}`));
      return r && status.code !== 405;
    } catch (err) {
      if (err instanceof Error && err.message.includes("loadAuthConfig")) return true;
      throw err;
    }
  }

  function stubService(withExists: boolean): EntityServiceLike {
    const fail = () => Promise.reject(new Error("not implemented"));
    const base: Record<string, unknown> = {
      list: fail, get: fail, create: fail, update: fail, delete: fail,
      restore: fail, purge: fail, duplicate: fail, bulkDelete: fail,
      bulkRestore: fail, audit: fail,
    };
    if (withExists) base.checkExists = () => Promise.resolve(false);
    return base as unknown as EntityServiceLike;
  }

  const uniqueMeta = {
    entity: "job_trigger",
    translation_key: "job_trigger",
    columns: [col("name", ["solo:name"])],
  };

  it("registers GET check-exists when meta carries uniques and service implements exists", async () => {
    const h = makeServiceRoutes({
      schemas: ["test"],
      info: { title: "T", version: "0.0.0" },
      entities: [{
        entityName: "job_trigger",
        service: stubService(true),
        meta: uniqueMeta,
        permissions: { list: ["p"] },
        duplicate: false,
      }],
    });
    expect(await hits(h, "GET", "/api/v1/entities/job_trigger/check-exists")).toBe(true);
  });

  it("does NOT register when the service lacks exists", async () => {
    const h = makeServiceRoutes({
      schemas: ["test"],
      info: { title: "T", version: "0.0.0" },
      entities: [{
        entityName: "job_trigger",
        service: stubService(false),
        meta: uniqueMeta,
        permissions: { list: ["p"] },
        duplicate: false,
      }],
    });
    expect(await hits(h, "GET", "/api/v1/entities/job_trigger/check-exists")).toBe(false);
  });

  it("does NOT register when meta has no uniques", async () => {
    const h = makeServiceRoutes({
      schemas: ["test"],
      info: { title: "T", version: "0.0.0" },
      entities: [{
        entityName: "job_trigger",
        service: stubService(true),
        meta: { entity: "job_trigger", translation_key: "job_trigger", columns: [col("name")] },
        permissions: { list: ["p"] },
        duplicate: false,
      }],
    });
    expect(await hits(h, "GET", "/api/v1/entities/job_trigger/check-exists")).toBe(false);
  });
});
