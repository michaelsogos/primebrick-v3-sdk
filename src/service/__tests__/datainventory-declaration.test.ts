import { describe, expect, it } from "vitest";

import { makeServiceRoutes } from "../../http/service-routes.js";
import type { EntityServiceLike } from "../../http/entity-router.js";
import {
  deriveDataInventoryDeclaration,
  validateDataInventoryDeclaration,
} from "../datainventory-declaration.js";

/**
 * M-DP.3a — `endpoints.data_inventory` federated column census (RED spec,
 * pre-implementation).
 *
 * Contract source: feature-privacy-b3b4-foundations.md ledger M-DP.3
 * census-closure (2027-01-04). The privacy scan engine in bedivere reads
 * what the fleet DECLARES about itself at registration time — the same
 * federation pattern as `endpoints.fieldsecurity`, but integral: EVERY
 * column of EVERY entity, with the physical facts the scan-decision needs:
 *
 *   - `name` — the vocabulary-matching surface (semantic layer);
 *   - `pg_type` — the physical hint layer (inet → IP, …);
 *   - `secured` / `personal_data` / `write_only` — declared truth: a
 *     secured column's value never enters the event stream at all;
 *   - `privacy_opt_out: { reason }` — the author counter-declaration
 *     (M-DP.2): the scan skips the column deterministically and the
 *     reason IS the compliance record.
 *
 * The census is derived from the SAME served metas that produce the
 * entity routes — never a hand-maintained list. Auto-derived physical
 * columns are included because withColumnConstraints emits every
 * physical column not explicitly hidden (dal-v3
 * column-constraints.ts:912-913). The `hidden: true` escape is a
 * documented coverage note, not a silent gap.
 */

function stubService(): EntityServiceLike {
  const fail = () => Promise.reject(new Error("not implemented"));
  return {
    list: fail,
    get: fail,
    create: fail,
    update: fail,
    delete: fail,
    restore: fail,
    purge: fail,
    duplicate: fail,
    bulkDelete: fail,
    bulkRestore: fail,
    audit: fail,
  } as EntityServiceLike;
}

describe("data-inventory declaration — census derivation", () => {
  it("carries EVERY column of every entity with its physical facts — not only secured ones", () => {
    const decl = deriveDataInventoryDeclaration([
      {
        entityName: "customer",
        meta: {
          columns: [
            { key: "uuid", type: "uuid", pg_type: "uuid" },
            { key: "display_name", type: "text", pg_type: "text" },
            { key: "email", type: "text", pg_type: "text", secured: true, personal_data: true },
            { key: "ip_address", type: "text", pg_type: "inet" },
            { key: "password_hash", type: "text", pg_type: "text", write_only: true },
          ],
        },
      },
    ]);

    expect(decl).toEqual({
      entities: [
        {
          entity: "customer",
          columns: [
            { name: "uuid", pg_type: "uuid" },
            { name: "display_name", pg_type: "text" },
            { name: "email", pg_type: "text", secured: true, personal_data: true },
            { name: "ip_address", pg_type: "inet" },
            { name: "password_hash", pg_type: "text", write_only: true },
          ],
        },
      ],
    });
  });

  it("carries the privacy_opt_out fact with its reason verbatim — the reason is the compliance record", () => {
    const decl = deriveDataInventoryDeclaration([
      {
        entityName: "product",
        meta: {
          columns: [
            {
              key: "customer_name",
              type: "text",
              pg_type: "text",
              privacy_opt_out: { reason: "company legal names, never physical persons" },
            },
          ],
        },
      },
    ]);

    const col = decl!.entities[0].columns.find((c) => c.name === "customer_name")!;
    expect(col.privacy_opt_out).toEqual({ reason: "company legal names, never physical persons" });
    expect((col as Record<string, unknown>).secured).toBeUndefined();
  });

  it("sparse facts — absent facts are omitted, never serialized as false", () => {
    const decl = deriveDataInventoryDeclaration([
      {
        entityName: "product",
        meta: { columns: [{ key: "name", type: "text", pg_type: "text", secured: false }] },
      },
    ]);
    const col = decl!.entities[0].columns[0] as Record<string, unknown>;
    expect("secured" in col).toBe(false);
    expect("personal_data" in col).toBe(false);
    expect("write_only" in col).toBe(false);
    expect("privacy_opt_out" in col).toBe(false);
  });

  it("keeps every entity in the census even when nothing is secured — the entity list IS the coverage map", () => {
    const decl = deriveDataInventoryDeclaration([
      { entityName: "customer_type", meta: { columns: [{ key: "code", type: "text" }] } },
    ]);
    expect(decl!.entities).toHaveLength(1);
    expect(decl!.entities[0].entity).toBe("customer_type");
  });

  it("returns undefined only when the service declares no entities at all", () => {
    expect(deriveDataInventoryDeclaration([])).toBeUndefined();
  });
});

describe("data-inventory declaration — enrollment validation", () => {
  const validDecl = {
    entities: [
      {
        entity: "customer",
        columns: [
          { name: "email", pg_type: "text", secured: true },
          { name: "notes", pg_type: "text", privacy_opt_out: { reason: "internal scratch notes" } },
        ],
      },
    ],
  };

  it("accepts a well-formed declaration", () => {
    expect(validateDataInventoryDeclaration("herald", validDecl)).toBeNull();
  });

  it("passes absent — the axis is optional", () => {
    expect(validateDataInventoryDeclaration("herald", undefined)).toBeNull();
    expect(validateDataInventoryDeclaration("herald", null)).toBeNull();
  });

  it("rejects a non-array entities axis", () => {
    expect(validateDataInventoryDeclaration("herald", { entities: "customer" })).toMatch(/entities/);
  });

  it("rejects malformed entity names", () => {
    const bad = { entities: [{ entity: "Customer-Ops", columns: [] }] };
    expect(validateDataInventoryDeclaration("herald", bad)).toMatch(/snake_case/);
  });

  it("rejects duplicate entities", () => {
    const bad = {
      entities: [
        { entity: "customer", columns: [] },
        { entity: "customer", columns: [] },
      ],
    };
    expect(validateDataInventoryDeclaration("herald", bad)).toMatch(/duplicate/);
  });

  it("rejects columns without a snake_case name", () => {
    const bad = { entities: [{ entity: "customer", columns: [{ name: "Email" }] }] };
    expect(validateDataInventoryDeclaration("herald", bad)).toMatch(/snake_case/);
  });

  it("rejects duplicate column names within the same entity", () => {
    const bad = {
      entities: [
        {
          entity: "customer",
          columns: [{ name: "email" }, { name: "email" }],
        },
      ],
    };
    expect(validateDataInventoryDeclaration("herald", bad)).toMatch(/duplicate/);
  });

  it("rejects a non-boolean secured fact — poisoned types never reach service_registry", () => {
    const bad = {
      entities: [{ entity: "customer", columns: [{ name: "email", secured: "yes" }] }],
    };
    expect(validateDataInventoryDeclaration("herald", bad)).toMatch(/boolean/);
  });

  it("rejects a privacy_opt_out without a meaningful reason — the record cannot be empty", () => {
    const bad = {
      entities: [
        { entity: "customer", columns: [{ name: "notes", privacy_opt_out: { reason: "" } }] },
      ],
    };
    expect(validateDataInventoryDeclaration("herald", bad)).toMatch(/reason/);
  });

  it("rejects a non-object privacy_opt_out fact", () => {
    const bad = {
      entities: [{ entity: "customer", columns: [{ name: "notes", privacy_opt_out: true }] }],
    };
    expect(validateDataInventoryDeclaration("herald", bad)).toMatch(/privacy_opt_out/);
  });
});

describe("data-inventory declaration — makeServiceRoutes wiring", () => {
  it("the endpoints axis is derived from the same declarations that produce the routes", () => {
    const routes = makeServiceRoutes({
      info: { code: "testsvc" },
      entities: [
        {
          entityName: "customer",
          service: stubService(),
          meta: {
            entity: "customer",
            columns: [
              { key: "email", type: "text", pg_type: "text", secured: true },
              { key: "ip_address", type: "text", pg_type: "inet" },
            ],
          } as never,
          schemas: {} as never,
          permissions: {} as never,
        },
      ],
    } as never);

    // Same mechanics as the `fieldsecurity` axis: makeServiceRoutes attaches
    // the derived census as a direct property of the composite handler, and
    // create-microservice copies it into registrarEndpoints.data_inventory.
    const inventory = (routes as { data_inventory?: {
      entities: { entity: string; columns: { name: string }[] }[];
    } }).data_inventory;
    expect(inventory).toBeTruthy();
    expect(inventory.entities[0].entity).toBe("customer");
    expect(inventory.entities[0].columns.map((c) => c.name)).toEqual(["email", "ip_address"]);
  });
});
