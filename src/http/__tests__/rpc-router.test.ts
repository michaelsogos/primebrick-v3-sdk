import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { makeRpcRouter, composeRouteHandlers, type RouteHandler } from "../rpc-router.js";
import { initAuthConfig, loadAuthConfig } from "../../auth/auth-config-cache.js";
import { serializeAuthUserToHeaders } from "../../auth/auth-user-serializer.js";
import { AuthMode, type AuthConfig, type AuthUser } from "../../auth/types.js";
import type { ApiKeyPort, ApiKeyRecord } from "../../auth/ports/api-key-port.js";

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

function userHeaders(perms: string[], secret = "test-secret") {
  const user: AuthUser = {
    id: "u-1",
    idp_code: "casdoor/alice",
    email: "a@b.c",
    name: "Alice",
    roles: [],
    permissions: new Set(perms),
    isAdmin: false,
    isSystem: false,
    idp_org: null,
    idp_username: null,
  };
  return serializeAuthUserToHeaders(user, CFG);
}

let server: Server;
let base: string;
let handler: RouteHandler = async () => false;

async function call(path: string, init?: RequestInit) {
  return fetch(`${base}${path}`, init);
}

beforeAll(async () => {
  initAuthConfig({ load: async () => CFG });
  await loadAuthConfig();
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    void handler(req, res, url).then((handled) => {
      if (!handled) { res.writeHead(404).end(); }
    }).catch((e) => { res.writeHead(500).end(String(e)); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

describe("makeRpcRouter — construction enforcement", () => {
  it("rejects a non-public route without permissions", () => {
    expect(() =>
      makeRpcRouter([{ method: "GET", path: "/x", handler: async () => ({}) }]),
    ).toThrow(/no permissions/);
  });

  it("rejects api_key auth without an apiKeyPort", () => {
    expect(() =>
      makeRpcRouter(
        [{ method: "GET", path: "/x", auth: "api_key", permissions: ["p"], handler: async () => ({}) }],
      ),
    ).toThrow(/apiKeyPort/);
  });

  it("allows a public route without permissions", () => {
    expect(() =>
      makeRpcRouter([{ method: "GET", path: "/x", auth: "public", traffic: { class: "auth-public", ip_only: true }, handler: async () => ({}) }]),
    ).not.toThrow();
  });
});

describe("makeRpcRouter — request pipeline", () => {
  const okHandler = async () => ({ ok: true });
  const router = makeRpcRouter([
    { method: "GET", path: "/secure", permissions: ["test.read"], handler: okHandler },
    { method: "POST", path: "/echo", permissions: ["test.write"], body: (b) => b, handler: async ({ body }) => body },
    { method: "POST", path: "/strict", permissions: ["test.write"], body: () => { throw new Error("bad body"); }, handler: okHandler },
    { method: "GET", path: "/items/:uuid", permissions: ["test.read"], handler: async ({ params }) => ({ uuid: params["uuid"] }) },
    { method: "PUT", path: "/items/:uuid", permissions: ["test.write"], handler: async ({ params }) => ({ updated: params["uuid"] }) },
    { method: "DELETE", path: "/items/:uuid", permissions: ["test.write"], handler: async ({ params }) => ({ deleted: params["uuid"] }) },
    { method: "GET", path: "/open", auth: "public", traffic: { class: "auth-public", ip_only: true }, handler: okHandler },
  ]);

  it("returns false for unmatched paths (chainable)", async () => {
    handler = router;
    const res = await call("/nope");
    expect(res.status).toBe(404);
  });

  it("405 on wrong method", async () => {
    const res = await call("/secure", { method: "POST" });
    expect(res.status).toBe(405);
  });

  it("dispatches by method+path — PUT/DELETE on a path shared with GET", async () => {
    const put = await call("/items/abc", { method: "PUT", headers: userHeaders(["test.write"]) });
    expect(put.status).toBe(200);
    expect(await put.text().then((t) => extJsonParse<any>(t))).toEqual({ updated: "abc" });
    const del = await call("/items/abc", { method: "DELETE", headers: userHeaders(["test.write"]) });
    expect(del.status).toBe(200);
    expect(await del.text().then((t) => extJsonParse<any>(t))).toEqual({ deleted: "abc" });
  });

  it("405 only when NO route has the method — path exists for other methods", async () => {
    const res = await call("/items/abc", { method: "PATCH" });
    expect(res.status).toBe(405);
  });

  it("401 without gateway secret", async () => {
    const res = await call("/secure");
    expect(res.status).toBe(401);
  });

  it("403 with valid auth but missing permission", async () => {
    const res = await call("/secure", { headers: userHeaders(["other.perm"]) });
    expect(res.status).toBe(403);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.internal_code).toBe("RBAC_PERMISSION_DENIED");
  });

  it("200 with valid auth + permission", async () => {
    const res = await call("/secure", { headers: userHeaders(["test.read"]) });
    expect(res.status).toBe(200);
    expect(await res.text().then((t) => extJsonParse<any>(t))).toEqual({ ok: true });
  });

  it("extracts :param path params", async () => {
    const res = await call("/items/abc-123", { headers: userHeaders(["test.read"]) });
    expect(await res.text().then((t) => extJsonParse<any>(t))).toEqual({ uuid: "abc-123" });
  });

  it("passes validated body to handler", async () => {
    const res = await call("/echo", {
      method: "POST",
      headers: { "content-type": "application/json", ...userHeaders(["test.write"]) },
      body: extJsonStringify({ hello: "world" }),
    });
    expect(await res.text().then((t) => extJsonParse<any>(t))).toEqual({ hello: "world" });
  });

  it("400 when the body validator throws", async () => {
    const res = await call("/strict", {
      method: "POST",
      headers: { "content-type": "application/json", ...userHeaders(["test.write"]) },
      body: "{}",
    });
    expect(res.status).toBe(400);
  });

  it("public route skips auth entirely", async () => {
    const res = await call("/open");
    expect(res.status).toBe(200);
  });
});

describe("makeRpcRouter — api_key auth kind", () => {
  const port: ApiKeyPort = {
    async findByHash(): Promise<ApiKeyRecord | null> {
      return {
        uuid: "k1", name: "key", permissions: ["test.read"],
        is_system: false, is_active: true, expires_at: null,
      };
    },
  };
  const router = makeRpcRouter(
    [{ method: "GET", path: "/keyed", auth: "api_key", permissions: ["test.read"], handler: async () => ({ ok: true }) }],
    { apiKeyPort: port },
  );

  it("authenticates via ApiKey header", async () => {
    handler = router;
    const res = await call("/keyed", { headers: { authorization: "ApiKey pbk_test123" } });
    expect(res.status).toBe(200);
  });

  it("401 without the key", async () => {
    const res = await call("/keyed");
    expect(res.status).toBe(401);
  });
});

describe("makeRpcRouter — mfa step-up", () => {
  const spec = { action: "delete", target_resource: "things" };

  it("rejects mfa on non-user routes at construction", () => {
    expect(() =>
      makeRpcRouter([
        { method: "GET", path: "/x", auth: "public", mfa: spec, handler: async () => ({}) },
      ]),
    ).toThrow(/mfa.*auth/i);
    expect(() =>
      makeRpcRouter(
        [{ method: "GET", path: "/x", auth: "api_key", permissions: ["p"], mfa: spec, handler: async () => ({}) }],
        { apiKeyPort: { async findByHash() { return null; } } },
      ),
    ).toThrow(/mfa.*auth/i);
  });

  const router = (consume: import("../../auth/mfa-step-up.js").MfaConsumeFn) =>
    makeRpcRouter(
      [{ method: "DELETE", path: "/things", permissions: ["test.write"], mfa: spec, handler: async () => ({ done: true }) }],
      { mfaConsume: consume },
    );

  it("403 + mfa_step_up_required when the header is missing", async () => {
    handler = router(async () => ({ ok: true, user_uuid: "u-1" }));
    const res = await call("/things", { method: "DELETE", headers: userHeaders(["test.write"]) });
    expect(res.status).toBe(403);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.extra.mfa_step_up_required).toBe(true);
    expect(body.extra.action).toBe("delete");
    expect(body.extra.target_resource).toBe("things");
  });

  it("200 when the consume succeeds for the same user", async () => {
    handler = router(async () => ({ ok: true, user_uuid: "u-1" }));
    const res = await call("/things", {
      method: "DELETE",
      headers: { ...userHeaders(["test.write"]), "x-mfa-action-authorization": "tok" },
    });
    expect(res.status).toBe(200);
    expect(await res.text().then((t) => extJsonParse<any>(t))).toEqual({ done: true });
  });

  it("403 when the token was issued for a different user", async () => {
    handler = router(async () => ({ ok: true, user_uuid: "someone-else" }));
    const res = await call("/things", {
      method: "DELETE",
      headers: { ...userHeaders(["test.write"]), "x-mfa-action-authorization": "tok" },
    });
    expect(res.status).toBe(403);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.extra.mfa_step_up_required).toBe(true);
  });

  it("403 with the BE denial code when consume returns ok:false", async () => {
    handler = router(async () => ({ ok: false, code: "MFA_ACTION_TOKEN_ALREADY_USED" }));
    const res = await call("/things", {
      method: "DELETE",
      headers: { ...userHeaders(["test.write"]), "x-mfa-action-authorization": "tok" },
    });
    expect(res.status).toBe(403);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.internal_code).toBe("MFA_ACTION_TOKEN_ALREADY_USED");
    expect(body.extra.mfa_step_up_required).toBe(true);
  });

  it("503 (not 403) when the consume transport fails — no dialog loop", async () => {
    handler = router(async () => { throw new Error("callNats timeout"); });
    const res = await call("/things", {
      method: "DELETE",
      headers: { ...userHeaders(["test.write"]), "x-mfa-action-authorization": "tok" },
    });
    expect(res.status).toBe(503);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.internal_code).toBe("MFA_CONSUME_UNAVAILABLE");
    expect(body.extra?.mfa_step_up_required).toBeUndefined();
  });

  it("forwards token + action + target_resource to the consume fn", async () => {
    const seen: unknown[] = [];
    handler = router(async (t, a, r) => { seen.push([t, a, r]); return { ok: true, user_uuid: "u-1" }; });
    await call("/things", {
      method: "DELETE",
      headers: { ...userHeaders(["test.write"]), "x-mfa-action-authorization": "tok123" },
    });
    expect(seen).toEqual([["tok123", "delete", "things"]]);
  });
});

describe("makeRpcRouter — governed sse kind", () => {
  const router = makeRpcRouter([
    {
      method: "GET",
      path: "/stream",
      permissions: ["test.read"],
      streaming: "sse",
      handler: async ({ sse }) => {
        sse!.send({ event: "tick", data: { n: 1 } });
        sse!.close();
      },
    },
  ]);

  it("streams SSE with correct content-type", async () => {
    handler = router;
    // A real SSE client (EventSource) always sends Accept: text/event-stream —
    // the router's 406 guard ratifies that '*/*' never qualifies. The test
    // must ask honestly, like the client it simulates.
    const res = await call("/stream", {
      headers: { ...userHeaders(["test.read"]), accept: "text/event-stream" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: tick");
  });
});

describe("composeRouteHandlers", () => {
  it("tries handlers in order", async () => {
    const a = makeRpcRouter([{ method: "GET", path: "/a", auth: "public", traffic: { class: "auth-public", ip_only: true }, handler: async () => "a" }]);
    const b = makeRpcRouter([{ method: "GET", path: "/b", auth: "public", traffic: { class: "auth-public", ip_only: true }, handler: async () => "b" }]);
    handler = composeRouteHandlers(a, b);
    expect(await (await call("/a")).text().then((t) => extJsonParse<any>(t))).toBe("a");
    expect(await (await call("/b")).text().then((t) => extJsonParse<any>(t))).toBe("b");
    expect((await call("/c")).status).toBe(404);
  });
});

describe("factory brand — runtime enforcement", () => {
  it("brands factory-produced handlers", async () => {
    const { isFactoryRouteHandler } = await import("../rpc-router.js");
    const r = makeRpcRouter([{ method: "GET", path: "/x", auth: "public", traffic: { class: "auth-public", ip_only: true }, handler: async () => 1 }]);
    expect(isFactoryRouteHandler(r)).toBe(true);
    expect(isFactoryRouteHandler(composeRouteHandlers(r))).toBe(true);
    expect(isFactoryRouteHandler(async () => true)).toBe(false);
    expect(isFactoryRouteHandler(undefined)).toBe(false);
  });

  it("composeRouteHandlers rejects non-factory handlers", () => {
    const legacy: RouteHandler = async () => true;
    expect(() => composeRouteHandlers(legacy)).toThrow(/not.*factory|approved.*factory/i);
  });
});

describe("wildcard :param* routes", () => {
  it("matches zero or more trailing segments", async () => {
    const router = makeRpcRouter([{
      method: "POST", path: "/hook/:code/:intent*", auth: "public",
      traffic: { class: "webhook", user_key: (ctx) => ctx.params.code ?? null },
      rawBody: true,
      handler: async ({ params, body }) => ({ code: params.code, intent: params.intent ?? "", body }),
    }]);
    handler = router;
    const r1 = await call("/hook/email", { method: "POST", body: "{}" });
    expect(await r1.text().then((t) => extJsonParse<any>(t))).toEqual({ code: "email", intent: "", body: "{}" });
    const r2 = await call("/hook/email/brevo/delivery", { method: "POST", body: "x" });
    expect(await r2.text().then((t) => extJsonParse<any>(t))).toEqual({ code: "email", intent: "brevo/delivery", body: "x" });
  });
});
