import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID, createHash } from "node:crypto";
import { createClient } from "redis";
import { makeRpcRouter, type RouteHandler, type RpcRoute } from "../rpc-router.js";
import { createRedisClient, closeRedisClient } from "../../cache/redis-client.js";
import { setSharedConfig, type SharedConfig } from "../../config/shared-config.js";
import { initAuthConfig, loadAuthConfig } from "../../auth/auth-config-cache.js";
import { serializeAuthUserToHeaders } from "../../auth/auth-user-serializer.js";
import { AuthMode, type AuthConfig, type AuthUser } from "../../auth/types.js";
import type { ApiKeyPort, ApiKeyRecord } from "../../auth/ports/api-key-port.js";
import { extJsonStringify, extJsonParse } from "../../json/ext-json.js";
import { logger } from "../../lifecycle/logger.js";

/**
 * traffic-surface2 — RED spec for the Surface-2 activation slice (arch-security-
 * detection-alerting-breach-response task 20). End-user contracts:
 *
 *   1. authed routes consume a class-global per-user budget — over budget in
 *      enforce mode the caller reads 429 rate_limited + Retry-After
 *   2. DIFFERENT routes consume the SAME user budget (cross-route exfiltration
 *      cannot multiply the budget by spreading across entities)
 *   3. shadow mode (enforce=false): over-threshold requests PASS but a
 *      rate_limit_would_block security event is emitted
 *   4. the same traffic with enforce=true produces 429 — the bool is the switch
 *   5. users are independent — user A limited never affects user B
 *   6. api_key routes consume per-key; system keys bypass consumption entirely
 *   7. webhook class: construction-legal user_key extractor, pre-auth consume
 *      with its own config rows (user+ip dual bucket like auth-public)
 *   8. no escalation on authed: repeated limit hits always cost the same fixed
 *      block duration — retry_after never grows across windows
 *   9. route override (traffic.limit_key): the route consumes an additional
 *      pattern-keyed bucket with its own config numbers; missing override rows
 *      degrade to class-budget-only with a visible security event
 *  10. success never refunds the authed budget (reward is auth-public-only)
 *  11. missing authed config rows fail OPEN class-scoped — the request passes,
 *      a security event is emitted, and auth-public keeps working untouched
 *  12. exemption unchanged: exempt routes never consume anything
 *
 * Live proof against real Redis, same doctrine as traffic-rate-limit.spec.ts.
 */

const REDIS_URL = process.env.REDIS_URL ?? "redis://redis:6379";

async function probeRedis(): Promise<boolean> {
  try {
    const probe = createClient({ url: REDIS_URL, socket: { connectTimeout: 1500, reconnectStrategy: false } });
    probe.on("error", () => {});
    await Promise.race([
      (async () => { await probe.connect(); await probe.ping(); await probe.quit().catch(() => probe.disconnect()); })(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("probe-timeout")), 3000)),
    ]);
    return true;
  } catch {
    return false;
  }
}
const REDIS_UP = await probeRedis();
const RUN = randomUUID();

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

let server: Server;
let base: string;
let handler: RouteHandler = async () => false;
let routeSeq = 0;

function routePath(label: string): string {
  routeSeq += 1;
  return `/s2-spec/${RUN}/${label}-${routeSeq}`;
}

function s2Config(overrides: Record<string, unknown> = {}): SharedConfig {
  return {
    redis_url: REDIS_URL,
    security_rate_limit_auth_public_user_points: 100,
    security_rate_limit_auth_public_user_duration_sec: 30,
    security_rate_limit_auth_public_user_block_sec: 2,
    security_rate_limit_auth_public_ip_points: 100,
    security_rate_limit_auth_public_ip_duration_sec: 30,
    security_rate_limit_ip_escalation_steps_sec: [1, 2],
    security_rate_limit_ip_escalation_reset_sec: 2,
    security_rate_limit_behind_reverse_proxy: false,
    security_rate_limit_trusted_proxies: "",
    security_rate_limit_authed_user_points: 3,
    security_rate_limit_authed_user_duration_sec: 30,
    security_rate_limit_authed_user_block_sec: 2,
    security_rate_limit_authed_enforce: true,
    security_rate_limit_internal_key_points: 3,
    security_rate_limit_internal_key_duration_sec: 30,
    security_rate_limit_internal_key_block_sec: 2,
    security_rate_limit_internal_enforce: true,
    security_rate_limit_webhook_user_points: 2,
    security_rate_limit_webhook_user_duration_sec: 30,
    security_rate_limit_webhook_user_block_sec: 2,
    security_rate_limit_webhook_ip_points: 100,
    security_rate_limit_webhook_ip_duration_sec: 30,
    security_rate_limit_webhook_enforce: true,
    ...overrides,
  } as SharedConfig;
}

function userHeadersFor(uuid: string, perms: string[] = ["test.read"]): Record<string, string> {
  const user: AuthUser = {
    id: uuid,
    idp_code: `idp/${uuid}`,
    email: null,
    name: null,
    roles: [],
    permissions: new Set(perms),
    isAdmin: false,
    isSystem: false,
    idp_org: null,
    idp_username: null,
  };
  return serializeAuthUserToHeaders(user, CFG) as Record<string, string>;
}

function apiKeyRecord(uuid: string, isSystem: boolean): ApiKeyRecord {
  return { uuid, name: `key-${uuid}`, permissions: ["test.read"], is_system: isSystem, is_active: true, expires_at: null };
}

function apiKeyPortWith(records: ApiKeyRecord[]): ApiKeyPort {
  return {
    findByHash: async (hash: string) => {
      for (const record of records) {
        if (createHash("sha256").update(`pbk_raw-${record.uuid}`).digest("hex") === hash) return record;
      }
      return null;
    },
  };
}

function apiKeyHeaders(record: ApiKeyRecord): Record<string, string> {
  return { authorization: `Bearer pbk_raw-${record.uuid}` };
}

const okHandler = async () => ({ ok: true });

function userRoute(path: string): RpcRoute {
  return { method: "GET", path, permissions: ["test.read"], handler: okHandler };
}

function apiKeyRoute(path: string): RpcRoute {
  return { method: "GET", path, auth: "api_key", permissions: ["test.read"], handler: okHandler };
}

function webhookRoute(path: string): RpcRoute {
  return {
    method: "POST",
    path,
    auth: "public",
    body: (raw) => raw,
    traffic: {
      class: "webhook",
      user_key: (ctx) => {
        const body = ctx.body;
        if (body && typeof body === "object" && typeof (body as { source?: unknown }).source === "string") {
          return (body as { source: string }).source;
        }
        return null;
      },
    },
    handler: okHandler,
  };
}

async function install(routes: RpcRoute[], deps: Parameters<typeof makeRpcRouter>[1] = {}) {
  handler = makeRpcRouter(routes, deps);
}

async function get(path: string, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, { headers });
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: extJsonStringify(body),
  });
}

function retryAfter(res: Response): number {
  const raw = res.headers.get("retry-after");
  expect(raw).not.toBeNull();
  return Number(raw);
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

beforeAll(async () => {
  if (!REDIS_UP) return;
  initAuthConfig({ load: async () => CFG });
  await loadAuthConfig();
  await createRedisClient(REDIS_URL);
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://s2-spec.local");
    void handler(req, res, url).then((handled) => {
      if (!handled) res.writeHead(404).end();
    }).catch((error) => {
      res.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  if (!REDIS_UP) return;
  setSharedConfig(s2Config());
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!REDIS_UP) return;
  server.close();
  await closeRedisClient();
});

describe.skipIf(!REDIS_UP)("S2-A RED — Surface-2 authed/internal/webhook enforcement", () => {
  it("1. authed route over budget in enforce mode answers 429 rate_limited + Retry-After", async () => {
    const path = routePath("authed-enforce");
    await install([userRoute(path)]);
    const headers = userHeadersFor(`user-one-${RUN}`);

    expect((await get(path, headers)).status).toBe(200);
    expect((await get(path, headers)).status).toBe(200);
    expect((await get(path, headers)).status).toBe(200);
    const limited = await get(path, headers);

    expect(limited.status).toBe(429);
    expect(retryAfter(limited)).toBeGreaterThan(0);
    const body = extJsonParse<{ internal_code?: string }>(await limited.text());
    expect(body.internal_code).toBe("rate_limited");
  });

  it("2. different routes consume the SAME class-global user budget", async () => {
    const pathA = routePath("global-a");
    const pathB = routePath("global-b");
    await install([userRoute(pathA), userRoute(pathB)]);
    const headers = userHeadersFor(`user-global-${RUN}`);

    expect((await get(pathA, headers)).status).toBe(200);
    expect((await get(pathB, headers)).status).toBe(200);
    expect((await get(pathA, headers)).status).toBe(200);
    const limitedOnB = await get(pathB, headers);

    expect(limitedOnB.status).toBe(429);
  });

  it("3. shadow mode passes over-threshold requests and emits rate_limit_would_block", async () => {
    setSharedConfig(s2Config({ security_rate_limit_authed_enforce: false }));
    const path = routePath("shadow-pass");
    await install([userRoute(path)]);
    const headers = userHeadersFor(`user-shadow-${RUN}`);
    const warn = vi.spyOn(logger, "warn");

    for (let i = 0; i < 5; i += 1) {
      const res = await get(path, headers);
      expect(res.status).toBe(200);
    }

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("would"),
      expect.objectContaining({ security_event: "rate_limit_would_block", traffic_class: "authed" }),
    );
  });

  it("4. the same traffic with enforce=true produces 429 — the bool is the only difference", async () => {
    const path = routePath("flip");
    await install([userRoute(path)]);
    const headers = userHeadersFor(`user-flip-${RUN}`);

    setSharedConfig(s2Config({ security_rate_limit_authed_enforce: false }));
    for (let i = 0; i < 5; i += 1) {
      expect((await get(path, headers)).status).toBe(200);
    }

    setSharedConfig(s2Config({ security_rate_limit_authed_enforce: true }));
    const limited = await get(path, headers);
    expect(limited.status).toBe(429);
  });

  it("5. users are independent — user A limited never affects user B", async () => {
    const path = routePath("independence");
    await install([userRoute(path)]);
    const headersA = userHeadersFor(`user-ind-a-${RUN}`);
    const headersB = userHeadersFor(`user-ind-b-${RUN}`);

    for (let i = 0; i < 4; i += 1) await get(path, headersA);
    const limitedA = await get(path, headersA);
    const firstB = await get(path, headersB);

    expect(limitedA.status).toBe(429);
    expect(firstB.status).toBe(200);
  });

  it("6. api_key routes consume per-key; system keys never consume", async () => {
    const path = routePath("internal");
    const normalKey = apiKeyRecord(`key-normal-${RUN}`, false);
    const systemKey = apiKeyRecord(`key-system-${RUN}`, true);
    await install([apiKeyRoute(path)], { apiKeyPort: apiKeyPortWith([normalKey, systemKey]) });

    const normalHeaders = apiKeyHeaders(normalKey);
    expect((await get(path, normalHeaders)).status).toBe(200);
    expect((await get(path, normalHeaders)).status).toBe(200);
    expect((await get(path, normalHeaders)).status).toBe(200);
    const limited = await get(path, normalHeaders);
    expect(limited.status).toBe(429);

    const systemHeaders = apiKeyHeaders(systemKey);
    for (let i = 0; i < 8; i += 1) {
      expect((await get(path, systemHeaders)).status).toBe(200);
    }
  });

  it("7. webhook class consumes pre-auth with its own rows, keyed by source extractor", async () => {
    const path = routePath("webhook");
    await install([webhookRoute(path)]);
    const source = `source-${RUN}`;

    expect((await postJson(path, { source })).status).toBe(200);
    expect((await postJson(path, { source })).status).toBe(200);
    const limited = await postJson(path, { source });

    expect(limited.status).toBe(429);
    const body = extJsonParse<{ internal_code?: string }>(await limited.text());
    expect(body.internal_code).toBe("rate_limited");
  });

  it("8. authed hits never escalate — retry_after is the fixed block across windows", async () => {
    setSharedConfig(s2Config({ security_rate_limit_authed_user_block_sec: 1 }));
    const path = routePath("no-escalation");
    await install([userRoute(path)]);
    const headers = userHeadersFor(`user-noesc-${RUN}`);

    for (let i = 0; i < 4; i += 1) await get(path, headers);
    const firstLimited = await get(path, headers);
    expect(firstLimited.status).toBe(429);
    const firstRetry = retryAfter(firstLimited);

    await sleepMs(2100);
    for (let i = 0; i < 4; i += 1) await get(path, headers);
    const secondLimited = await get(path, headers);
    expect(secondLimited.status).toBe(429);
    const secondRetry = retryAfter(secondLimited);

    expect(secondRetry).toBeLessThanOrEqual(firstRetry + 1);
    expect(secondRetry).toBeLessThanOrEqual(2);
  });

  it("9. route override consumes an additional pattern-keyed budget with its own numbers", async () => {
    setSharedConfig(s2Config({
      security_rate_limit_authed_user_points: 100,
      security_rate_limit_route_export_points: 2,
      security_rate_limit_route_export_duration_sec: 30,
      security_rate_limit_route_export_block_sec: 2,
    }));
    const path = routePath("override");
    const route: RpcRoute = { ...userRoute(path), traffic: { limit_key: "export" } };
    await install([route]);
    const headers = userHeadersFor(`user-override-${RUN}`);

    expect((await get(path, headers)).status).toBe(200);
    expect((await get(path, headers)).status).toBe(200);
    const limited = await get(path, headers);

    expect(limited.status).toBe(429);
  });

  it("9b. missing override rows degrade to class-budget-only with a visible security event", async () => {
    setSharedConfig(s2Config({ security_rate_limit_authed_user_points: 100 }));
    const path = routePath("override-missing");
    const route: RpcRoute = { ...userRoute(path), traffic: { limit_key: "never_seeded" } };
    await install([route]);
    const headers = userHeadersFor(`user-ovmiss-${RUN}`);
    const warn = vi.spyOn(logger, "warn");

    for (let i = 0; i < 10; i += 1) {
      expect((await get(path, headers)).status).toBe(200);
    }

    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ security_event: "rate_limit_route_config_missing", limit_key: "never_seeded" }),
    );
  });

  it("10. success never refunds the authed budget — reward is auth-public only", async () => {
    setSharedConfig(s2Config({ security_rate_limit_authed_user_points: 3 }));
    const path = routePath("no-reward");
    await install([userRoute(path)]);
    const headers = userHeadersFor(`user-noreward-${RUN}`);

    for (let round = 0; round < 2; round += 1) {
      expect((await get(path, headers)).status).toBe(200);
      expect((await get(path, headers)).status).toBe(200);
      expect((await get(path, headers)).status).toBe(200);
      const limited = await get(path, headers);
      expect(limited.status).toBe(429);
      if (round === 0) await sleepMs(2100);
    }
  });

  it("11. missing authed rows fail open class-scoped — auth-public untouched", async () => {
    const bare = s2Config() as Record<string, unknown>;
    delete bare.security_rate_limit_authed_user_points;
    delete bare.security_rate_limit_authed_user_duration_sec;
    delete bare.security_rate_limit_authed_user_block_sec;
    delete bare.security_rate_limit_authed_enforce;
    setSharedConfig(bare as SharedConfig);
    const path = routePath("missing-rows");
    await install([userRoute(path)]);
    const headers = userHeadersFor(`user-missing-${RUN}`);
    const warn = vi.spyOn(logger, "warn");

    for (let i = 0; i < 10; i += 1) {
      expect((await get(path, headers)).status).toBe(200);
    }

    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ security_event: "rate_limit_config_unavailable", traffic_class: "authed" }),
    );
  });

  it("12. exempt routes never consume — unlimited by construction", async () => {
    const path = routePath("exempt");
    const route: RpcRoute = {
      method: "GET",
      path,
      auth: "public",
      traffic: { class: "exempt", exempt_reason: "spec probe" },
      handler: okHandler,
    };
    await install([route]);

    for (let i = 0; i < 12; i += 1) {
      expect((await get(path)).status).toBe(200);
    }
  });
});
