import { describe, expect, it } from "vitest";

import { makeServiceRoutes } from "../../http/service-routes.js";
import { extJsonStringify } from "../../json/ext-json.js";
import type { EntityServiceLike } from "../../http/entity-router.js";
import {
  deriveFieldsecurityDeclaration,
  fieldsecurityPermissionsForDeclaration,
  validateFieldsecurityDeclaration,
} from "../fieldsecurity-declaration.js";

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

const validDecl = {
  entities: [
    { entity: "customer", secured_columns: ["email", "tax_code"] },
    { entity: "customer_contact", secured_columns: ["value"] },
  ],
};

describe("fieldsecurity declaration — census derivation", () => {
  it("derives the census only from meta columns carrying the secured class fact", () => {
    const decl = deriveFieldsecurityDeclaration([
      {
        entityName: "customer",
        meta: {
          columns: [
            { key: "display_name" },
            { key: "email", secured: true },
            { key: "tax_code", secured: true },
            { key: "notes", secured: false },
          ],
        },
      },
      { entityName: "customer_type", meta: { columns: [{ key: "code" }] } },
    ]);

    expect(decl).toEqual({
      entities: [{ entity: "customer", secured_columns: ["email", "tax_code"] }],
    });
  });

  it("returns undefined when no served entity carries secured columns", () => {
    expect(
      deriveFieldsecurityDeclaration([
        { entityName: "customer_type", meta: { columns: [{ key: "code" }] } },
      ]),
    ).toBeUndefined();
    expect(deriveFieldsecurityDeclaration([])).toBeUndefined();
  });

  it("makeServiceRoutes carries the derived census on the same branded handler that owns the routes", () => {
    const handler = makeServiceRoutes({
      schemas: ["crm"],
      info: { title: "CRM", version: "0.0.0" },
      entities: [{
        entityName: "customer",
        service: stubService(),
        permissions: { list: ["customer.read.all"] },
        meta: {
          entity: "customer",
          columns: [
            { key: "display_name", label_key: "crm.entities.customer.fields.display_name", type: "text", order: 0 },
            { key: "email", label_key: "crm.entities.customer.fields.email", type: "text", order: 1, secured: true },
            { key: "tax_code", label_key: "crm.entities.customer.fields.tax_code", type: "text", order: 2, secured: true },
          ],
        },
      }],
    });

    expect(handler.fieldsecurity).toEqual({
      entities: [{ entity: "customer", secured_columns: ["email", "tax_code"] }],
    });
  });
});

describe("validateFieldsecurityDeclaration", () => {
  it("accepts undefined/null — optional axis for services without secured columns", () => {
    expect(validateFieldsecurityDeclaration("crm", undefined)).toBeNull();
    expect(validateFieldsecurityDeclaration("crm", null)).toBeNull();
  });

  it("accepts the governed census shape", () => {
    expect(validateFieldsecurityDeclaration("crm", validDecl)).toBeNull();
  });

  it("rejects non-object declarations and malformed entities arrays", () => {
    for (const bad of ["customer", 42, true, [], { entities: {} }, { entities: "customer" }]) {
      expect(validateFieldsecurityDeclaration("crm", bad), String(bad)).toMatch(/endpoints\.fieldsecurity/);
    }
  });

  it("rejects malformed entity entries, duplicates and empty column lists", () => {
    const badDecls = [
      { entities: ["customer"] },
      { entities: [{ entity: "Customer", secured_columns: ["email"] }] },
      { entities: [{ entity: "customer", secured_columns: [] }] },
      { entities: [{ entity: "customer", secured_columns: ["email"] }, { entity: "customer", secured_columns: ["tax_code"] }] },
      { entities: [{ entity: "customer", secured_columns: ["email", "email"] }] },
      { entities: [{ entity: "customer", secured_columns: ["Email"] }] },
      { entities: [{ entity: "customer", secured_columns: ["email"], extra: true }] },
    ];
    for (const bad of badDecls) {
      expect(validateFieldsecurityDeclaration("crm", bad), extJsonStringify(bad)).toMatch(/endpoints\.fieldsecurity/);
    }
  });
});

describe("fieldsecurityPermissionsForDeclaration", () => {
  it("derives read and export leaves for every secured column — never a hand-authored list", () => {
    expect(fieldsecurityPermissionsForDeclaration(validDecl)).toEqual([
      "fieldsecurity.customer.email.read",
      "fieldsecurity.customer.email.export",
      "fieldsecurity.customer.tax_code.read",
      "fieldsecurity.customer.tax_code.export",
      "fieldsecurity.customer_contact.value.read",
      "fieldsecurity.customer_contact.value.export",
    ]);
  });
});
