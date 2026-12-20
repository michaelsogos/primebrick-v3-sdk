/**
 * entityMeta sidecar — the extraction/introspection seam contract.
 *
 * The served /meta object is a construction-time constant, auth-invariant
 * by design (the route handler closes over no request). The sidecar exposes
 * the REAL assembled derivation on the branded handler so extraction
 * tooling (primebrick-v3-fabric-spec) and future conformance testees never
 * replicate deriveActions/assembleMeta logic — the drift path is closed
 * by construction.
 *
 * End-user contract: what the sidecar carries IS what GET /meta serves.
 */
import { describe, it, expect } from "vitest";
import type { EntityMeta, MetaColumn } from "@primebrick/core";
import { makeEntityRouter, type EntityMetaCarrier } from "../entity-router.js";

const col = (over: Partial<MetaColumn>): MetaColumn =>
  ({ key: "f", label_key: "k", type: "text", order: 0, ...over }) as MetaColumn;

const META = {
  entity: "sidecar_probe",
  translation_key: "sidecar_probe",
  uid: "uuid",
  display_field: "name",
  columns: [col({ key: "name", order: 10 })],
  table: { default_view: "table" },
} as unknown as EntityMeta;

const service = {
  list: async () => [],
  get: async () => ({}),
  create: async (e: Record<string, unknown>) => ({ ...e }),
  update: async (_u: string, e: Record<string, unknown>) => ({ ...e }),
  delete: async () => ({}),
  restore: async () => ({}),
  audit: async () => ({}),
  stream: (async function* () {}) as never,
  auditable: true,
};

const baseConfig = () => ({
  entityName: "sidecar_probe",
  service: service as never,
  meta: META,
  permissions: {
    meta: ["p"], list: ["p"], get: ["p"], create: ["p"], update: ["p"],
    delete: ["p"], restore: ["p"], audit: ["p"],
  },
});

describe("entityMeta sidecar — construction-time extraction seam", () => {
  it("the branded handler carries the assembled meta object", () => {
    const handler = makeEntityRouter(baseConfig() as never) as EntityMetaCarrier;
    expect(handler.entityMeta).toBeDefined();
    expect(handler.entityMeta!.entity).toBe("sidecar_probe");
    expect(handler.entityMeta!.uid).toBe("uuid");
  });

  it("sidecar actions are DERIVED — canonical vocabulary, enabled by registration", () => {
    const handler = makeEntityRouter(baseConfig() as never) as EntityMetaCarrier;
    const actions = handler.entityMeta!.actions as { op: string; enabled: boolean }[];
    expect(Array.isArray(actions)).toBe(true);
    const ops = actions.map((a) => a.op);
    for (const op of ["list", "create.single", "update.single", "delete.single"])
      expect(ops, op).toContain(op);
    // registered ops enabled; purge never registered (no permission) → disabled
    expect(actions.find((a) => a.op === "list")!.enabled).toBe(true);
    expect(actions.find((a) => a.op === "purge.single")!.enabled).toBe(false);
  });

  it("sidecar carries the derived contract — collaboration, display_name — never the raw decl", () => {
    const handler = makeEntityRouter(baseConfig() as never) as EntityMetaCarrier;
    const collab = handler.entityMeta!.collaboration as { enabled: boolean; expose_editing_value: boolean };
    expect(collab.enabled).toBe(true); // service.auditable === true
    expect(collab.expose_editing_value).toBe(true);
    expect(handler.entityMeta!.display_name).toBeDefined();
    expect((META as never as Record<string, unknown>).actions).toBeUndefined(); // decl never mutated
  });

  it("no meta declared → no sidecar (the seam never invents)", () => {
    const cfg = baseConfig() as Record<string, unknown>;
    delete cfg.meta;
    const handler = makeEntityRouter(cfg as never) as EntityMetaCarrier;
    expect(handler.entityMeta).toBeUndefined();
  });
});
