import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { EntityMeta, MetaColumn } from "@primebrick/core";
import { entityFieldValidator } from "../entity-field-validator.js";
import { makeEntityRouter } from "../entity-router.js";
import { initAuthConfig, loadAuthConfig } from "../../auth/auth-config-cache.js";
import { serializeAuthUserToHeaders } from "../../auth/auth-user-serializer.js";
import { AuthMode, type AuthConfig, type AuthUser } from "../../auth/types.js";

import { extJsonStringify, extJsonParse } from '../../json/ext-json.js';
const CFG: AuthConfig = {
  mode: AuthMode.GATEWAY,
  roles_path: "roles",
  oidc: {},
  gateway: {
    secret: "test-secret",
    secret_header_name: "x-client-shield-secret",
    headers: {},
  },
  enable_email_verification_check: false,
  enable_webauthn: false,
  passkey_required: false,
  enable_mfa: false,
};

const col = (over: Partial<MetaColumn>): MetaColumn =>
  ({ key: "f", label_key: "k", type: "text", order: 0, ...over }) as MetaColumn;

const META = {
  entity: "widget",
  translation_key: "widget",
  display_field: "name",
  columns: [
    col({ key: "name", nullable: false, max_length: 10 }),
    col({ key: "contact", nullable: true, format: "email" }),
    col({ key: "quota", nullable: true, format: "number", min: 0, max: 100 }),
  ],
  table: { entity: "widget", columns: [] },
} as unknown as EntityMeta;

// ─── unit level ─────────────────────────────────────────────────────────────

describe("entityFieldValidator", () => {
  const create = entityFieldValidator(META);
  const update = entityFieldValidator(META, { partial: true });

  it("rejects non-envelope bodies and unknown envelope keys", () => {
    expect(() => create("x")).toThrow(/envelope/);
    expect(() => create({})).toThrow(/must be an object/);
    expect(() => create({ entity: {}, extra: 1 })).toThrow(/unrecognized key/);
    expect(() => create({ entity: null })).toThrow(/must be an object/);
    expect(() => create({ entity: [], })).toThrow(/must be an object/);
  });

  it("create requires nullable:false columns; update validates present keys only", () => {
    expect(() => create({ entity: { contact: "a@b.c" } })).toThrow(/name: app\.common\.validation\.required/);
    expect(create({ entity: { name: "ok" } }).entity.name).toBe("ok");
    expect(() => update({ entity: { contact: "bad" } })).toThrow(/contact: app\.common\.validation\.email/);
    expect(update({ entity: {} }).entity).toEqual({});
  });

  it("enforces format/max_length/bounds — the same rules the form binds", () => {
    expect(() => create({ entity: { name: "way-too-long-name" } })).toThrow(/max_chars/);
    expect(() => create({ entity: { name: "ok", quota: 101 } })).toThrow(/quota.*maximum/);
    expect(() => create({ entity: { name: "ok", quota: "5" } })).toThrow(/quota: app\.common\.validation\.expected_type/);
    expect(create({ entity: { name: "ok", quota: 5n } }).entity.quota).toBe(5n);
    expect(create({ entity: { name: "ok" }, translations: [] }).entity.name).toBe("ok");
  });
});

// ─── router level — enforcement by default (no schemas passed) ──────────────

describe("makeEntityRouter meta-derived default", () => {
  let server: Server;
  let base: string;
  let bulkItems: Array<{ uuid: string; version: number }> | null = null;

  const service = {
    list: async () => [],
    get: async () => ({}),
    create: async (e: Record<string, unknown>) => ({ uuid: "u-1", ...e }),
    update: async (_u: string, e: Record<string, unknown>) => ({ ...e }),
    delete: async () => ({}),
    restore: async () => ({}),
    purge: async () => ({}),
    duplicate: async () => ({}),
    bulkDelete: async (items: Array<{ uuid: string; version: number }>) => {
      bulkItems = items;
      return { deleted: items.length };
    },
    bulkRestore: async () => ({}),
    audit: async () => ({}),
    stream: (async function* () {}) as never,
  };

  const handler = makeEntityRouter({
    entityName: "widget",
    service,
    meta: META,
    permissions: {
      create: ["_authenticated_user"],
      update: ["_authenticated_user"],
      bulkDelete: ["_authenticated_user"],
    },
    duplicate: false,
  });
  const router = handler;

  const user: AuthUser = {
    id: "u-1",
    idp_code: "casdoor/alice",
    email: "a@b.c",
    name: "Alice",
    roles: [],
    permissions: new Set(),
    isAdmin: false,
    isSystem: false,
    idp_org: null,
    idp_username: null,
  };
  const headers = () => ({
    "content-type": "application/json",
    ...serializeAuthUserToHeaders(user, CFG),
  });

  beforeAll(async () => {
    initAuthConfig({ load: async () => CFG });
    await loadAuthConfig();
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      void router(req, res, url).then((handled) => {
        if (!handled) res.writeHead(404).end();
      }).catch((e) => res.writeHead(500).end(String(e)));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => server.close());

  const post = (body: unknown) =>
    fetch(`${base}/api/v1/entities/widget`, {
      method: "POST",
      headers: headers(),
      body: extJsonStringify(body),
    });

  it("rejects a field the meta forbids — same rule as the form", async () => {
    const res = await post({ entity: { name: "ok", contact: "not-an-email" } });
    expect(res.status).toBe(400);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.detail ?? extJsonStringify(body)).toMatch(/contact/);
  });

  it("accepts a conforming entity", async () => {
    const res = await post({ entity: { name: "ok", contact: "a@b.c", quota: 5 } });
    expect(res.status).toBe(201);
  });

  it("bulk-delete normalizes the ext-json bigint version back to number", async () => {
    // readJsonBody→extJsonParse forces EVERY integer token to native bigint —
    // the wire `version: 1` arrives as 1n. The service contract is `number`,
    // so parseBulkItems must coerce (regression: Number.isInteger(1n)===false
    // used to 400 every real client).
    const uuid = "3f4b6b84-2c1d-4c8a-9a5f-9d2c1f7e8a9b";
    const res = await fetch(`${base}/api/v1/entities/widget/bulk-delete`, {
      method: "POST",
      headers: headers(),
      body: extJsonStringify({ items: [{ uuid, version: 1 }] }),
    });
    expect(res.status, await res.text()).toBe(200);
    expect(bulkItems).toEqual([{ uuid, version: 1 }]);
    expect(typeof bulkItems![0]!.version).toBe("number");
  });

  it("update is partial — absent required keys pass, present invalid fails", async () => {
    const uuid = "3f4b6b84-2c1d-4c8a-9a5f-9d2c1f7e8a9b";
    const bad = await fetch(`${base}/api/v1/entities/widget/${uuid}`, {
      method: "PUT",
      headers: headers(),
      body: extJsonStringify({ entity: { contact: "bad" } }),
    });
    expect(bad.status).toBe(400);
    const ok = await fetch(`${base}/api/v1/entities/widget/${uuid}`, {
      method: "PUT",
      headers: headers(),
      body: extJsonStringify({ entity: { contact: "a@b.c" } }),
    });
    expect(ok.status).toBe(200);
  });
});

// ─── pair atomicity + hand-schema composition + bulk set ────────────────────
// plan arch-ianaof-write-once-datetime-widget task 9: the datetime/IANA pair
// is ONE logical field — atomicity is meta-derived and can never be bypassed
// by declaring an explicit write schema; the uniform bulk `set` carries the
// same invariants.

const PAIR_META = {
  entity: "customer",
  translation_key: "customer",
  display_field: "display_name",
  columns: [
    col({ key: "display_name", nullable: true }),
    col({ key: "onboarding_at", nullable: true, type: "datetime", datetime_iana_toggle: { record_iana_field: "onboarding_time_zone" } }),
    col({ key: "onboarding_time_zone", nullable: true }),
  ],
  table: { entity: "customer", columns: [] },
} as unknown as EntityMeta;

describe("makeEntityRouter — pair atomicity, hand-schema composition, bulk set", () => {
  let server: Server;
  let base: string;
  let lastBulkSet: Record<string, unknown> | null = null;

  const service = {
    list: async () => [],
    get: async () => ({}),
    create: async (e: Record<string, unknown>) => ({ uuid: "u-1", ...e }),
    update: async (_u: string, e: Record<string, unknown>) => ({ ...e }),
    delete: async () => ({}),
    restore: async () => ({}),
    purge: async () => ({}),
    duplicate: async () => ({}),
    bulkDelete: async () => ({}),
    bulkRestore: async () => ({}),
    bulkUpdate: async (rows: Array<Record<string, unknown>>) => {
      const { uuid: _u, version: _v, ...set } = rows[0] ?? {};
      lastBulkSet = set;
      return { received: rows.length, affected: rows.length };
    },
    audit: async () => ({}),
    stream: (async function* () {}) as never,
  };

  // A permissive hand schema — wins shape/coercion, must NOT bypass the
  // meta-derived invariants.
  const handSchema = (raw: unknown) => raw as { entity: Record<string, unknown> };

  const router = makeEntityRouter({
    entityName: "customer",
    service,
    meta: PAIR_META,
    schemas: { createBody: handSchema, updateBody: handSchema },
    permissions: {
      create: ["_authenticated_user"],
      update: ["_authenticated_user"],
      bulkUpdate: ["_authenticated_user"],
    },
    duplicate: false,
  });

  const user: AuthUser = {
    id: "u-1", idp_code: "casdoor/alice", email: "a@b.c", name: "Alice",
    roles: [], permissions: new Set(), isAdmin: false, isSystem: false,
    idp_org: null, idp_username: null,
  };
  const headers = () => ({
    "content-type": "application/json",
    ...serializeAuthUserToHeaders(user, CFG),
  });

  beforeAll(async () => {
    initAuthConfig({ load: async () => CFG });
    await loadAuthConfig();
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      void router(req, res, url).then((handled) => {
        if (!handled) res.writeHead(404).end();
      }).catch((e) => res.writeHead(500).end(String(e)));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => server.close());

  const post = (path: string, body: unknown, method = "POST") =>
    fetch(`${base}/api/v1/entities/customer${path}`, {
      method,
      headers: headers(),
      body: extJsonStringify(body),
    });

  it("create carrying only ONE pair column is rejected even when a hand schema wins", async () => {
    for (const entity of [
      { onboarding_at: "2026-03-15T09:30:00.000Z" },
      { onboarding_time_zone: "Europe/Rome" },
    ]) {
      const res = await post("", { entity });
      expect(res.status).toBe(400);
      const body = extJsonParse<any>(await res.text());
      expect(extJsonStringify(body)).toMatch(/incomplete_pair/);
    }
  });

  it("create carrying BOTH columns or NEITHER is legitimate", async () => {
    const both = await post("", { entity: { onboarding_at: "2026-03-15T09:30:00.000Z", onboarding_time_zone: "Europe/Rome" } });
    expect(both.status).toBe(201);
    const neither = await post("", { entity: { display_name: "x" } });
    expect(neither.status, await neither.text()).toBe(201);
  });

  it("update carrying only ONE pair column is rejected — the boundary is stateless", async () => {
    const uuid = "3f4b6b84-2c1d-4c8a-9a5f-9d2c1f7e8a9b";
    const res = await post(`/${uuid}`, { entity: { onboarding_time_zone: "UTC" } }, "PUT");
    expect(res.status).toBe(400);
    const ok = await post(`/${uuid}`, { entity: { display_name: "renamed" } }, "PUT");
    expect(ok.status, await ok.text()).toBe(200);
  });

  it("bulk set carrying only ONE pair column is rejected — the uniform changeset is one logical write", async () => {
    const uuid = "3f4b6b84-2c1d-4c8a-9a5f-9d2c1f7e8a9b";
    lastBulkSet = null;
    const bad = await post("/bulk-update", {
      items: [{ uuid, version: 1 }],
      set: { onboarding_time_zone: "UTC" },
    });
    expect(bad.status).toBe(400);
    expect(lastBulkSet).toBeNull();

    const good = await post("/bulk-update", {
      items: [{ uuid, version: 1 }],
      set: { onboarding_at: "2026-03-15T09:30:00.000Z", onboarding_time_zone: "UTC" },
    });
    expect(good.status, await good.text()).toBe(200);
    expect(lastBulkSet).toEqual({ onboarding_at: "2026-03-15T09:30:00.000Z", onboarding_time_zone: "UTC" });

    const noPair = await post("/bulk-update", {
      items: [{ uuid, version: 1 }],
      set: { display_name: "bulk-renamed" },
    });
    expect(noPair.status, await noPair.text()).toBe(200);
  });
});
