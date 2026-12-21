/**
 * rpc-router edge-auth conformance — the factory auth:"user" surface at the
 * BE edge (STANDALONE deployment). RED spec for the edge-auth closure wave
 * (arch-dynamic-port-fabric R.47): before the fix the factory only knows
 * GATEWAY-RESOLVED deserialization, so a cookie-backed browser session can
 * never authenticate — the platform-wide presence 401.
 *
 * Conformance contract:
 *   1. authPorts wired + cookie-only request   → handler runs, user resolved
 *   2. no cookie + no bearer                   → 401 AUTH_TOKEN_MISSING
 *      (proof the request entered the real verification chain)
 *   3. bearer header present                   → bearer wins, cookie ignored
 *   4. forged cookie token                     → 401 AUTH_TOKEN_INVALID
 *   5. no authPorts wired (microservice shape) → AUTH_USER_CONTEXT_MISSING
 *      unchanged — internal anti-spoofing semantics untouched
 *
 * JWT verification runs REAL: a tiny in-test OIDC issuer serves discovery +
 * JWKS and tokens are signed with jose — no mocks anywhere in the chain.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { makeRpcRouter, type RouteHandler } from "../rpc-router.js";
import { initAuthConfig, loadAuthConfig } from "../../auth/auth-config-cache.js";
import { AuthMode, type AuthConfig } from "../../auth/types.js";
import type { AuthPorts } from "../../auth/verify.js";
import { extJsonStringify, extJsonParse } from "../../json/ext-json.js";

let oidcServer: Server;
let edgeServer: Server;
let edgeBase: string;
let issuerUrl: string;
let privateKey: CryptoKey;
let handler: RouteHandler = async () => false;

const USER_UUID = "11111111-2222-3333-4444-555555555555";

const PORTS: AuthPorts = {
  resolveInternalUuid: async () => USER_UUID,
  getRoleMapping: async () => ({ permissions: ["test.read"], is_admin: false }),
};

async function mintToken(key: CryptoKey, issuer: string): Promise<string> {
  return new SignJWT({ sub: "casdoor-user-1", roles: ["user"] })
    .setProtectedHeader({ alg: "ES256" })
    .setIssuer(issuer)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);
}

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  privateKey = pair.privateKey as CryptoKey;
  const publicJwk = await exportJWK(pair.publicKey);
  publicJwk.alg = "ES256";
  publicJwk.use = "sig";
  publicJwk.kid = "test-key-1";

  // Fake OIDC issuer — real discovery document + real JWKS, hosted in-test.
  oidcServer = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname.endsWith("/.well-known/openid-configuration")) {
      const iss = issuerUrl;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(extJsonStringify({ issuer: iss, jwks_uri: `${iss}/jwks` }));
      return;
    }
    if (u.pathname.endsWith("/jwks")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(extJsonStringify({ keys: [publicJwk] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => oidcServer.listen(0, "127.0.0.1", r));
  issuerUrl = `http://127.0.0.1:${(oidcServer.address() as AddressInfo).port}/issuer`;

  const CFG: AuthConfig = {
    mode: AuthMode.STANDALONE,
    roles_path: "roles",
    oidc: { issuer_url: issuerUrl },
    gateway: { secret: "test-secret", secret_header_name: "x-client-shield-secret", headers: {} },
    enable_email_verification_check: false,
    enable_webauthn: false,
    passkey_required: false,
    enable_mfa: false,
  };
  initAuthConfig({ load: async () => CFG });
  await loadAuthConfig();

  edgeServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    void handler(req, res, url).then((handled) => {
      if (!handled) res.writeHead(404).end();
    }).catch((e) => { res.writeHead(500).end(String(e)); });
  });
  await new Promise<void>((r) => edgeServer.listen(0, "127.0.0.1", r));
  edgeBase = `http://127.0.0.1:${(edgeServer.address() as AddressInfo).port}`;
});

afterAll(() => { oidcServer.close(); edgeServer.close(); });

function edgeRouter() {
  return makeRpcRouter(
    [{
      method: "POST",
      path: "/api/v1/entities/test_item/:uuid/presence",
      auth: "user",
      permissions: ["test.read"],
      handler: async ({ user }) => ({ actor: user?.id ?? null }),
    }],
    { authPorts: () => PORTS },
  );
}

describe("edge-auth — factory auth:user with authPorts wired (STANDALONE edge)", () => {
  it("cookie-only session request authenticates — the browser shape", async () => {
    handler = edgeRouter();
    const token = await mintToken(privateKey, issuerUrl);
    const res = await fetch(`${edgeBase}/api/v1/entities/test_item/u-1/presence`, {
      method: "POST",
      headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.actor).toBe(USER_UUID);
  });

  it("no cookie and no bearer → 401 AUTH_TOKEN_MISSING — proof of the real chain", async () => {
    handler = edgeRouter();
    const res = await fetch(`${edgeBase}/api/v1/entities/test_item/u-1/presence`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.internal_code).toBe("AUTH_TOKEN_MISSING");
  });

  it("bearer header wins — cookie never shadows an explicit credential", async () => {
    handler = edgeRouter();
    const token = await mintToken(privateKey, issuerUrl);
    const res = await fetch(`${edgeBase}/api/v1/entities/test_item/u-1/presence`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        cookie: "access_token=forged-garbage",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(200);
  });

  it("forged cookie token → 401 AUTH_TOKEN_INVALID — never a user", async () => {
    handler = edgeRouter();
    const res = await fetch(`${edgeBase}/api/v1/entities/test_item/u-1/presence`, {
      method: "POST",
      headers: { cookie: "access_token=forged-garbage", "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.internal_code).toBe("AUTH_TOKEN_INVALID");
  });
});

describe("edge-auth — microservice shape unchanged (no authPorts wired)", () => {
  it("cookie-only request stays AUTH_USER_CONTEXT_MISSING — anti-spoofing untouched", async () => {
    handler = makeRpcRouter([{
      method: "POST",
      path: "/api/v1/entities/test_item/:uuid/presence",
      auth: "user",
      permissions: ["test.read"],
      handler: async () => ({ ok: true }),
    }]);
    const token = await mintToken(privateKey, issuerUrl);
    const res = await fetch(`${edgeBase}/api/v1/entities/test_item/u-1/presence`, {
      method: "POST",
      headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
    const body = await res.text().then((t) => extJsonParse<any>(t));
    expect(body.internal_code).toBe("AUTH_USER_CONTEXT_MISSING");
  });
});
