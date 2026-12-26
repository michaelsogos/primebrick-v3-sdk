import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { makeRpcRouter, type RouteHandler, type RpcRoute } from "../rpc-router.js";
import { makeRedisTrafficPort } from "../traffic/rate-limit.js";
import { createRedisClient, closeRedisClient } from "../../cache/redis-client.js";
import { setSharedConfig, type SharedConfig } from "../../config/shared-config.js";
import { initAuthConfig, loadAuthConfig } from "../../auth/auth-config-cache.js";
import { AuthMode, type AuthConfig } from "../../auth/types.js";
import { extJsonStringify, extJsonParse } from "../../json/ext-json.js";
import { logger } from "../../lifecycle/logger.js";

// Docker-native addressing: inside the buildbox the loopback is the container
// itself, never the infra — the canonical alias is what the BE itself uses.
const REDIS_URL = process.env.REDIS_URL ?? "redis://redis:6379";

/** Module-scope liveness probe — one real TCP roundtrip against redis. Runs
 *  once at file load; the answer gates every describe via skipIf — the spec
 *  is a live proof, not a unit test, and the skip count stays visible. */
async function probeRedis(): Promise<boolean> {
  try {
    // reconnectStrategy:false is load-bearing: the redis client otherwise
    // retries forever and connect() never settles — the probe itself would
    // hang the whole file in exactly the scenario it exists to detect.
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
let ipSeq = 0;

function routePath(label: string): string {
  routeSeq += 1;
  return `/traffic-spec/${RUN}/${label}-${routeSeq}`;
}

function nextIp(): string {
  ipSeq += 1;
  return `10.240.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
}

function trafficConfig(overrides: Partial<SharedConfig> = {}): SharedConfig {
  return {
    redis_url: REDIS_URL,
    security_rate_limit_auth_public_user_points: 2,
    security_rate_limit_auth_public_user_duration_sec: 30,
    security_rate_limit_auth_public_user_block_sec: 2,
    security_rate_limit_auth_public_ip_points: 2,
    security_rate_limit_auth_public_ip_duration_sec: 30,
    security_rate_limit_ip_escalation_steps_sec: [1, 2],
    security_rate_limit_ip_escalation_reset_sec: 2,
    security_rate_limit_behind_reverse_proxy: true,
    security_rate_limit_trusted_proxies: "127.0.0.1",
    ...overrides,
  };
}

function userKeyFromBody(ctx: { body: unknown }): string | null {
  const body = ctx.body;
  if (body && typeof body === "object" && typeof (body as { email?: unknown }).email === "string") {
    return (body as { email: string }).email;
  }
  return null;
}

function publicCredentialRoute(path: string, handlerFn?: RpcRoute["handler"]): RpcRoute {
  return {
    method: "POST",
    path,
    auth: "public",
    body: (raw) => raw,
    traffic: { class: "auth-public", user_key: userKeyFromBody },
    handler: handlerFn ?? (async () => ({ ok: true })),
  };
}

async function install(routes: RpcRoute[], deps: Parameters<typeof makeRpcRouter>[1] = {}) {
  handler = makeRpcRouter(routes, deps);
}

async function post(path: string, body: unknown, xff?: string, cookie?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (xff) headers["x-forwarded-for"] = xff;
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : extJsonStringify(body),
  });
}

async function get(path: string, xff?: string) {
  const headers: Record<string, string> = {};
  if (xff) headers["x-forwarded-for"] = xff;
  return fetch(`${base}${path}`, { headers });
}

async function failHandler({ res }: Parameters<RpcRoute["handler"]>[0]) {
  res.writeHead(401, { "content-type": "application/json" });
  res.end(extJsonStringify({ error: true }));
}

function retryAfter(res: Response): number {
  const raw = res.headers.get("retry-after");
  expect(raw).not.toBeNull();
  return Number(raw);
}

async function responseBodyText(res: Response): Promise<string> {
  return res.text();
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

beforeAll(async () => {
  if (!REDIS_UP) return; // file-level hooks live outside the describe skip — same gate
  initAuthConfig({ load: async () => CFG });
  await loadAuthConfig();
  await createRedisClient(REDIS_URL);
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://traffic-spec.local");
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
  setSharedConfig(trafficConfig());
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!REDIS_UP) return;
  server.close();
  await closeRedisClient();
});

describe.skipIf(!REDIS_UP)("S1 RED — auth-public traffic rate limiting", () => {
  it("1. below-threshold failed auth-public requests reach the handler and are not rate limited", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 3,
      security_rate_limit_auth_public_ip_points: 20,
    }));
    const path = routePath("below-threshold");
    await install([publicCredentialRoute(path, failHandler)]);
    const email = `below-${RUN}@example.test`;
    const ip = nextIp();

    const first = await post(path, { email }, ip);
    const second = await post(path, { email }, ip);

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(first.headers.get("retry-after")).toBeNull();
    expect(second.headers.get("retry-after")).toBeNull();
  });

  it("2. the account bucket is shared by the same user_key across different IPs", async () => {
    setSharedConfig(trafficConfig({ security_rate_limit_auth_public_ip_points: 20 }));
    const path = routePath("account-across-ips");
    await install([publicCredentialRoute(path, failHandler)]);
    const email = `account-${RUN}@example.test`;

    expect((await post(path, { email }, nextIp())).status).toBe(401);
    expect((await post(path, { email }, nextIp())).status).toBe(401);
    const limited = await post(path, { email }, nextIp());

    expect(limited.status).toBe(429);
    expect(retryAfter(limited)).toBeGreaterThan(0);
    expect(retryAfter(limited)).toBe(2);
    const body = extJsonParse<{ internal_code?: string }>(await limited.text());
    expect(body.internal_code).toBe("rate_limited");
  });

  it("3. account-bucket and IP-bucket 429 bodies are byte-identical — no oracle", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 1,
      security_rate_limit_auth_public_ip_points: 1,
      security_rate_limit_auth_public_user_block_sec: 2,
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const path = routePath("no-oracle");
    await install([publicCredentialRoute(path, failHandler)]);
    const accountEmail = `oracle-a-${RUN}@example.test`;
    const firstIpEmail = `oracle-i-${RUN}@example.test`;
    const secondIpEmail = `oracle-j-${RUN}@example.test`;
    const ip = nextIp();

    await post(path, { email: accountEmail }, nextIp());
    const accountLimited = await post(path, { email: accountEmail }, nextIp());
    await post(path, { email: firstIpEmail }, ip);
    const ipLimited = await post(path, { email: secondIpEmail }, ip);

    expect(accountLimited.status).toBe(429);
    expect(ipLimited.status).toBe(429);
    expect(await responseBodyText(accountLimited)).toBe(await responseBodyText(ipLimited));
  });

  it("4. the IP bucket applies the first escalation block after the threshold", async () => {
    const path = routePath("ip-first-block");
    await install([publicCredentialRoute(path)]);
    const ip = nextIp();

    expect((await post(path, { email: `ip-first-a-${RUN}@example.test` }, ip)).status).toBe(200);
    expect((await post(path, { email: `ip-first-b-${RUN}@example.test` }, ip)).status).toBe(200);
    const limited = await post(path, { email: `ip-first-c-${RUN}@example.test` }, ip);

    expect(limited.status).toBe(429);
    expect(retryAfter(limited)).toBe(1);
  });

  it("5. IP escalation progresses, caps at the last ladder step, and blocked attempts do not extend the block", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_ip_escalation_steps_sec: [1, 2],
      security_rate_limit_ip_escalation_reset_sec: 30,
    }));
    const path = routePath("ip-escalation");
    await install([publicCredentialRoute(path)]);
    const ip = nextIp();
    const email = `ip-ladder-${RUN}@example.test`;

    const burst = async () => {
      expect((await post(path, { email }, ip)).status).toBe(200);
      expect((await post(path, { email }, ip)).status).toBe(200);
      return post(path, { email }, ip);
    };

    const first = await burst();
    expect(first.status).toBe(429);
    expect(retryAfter(first)).toBe(1);
    const duringFirst = await post(path, { email }, ip);
    expect(duringFirst.status).toBe(429);
    expect(retryAfter(duringFirst)).toBeLessThanOrEqual(1);

    await sleepMs(1_150);
    const second = await burst();
    expect(second.status).toBe(429);
    expect(retryAfter(second)).toBe(2);

    await sleepMs(2_150);
    const capped = await burst();
    expect(capped.status).toBe(429);
    expect(retryAfter(capped)).toBe(2);
  }, 15_000);

  it("6. penalty level resets after the configured inactivity window", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_ip_escalation_steps_sec: [1, 2],
      security_rate_limit_ip_escalation_reset_sec: 1,
    }));
    const path = routePath("ip-reset");
    await install([publicCredentialRoute(path)]);
    const ip = nextIp();
    const email = `ip-reset-${RUN}@example.test`;

    const burst = async () => {
      await post(path, { email }, ip);
      await post(path, { email }, ip);
      return post(path, { email }, ip);
    };

    expect(retryAfter(await burst())).toBe(1);
    await sleepMs(2_200);
    expect(retryAfter(await burst())).toBe(1);
  }, 12_000);

  it("7. a 2xx response resets only the account bucket, never the IP bucket", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 5,
      security_rate_limit_auth_public_ip_points: 10,
      security_rate_limit_auth_public_user_block_sec: 2,
      security_rate_limit_ip_escalation_steps_sec: [5],
    }));
    const path = routePath("reward");
    let failNext = false;
    await install([publicCredentialRoute(path, async (ctx) => {
      if (failNext) return failHandler(ctx);
      return { ok: true };
    })]);
    const ip = nextIp();
    const email = `reward-${RUN}@example.test`;

    failNext = true;
    for (let i = 0; i < 4; i += 1) {
      expect((await post(path, { email }, ip)).status).toBe(401);
    }
    failNext = false;
    expect((await post(path, { email }, ip)).status).toBe(200);
    failNext = true;
    for (let i = 0; i < 5; i += 1) {
      expect((await post(path, { email }, ip)).status).toBe(401);
    }
    const limited = await post(path, { email }, ip);
    expect(limited.status).toBe(429);
    expect(retryAfter(limited)).toBe(5);
  });

  it("8. Redis failure fails open and emits a structured security_event", async () => {
    const path = routePath("fail-open");
    const broken = createClient({ url: REDIS_URL });
    await broken.connect();
    broken.disconnect();
    const warn = vi.spyOn(logger, "warn");
    await install([publicCredentialRoute(path)], { trafficPort: makeRedisTrafficPort({ client: broken }) });

    const res = await post(path, { email: `fail-open-${RUN}@example.test` }, nextIp());

    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ security_event: "rate_limit_store_unavailable" }),
    );
  });

  it("9. construction rejects invalid traffic declarations and accepts explicit ip_only/exempt declarations", () => {
    const baseRoute = {
      method: "POST" as const,
      path: routePath("construction"),
      auth: "public" as const,
      handler: async () => ({}),
    };
    expect(() => makeRpcRouter([baseRoute])).toThrow(/user_key|ip_only/);
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "auth-public" } }])).toThrow(/user_key|ip_only/);
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "auth-public", ip_only: true } }])).not.toThrow();
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "exempt" } }])).toThrow(/exempt_reason/);
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "exempt", exempt_reason: "health probe" } }])).not.toThrow();
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "authed", user_key: userKeyFromBody } }])).toThrow(/user_key/);
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "bogus" as never } }])).toThrow(/traffic class/);
    // webhook is a pre-auth class: user_key/ip_only legal by the same honesty
    // rules as auth-public — body-capable routes must declare one explicitly.
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "webhook" } }])).toThrow(/user_key|ip_only/);
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "webhook", user_key: userKeyFromBody } }])).not.toThrow();
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "webhook", ip_only: true } }])).not.toThrow();
    // limit_key — legal on consuming classes with a slug shape, never on exempt.
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "auth-public", ip_only: true, limit_key: "export" } }])).not.toThrow();
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "auth-public", ip_only: true, limit_key: "Bad Key!" } }])).toThrow(/limit_key/);
    expect(() => makeRpcRouter([{ ...baseRoute, traffic: { class: "exempt", exempt_reason: "probe", limit_key: "export" } }])).toThrow(/exempt/);
  });

  it("10. classes derive from auth by default; pre-auth classes enforce pre-auth, post-auth never consume unauthenticated", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_ip_escalation_steps_sec: [1],
      security_rate_limit_webhook_user_points: 100,
      security_rate_limit_webhook_user_duration_sec: 30,
      security_rate_limit_webhook_user_block_sec: 2,
      security_rate_limit_webhook_ip_points: 2,
      security_rate_limit_webhook_ip_duration_sec: 30,
      security_rate_limit_webhook_enforce: true,
    }));
    const publicPath = routePath("derived-public");
    const authedPath = routePath("derived-authed");
    const internalPath = routePath("derived-internal");
    const webhookPath = routePath("derived-webhook");
    const warn = vi.spyOn(logger, "warn");
    await install([
      { method: "GET", path: publicPath, auth: "public", handler: async () => ({ ok: true }) },
      { method: "POST", path: authedPath, permissions: ["traffic.test"], body: (raw) => raw, handler: async () => ({ ok: true }) },
      { method: "POST", path: internalPath, auth: "api_key", permissions: ["traffic.test"], body: (raw) => raw, handler: async () => ({ ok: true }) },
      { method: "POST", path: webhookPath, auth: "public", traffic: { class: "webhook", ip_only: true }, body: (raw) => raw, handler: async () => ({ ok: true }) },
    ], {
      apiKeyPort: { async findByHash() { return null; } },
    });

    // Surface-2 is live: the Phase-1 deferral warning must NOT exist anymore.
    expect(warn).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ security_event: "rate_limit_class_enforcement_deferred" }),
    );

    const ip = nextIp();
    expect((await get(publicPath, ip)).status).toBe(200);
    expect((await get(publicPath, ip)).status).toBe(200);
    expect((await get(publicPath, ip)).status).toBe(429);

    // Unauthenticated spam on post-auth surfaces never reaches the consume —
    // 401s are volumetrics for the infrastructure layer, not user budgets.
    const authedStatuses = [];
    for (let i = 0; i < 5; i += 1) {
      authedStatuses.push((await post(authedPath, { email: `authed-${RUN}@example.test` }, ip)).status);
    }
    expect(authedStatuses).toEqual([401, 401, 401, 401, 401]);

    const internalStatuses = [];
    for (let i = 0; i < 5; i += 1) {
      internalStatuses.push((await post(internalPath, { email: `internal-${RUN}@example.test` }, ip)).status);
    }
    expect(internalStatuses).toEqual([401, 401, 401, 401, 401]);

    // webhook consumes pre-auth with its own rows — ip_only keying here.
    const webhookIp = nextIp();
    expect((await post(webhookPath, { email: `webhook-${RUN}@example.test` }, webhookIp)).status).toBe(200);
    expect((await post(webhookPath, { email: `webhook-${RUN}@example.test` }, webhookIp)).status).toBe(200);
    expect((await post(webhookPath, { email: `webhook-${RUN}@example.test` }, webhookIp)).status).toBe(429);
  });

  it("11. DN3 ignores XFF unless behind_reverse_proxy is true and the socket IP is trusted", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_behind_reverse_proxy: false,
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const path = routePath("dn3-ignore-xff");
    await install([publicCredentialRoute(path)]);
    const email = `dn3-ignore-${RUN}@example.test`;

    expect((await post(path, { email }, nextIp())).status).toBe(200);
    expect((await post(path, { email }, nextIp())).status).toBe(200);
    const limited = await post(path, { email }, nextIp());
    expect(limited.status).toBe(429);
  });

  it("11b. DN3 ignores XFF when behind_reverse_proxy is true but the socket IP is not trusted", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_behind_reverse_proxy: true,
      security_rate_limit_trusted_proxies: "192.0.2.1",
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const path = routePath("dn3-untrusted-socket");
    await install([publicCredentialRoute(path)]);
    const email = `dn3-untrusted-${RUN}@example.test`;

    expect((await post(path, { email }, nextIp())).status).toBe(200);
    expect((await post(path, { email }, nextIp())).status).toBe(200);
    expect((await post(path, { email }, nextIp())).status).toBe(429);
  });

  it("12. DN3 trusts only the rightmost XFF entry when the socket IP is in the whitelist", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_trusted_proxies: "127.0.0.1/32",
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const path = routePath("dn3-rightmost");
    await install([publicCredentialRoute(path)]);
    const victim = nextIp();
    const other = nextIp();
    const email = `dn3-rightmost-${RUN}@example.test`;
    const chainA = `198.51.100.10, ${victim}`;
    const chainB = `203.0.113.10, ${victim}`;

    expect((await post(path, { email }, chainA)).status).toBe(200);
    expect((await post(path, { email }, chainA)).status).toBe(200);
    expect((await post(path, { email }, chainB)).status).toBe(429);
    expect((await post(path, { email }, `${chainA}, ${other}`)).status).toBe(200);
  });

  it("13. malformed credential bodies fall back to IP-only counting and still reach body validation", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const path = routePath("malformed-body");
    await install([publicCredentialRoute(path)]);
    const ip = nextIp();

    expect((await post(path, "not-json", ip)).status).toBe(400);
    expect((await post(path, "not-json", ip)).status).toBe(400);
    const limited = await post(path, "not-json", ip);
    expect(limited.status).toBe(429);
  });

  it("13b. a throwing user_key extractor cannot bypass IP-only counting", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const path = routePath("extractor-throws");
    const warn = vi.spyOn(logger, "warn");
    await install([{
      method: "POST",
      path,
      auth: "public",
      body: (raw) => raw,
      traffic: { class: "auth-public", user_key: () => { throw new Error("extractor bug"); } },
      handler: async () => ({ ok: true }),
    }]);
    const ip = nextIp();

    expect((await post(path, { email: `extractor-${RUN}@example.test` }, ip)).status).toBe(200);
    expect((await post(path, { email: `extractor-${RUN}@example.test` }, ip)).status).toBe(200);
    expect((await post(path, { email: `extractor-${RUN}@example.test` }, ip)).status).toBe(429);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ security_event: "rate_limit_user_key_extractor_error" }),
    );
  });

  it("14. traffic thresholds hot-reload from SharedConfig without router reconstruction", async () => {
    const path = routePath("hot-reload");
    await install([publicCredentialRoute(path, failHandler)]);
    const ip = nextIp();
    const email = `hot-${RUN}@example.test`;

    expect((await post(path, { email }, ip)).status).toBe(401);
    expect((await post(path, { email }, ip)).status).toBe(401);
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 4,
      security_rate_limit_auth_public_ip_points: 20,
    }));
    const afterReload = await post(path, { email }, ip);

    expect(afterReload.status).toBe(401);
  });

  it("15. invalid trusted-proxy config ignores XFF and emits rate_limit_proxy_config_invalid", async () => {
    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_trusted_proxies: "not-an-ip",
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const path = routePath("proxy-invalid");
    await install([publicCredentialRoute(path)]);
    const warn = vi.spyOn(logger, "warn");
    const email = `proxy-invalid-${RUN}@example.test`;

    expect((await post(path, { email }, nextIp())).status).toBe(200);
    expect((await post(path, { email }, nextIp())).status).toBe(200);
    expect((await post(path, { email }, nextIp())).status).toBe(429);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ security_event: "rate_limit_proxy_config_invalid" }),
    );

    setSharedConfig(trafficConfig({
      security_rate_limit_auth_public_user_points: 20,
      security_rate_limit_auth_public_ip_points: 2,
      security_rate_limit_trusted_proxies: "",
      security_rate_limit_ip_escalation_steps_sec: [1],
    }));
    const emptyPath = routePath("proxy-empty");
    await install([publicCredentialRoute(emptyPath)]);
    expect((await post(emptyPath, { email }, nextIp())).status).toBe(200);
    expect((await post(emptyPath, { email }, nextIp())).status).toBe(200);
    expect((await post(emptyPath, { email }, nextIp())).status).toBe(429);
  });

  it("14. the extractor receives the full ctx — body, headers, cookies, query, params", async () => {
    setSharedConfig(trafficConfig({ security_rate_limit_auth_public_user_points: 20, security_rate_limit_auth_public_ip_points: 20 }));
    const base0 = routePath("ctx");
    const path = base0 + "/item/:item_id";
    let seen: unknown = null;
    await install([{
      method: "POST",
      path,
      auth: "public",
      body: (raw) => raw,
      traffic: { class: "auth-public", user_key: (ctx) => { seen = ctx; return "probe"; } },
      handler: async () => ({ ok: true }),
    }]);
    const res = await post(path.replace(":item_id", "abc123") + "?source=spec", { email: "ctx@x.io" }, undefined, "session_token=tok-99; other=1");
    expect(res.status).toBe(200);
    const ctx = seen as {
      body: { email?: string };
      headers: Record<string, unknown>;
      cookies: Record<string, string>;
      query: URLSearchParams;
      params: Record<string, string>;
    };
    expect(ctx).toBeTruthy();
    expect(ctx.body).toEqual({ email: "ctx@x.io" });
    expect(ctx.cookies.session_token).toBe("tok-99");
    expect(ctx.cookies.other).toBe("1");
    expect(typeof ctx.headers["content-type"]).toBe("string");
    expect(ctx.query.get("source")).toBe("spec");
    expect(ctx.params.item_id).toBe("abc123");
  });

  it("15. cookie-keyed extraction shares the account bucket across different IPs", async () => {
    setSharedConfig(trafficConfig({ security_rate_limit_auth_public_user_points: 2, security_rate_limit_auth_public_ip_points: 20 }));
    const path = routePath("cookie-key");
    await install([{
      method: "POST",
      path,
      auth: "public",
      body: (raw) => raw,
      traffic: { class: "auth-public", user_key: (ctx) => ctx.cookies.user_token ?? null },
      handler: failHandler,
    }]);
    // two failed attempts, same cookie identity, DIFFERENT source IPs — 401 within budget
    expect((await post(path, {}, nextIp(), "user_token=same-user")).status).toBe(401);
    expect((await post(path, {}, nextIp(), "user_token=same-user")).status).toBe(401);
    // third — yet another fresh IP — the ACCOUNT bucket is exhausted: 429
    const blocked = await post(path, {}, nextIp(), "user_token=same-user");
    expect(blocked.status).toBe(429);
    // a different cookie identity still reaches the handler: 401, not 429
    expect((await post(path, {}, nextIp(), "user_token=other-user")).status).toBe(401);
  });


  it("20 — success_reward:false — 2xx does NOT reset the account bucket (anti-enumeration embedded-outcome routes)", async () => {
    setSharedConfig(trafficConfig({ security_rate_limit_auth_public_ip_points: 20 }));
    const path = routePath("rewardless");
    const base = publicCredentialRoute(path); // default handler → 200 {ok:true}
    await install([{ ...base, traffic: { class: "auth-public", user_key: userKeyFromBody, success_reward: false } }]);
    const email = `rewardless-${RUN}@example.test`;
    const ip = nextIp();

    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await post(path, { email }, ip)).status);

    // every response is a 200 SUCCESS, yet the account bucket still accumulates —
    // without the flag the reward would erase the budget after each attempt.
    expect(statuses).toEqual([200, 200, 429, 429, 429, 429]);
  }, 30_000);


  it("21 — body_format:form — user_key extractor sees the form-parsed body (RFC6749 keying visibility)", async () => {
    // The traffic stage runs BEFORE validation and parses the raw body for
    // keying. On form routes the canonical OAuth shape is urlencoded, not JSON —
    // if the stage only tried extJsonParse the extractor would see `undefined`
    // and client_id keying would silently degrade to ip-only for exactly the
    // traffic shape RFC6749 mandates. This contract pins form-body visibility.
    setSharedConfig(trafficConfig({ security_rate_limit_auth_public_ip_points: 20 }));
    const path = routePath("form-keying");
    await install([{
      method: "POST",
      path,
      auth: "public",
      body_format: "form",
      body: (raw) => raw,
      traffic: {
        class: "auth-public",
        user_key: (ctx) =>
          ctx.body && typeof ctx.body === "object" && typeof (ctx.body as { client_id?: unknown }).client_id === "string"
            ? (ctx.body as { client_id: string }).client_id
            : null,
      },
      handler: failHandler,
    }]);
    const postForm = (clientId: string, xff?: string) => {
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
      if (xff) headers["x-forwarded-for"] = xff;
      return fetch(`${base}${path}`, {
        method: "POST",
        headers,
        body: `grant_type=authorization_code&client_id=${encodeURIComponent(clientId)}&code=x`,
      });
    };
    const victim = `form-victim-${RUN}`;
    // two failed attempts, same client_id, fresh source IPs — 401 within budget
    expect((await postForm(victim, nextIp())).status).toBe(401);
    expect((await postForm(victim, nextIp())).status).toBe(401);
    // third — the ACCOUNT bucket keyed on the form client_id is exhausted: 429.
    // Were the extractor blind to form bodies, every request would key ip-only
    // on a fresh bucket and this would be 401 — the regression this test kills.
    expect((await postForm(victim, nextIp())).status).toBe(429);
    // a different client_id still reaches the handler: 401, not 429
    expect((await postForm(`form-other-${RUN}`, nextIp())).status).toBe(401);
  });

});
