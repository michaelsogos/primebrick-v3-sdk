/**
 * RED — Turn 9a: factory capabilities for OAuth surface migration (S5).
 * C1 body_format:"form" — RFC6749 token endpoint MUST accept form-urlencoded.
 * C2 {_control} union return — declarative redirect/custom-status responses.
 * C3 error_format:"oauth" + OAuthError — RFC6749/7591 error shapes, never RFC7807.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { makeRpcRouter, OAuthError, type RpcRoute } from "../rpc-router.js";
import { extJsonParse, extJsonStringify } from "../../json/ext-json.js";
import { initAuthConfig } from "../../auth/auth-config-cache.js";
import { AuthMode, type AuthConfig } from "../../auth/types.js";

const CFG: AuthConfig = {
  mode: AuthMode.GATEWAY,
  roles_path: "roles",
  oidc: {},
  gateway: { secret: "test-secret", secret_header_name: "x-client-shield-secret", headers: {} },
  enable_email_verification_check: false,
  enable_webauthn: false,
  passkey_required: false,
  enable_mfa: false,
};
initAuthConfig(CFG);

let server: Server;
let base: string;

async function install(routes: RpcRoute[]): Promise<void> {
  if (server) await new Promise((r) => server.close(r));
  const handler = makeRpcRouter(routes);
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://oauth-spec.local");
    handler(req, res, url)
      .then((h) => { if (!h && !res.writableEnded) { res.writeHead(404); res.end(); } })
      .catch((e) => { console.error("handler chain rejected:", e); if (!res.writableEnded) { res.writeHead(590); res.end(String(e)); } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterAll(async () => { if (server) await new Promise((r) => server.close(r)); });

const echoRoute: RpcRoute = {
  method: "POST", path: "/t/form", auth: "public",
  body_format: "form",
  body: (raw) => raw as { grant_type?: string },
  traffic: { class: "exempt", exempt_reason: "capability spec — traffic not under test" },
  handler: async (ctx) => ({ seen: (ctx.body as { grant_type?: string }).grant_type ?? null }),
};

describe("C1 — body_format form", () => {
  it("1. form-urlencoded body is parsed and validated", async () => {
    await install([echoRoute]);
    const res = await fetch(`${base}/t/form`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=authorization_code&code=abc",
    });
    expect(res.status).toBe(200);
    expect(extJsonParse<Record<string, unknown>>(await res.text()).seen).toBe("authorization_code");
  });
  it("2. JSON body still accepted (ratified tolerance)", async () => {
    await install([echoRoute]);
    const res = await fetch(`${base}/t/form`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: extJsonStringify({ grant_type: "refresh_token" }),
    });
    expect(res.status).toBe(200);
    expect(extJsonParse<Record<string, unknown>>(await res.text()).seen).toBe("refresh_token");
  });
});

describe("C2 — _control union return", () => {
  it("3. redirect control writes 302 + Location, no JSON body", async () => {
    await install([{ method: "GET", path: "/t/redir", auth: "public",
      traffic: { class: "exempt", exempt_reason: "capability spec — traffic not under test" },
      handler: async () => ({ _control: "redirect", url: "https://fe.example/consent?x=1" } as never) }]);
    const res = await fetch(`${base}/t/redir`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://fe.example/consent?x=1");
    expect(await res.text()).toBe("");
  });
  it("4. response control writes custom status + body", async () => {
    await install([{ method: "POST", path: "/t/resp", auth: "public",
      traffic: { class: "exempt", exempt_reason: "capability spec — traffic not under test" },
      handler: async () => ({ _control: "response", status: 401, body: { error: "invalid_client" } } as never) }]);
    const res = await fetch(`${base}/t/resp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(extJsonParse<Record<string, unknown>>(await res.text()).error).toBe("invalid_client");
  });
  it("5. plain return regression — still 200 JSON", async () => {
    await install([{ method: "GET", path: "/t/plain", auth: "public",
      traffic: { class: "exempt", exempt_reason: "capability spec — traffic not under test" },
      handler: async () => ({ ok: true }) }]);
    const res = await fetch(`${base}/t/plain`);
    expect(res.status).toBe(200);
    expect(extJsonParse<Record<string, unknown>>(await res.text()).ok).toBe(true);
  });
});

describe("C3 — error_format oauth", () => {
  const throwing: RpcRoute = { method: "POST", path: "/t/oauth-err", auth: "public",
    error_format: "oauth",
    body: (raw) => raw,
    traffic: { class: "exempt", exempt_reason: "capability spec — traffic not under test" },
    handler: async () => { throw new OAuthError("invalid_client", "Unknown client_id", 401); } };
  it("6. OAuthError produces RFC6749 shape and status", async () => {
    await install([throwing]);
    const res = await fetch(`${base}/t/oauth-err`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    const body = extJsonParse<Record<string, unknown>>(await res.text());
    expect(body.error).toBe("invalid_client");
    expect(body.error_description).toBe("Unknown client_id");
    expect(body.internal_code).toBeUndefined();
    expect(body.title).toBeUndefined();
  });
  it("7. validation error maps to invalid_request on oauth routes", async () => {
    await install([{ method: "POST", path: "/t/oauth-val", auth: "public", error_format: "oauth",
      body: () => { throw new Error("bad shape"); },
      traffic: { class: "exempt", exempt_reason: "capability spec — traffic not under test" },
      handler: async () => ({}) }]);
    const res = await fetch(`${base}/t/oauth-val`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(400);
    expect(extJsonParse<Record<string, unknown>>(await res.text()).error).toBe("invalid_request");
  });
  it("8. routes without the flag keep RFC7807 (regression)", async () => {
    await install([{ method: "POST", path: "/t/rfc", auth: "public",
      body: () => { throw new Error("bad shape"); },
      traffic: { class: "exempt", exempt_reason: "capability spec — traffic not under test" },
      handler: async () => ({}) }]);
    const res = await fetch(`${base}/t/rfc`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const body = extJsonParse<Record<string, unknown>>(await res.text());
    expect(body.error).toBeUndefined();
    expect(body.internal_code ?? body.title).toBeDefined();
  });
});
