import type { IncomingMessage } from "node:http";
import { isIP } from "../../net/is-ip.js";
import { RateLimiterRedis } from "rate-limiter-flexible";
import type { RedisClientType } from "redis";
import { getRedisClient } from "../../cache/redis-client.js";
import { getSharedConfig } from "../../config/shared-config.js";
import { logger } from "../../lifecycle/logger.js";

export type TrafficClass = "auth-public" | "authed" | "internal" | "webhook" | "exempt";

export interface SecurityRateLimitConfig {
  security_rate_limit_auth_public_user_points: number;
  security_rate_limit_auth_public_user_duration_sec: number;
  security_rate_limit_auth_public_user_block_sec: number;
  security_rate_limit_auth_public_ip_points: number;
  security_rate_limit_auth_public_ip_duration_sec: number;
  security_rate_limit_ip_escalation_steps_sec: number[];
  security_rate_limit_ip_escalation_reset_sec: number;
  security_rate_limit_behind_reverse_proxy: boolean;
  security_rate_limit_trusted_proxies: string;
}

export interface TrafficConsumeInput {
  traffic_class: TrafficClass;
  route_pattern: string;
  ip_key: string;
  user_key?: string | null;
  /** Route-override selector — the route consumes an ADDITIONAL pattern-keyed
   *  bucket configured by `security_rate_limit_route_<key>_*` rows. */
  limit_key?: string;
}

export type TrafficConsumeResult =
  | { allowed: true }
  | { allowed: false; retry_after_sec: number };

export interface TrafficPort {
  consume(input: TrafficConsumeInput): Promise<TrafficConsumeResult>;
  reward(input: TrafficConsumeInput): Promise<void>;
}

export class TrafficConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrafficConfigError";
  }
}

const USER_PREFIX = "primebrick:security_rate_limit:user";
const IP_PREFIX = "primebrick:security_rate_limit:ip";
const BLOCK_PREFIX = "primebrick:security_rate_limit:ip_block";
const PENALTY_PREFIX = "primebrick:security_rate_limit:ip_penalty";
const ESCALATE_IP_BLOCK_LUA = `
local level = redis.call('incr', KEYS[1])
redis.call('pexpire', KEYS[1], ARGV[1])
local steps_count = tonumber(ARGV[2])
local step_index = math.min(level, steps_count)
local block_ms = tonumber(ARGV[step_index + 2])
redis.call('set', KEYS[2], level, 'PX', block_ms)
redis.call('del', KEYS[3])
return {level, block_ms}
`;

function finitePositive(value: unknown, name: string, integer = false): number {
  // ext-json wire truth (ratified 2026-12-24 boundary doctrine, precedent
  // mass-export-detection.ts): integers crossing the NATS fabric arrive as
  // native bigint — the SharedConfig plane is such a boundary. Convert with
  // Number() at the boundary, never compare raw — without this every reader
  // here threw TrafficConfigError on every consume in every microservice
  // (rate_limit_config_unavailable, measured live on crm 2026-12-27) while
  // the same rows enforced correctly inside lancelot, where they never
  // cross the wire.
  if (typeof value === "bigint") value = Number(value);
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new TrafficConfigError(`${name} must be a positive ${integer ? "integer" : "number"}`);
  }
  return value;
}

export function readSecurityRateLimitConfig(): SecurityRateLimitConfig {
  const raw = getSharedConfig();
  const config: SecurityRateLimitConfig = {
    security_rate_limit_auth_public_user_points: finitePositive(raw.security_rate_limit_auth_public_user_points, "security_rate_limit_auth_public_user_points", true),
    security_rate_limit_auth_public_user_duration_sec: finitePositive(raw.security_rate_limit_auth_public_user_duration_sec, "security_rate_limit_auth_public_user_duration_sec"),
    security_rate_limit_auth_public_user_block_sec: finitePositive(raw.security_rate_limit_auth_public_user_block_sec, "security_rate_limit_auth_public_user_block_sec"),
    security_rate_limit_auth_public_ip_points: finitePositive(raw.security_rate_limit_auth_public_ip_points, "security_rate_limit_auth_public_ip_points", true),
    security_rate_limit_auth_public_ip_duration_sec: finitePositive(raw.security_rate_limit_auth_public_ip_duration_sec, "security_rate_limit_auth_public_ip_duration_sec"),
    security_rate_limit_ip_escalation_steps_sec: Array.isArray(raw.security_rate_limit_ip_escalation_steps_sec)
      ? raw.security_rate_limit_ip_escalation_steps_sec.map((v) => finitePositive(v, "security_rate_limit_ip_escalation_steps_sec[]"))
      : [],
    security_rate_limit_ip_escalation_reset_sec: finitePositive(raw.security_rate_limit_ip_escalation_reset_sec, "security_rate_limit_ip_escalation_reset_sec"),
    security_rate_limit_behind_reverse_proxy: typeof raw.security_rate_limit_behind_reverse_proxy === "boolean"
      ? raw.security_rate_limit_behind_reverse_proxy
      : (() => { throw new TrafficConfigError("security_rate_limit_behind_reverse_proxy must be boolean"); })(),
    security_rate_limit_trusted_proxies: typeof raw.security_rate_limit_trusted_proxies === "string"
      ? raw.security_rate_limit_trusted_proxies
      : (() => { throw new TrafficConfigError("security_rate_limit_trusted_proxies must be a string"); })(),
  };
  if (config.security_rate_limit_ip_escalation_steps_sec.length === 0) {
    throw new TrafficConfigError("security_rate_limit_ip_escalation_steps_sec must be a non-empty number array");
  }
  return config;
}

// ─── Surface-2 per-class config readers ─────────────────────────────────────
// Every class reads its OWN rows independently: missing/invalid rows degrade
// ONLY that class (fail-open with a visible security event at the consume
// site) — a partial rollout never breaks the classes whose rows exist.

export interface ClassBudgetConfig {
  points: number;
  duration_sec: number;
  block_sec: number;
  enforce: boolean;
}

export interface WebhookRateLimitConfig {
  user: { points: number; duration_sec: number; block_sec: number };
  ip: { points: number; duration_sec: number };
  escalation_steps_sec: number[];
  escalation_reset_sec: number;
  enforce: boolean;
}

export interface RouteOverrideConfig {
  points: number;
  duration_sec: number;
  block_sec: number;
}

function finiteBool(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new TrafficConfigError(`${name} must be boolean`);
  }
  return value;
}

function escalationRows(raw: ReturnType<typeof getSharedConfig>): { steps: number[]; reset_sec: number } {
  const steps = Array.isArray(raw.security_rate_limit_ip_escalation_steps_sec)
    ? raw.security_rate_limit_ip_escalation_steps_sec.map((v) => finitePositive(v, "security_rate_limit_ip_escalation_steps_sec[]"))
    : [];
  if (steps.length === 0) {
    throw new TrafficConfigError("security_rate_limit_ip_escalation_steps_sec must be a non-empty number array");
  }
  return {
    steps,
    reset_sec: finitePositive(raw.security_rate_limit_ip_escalation_reset_sec, "security_rate_limit_ip_escalation_reset_sec"),
  };
}

/** Proxy keying rows are platform-level, shared by every pre-auth class. */
export function readTrafficProxyConfig(): { security_rate_limit_behind_reverse_proxy: boolean; security_rate_limit_trusted_proxies: string } {
  const raw = getSharedConfig();
  return {
    security_rate_limit_behind_reverse_proxy: typeof raw.security_rate_limit_behind_reverse_proxy === "boolean"
      ? raw.security_rate_limit_behind_reverse_proxy
      : (() => { throw new TrafficConfigError("security_rate_limit_behind_reverse_proxy must be boolean"); })(),
    security_rate_limit_trusted_proxies: typeof raw.security_rate_limit_trusted_proxies === "string"
      ? raw.security_rate_limit_trusted_proxies
      : (() => { throw new TrafficConfigError("security_rate_limit_trusted_proxies must be a string"); })(),
  };
}

export function readAuthedRateLimitConfig(): ClassBudgetConfig {
  const raw = getSharedConfig();
  return {
    points: finitePositive(raw.security_rate_limit_authed_user_points, "security_rate_limit_authed_user_points", true),
    duration_sec: finitePositive(raw.security_rate_limit_authed_user_duration_sec, "security_rate_limit_authed_user_duration_sec"),
    block_sec: finitePositive(raw.security_rate_limit_authed_user_block_sec, "security_rate_limit_authed_user_block_sec"),
    enforce: finiteBool(raw.security_rate_limit_authed_enforce, "security_rate_limit_authed_enforce"),
  };
}

export function readInternalRateLimitConfig(): ClassBudgetConfig {
  const raw = getSharedConfig();
  return {
    points: finitePositive(raw.security_rate_limit_internal_key_points, "security_rate_limit_internal_key_points", true),
    duration_sec: finitePositive(raw.security_rate_limit_internal_key_duration_sec, "security_rate_limit_internal_key_duration_sec"),
    block_sec: finitePositive(raw.security_rate_limit_internal_key_block_sec, "security_rate_limit_internal_key_block_sec"),
    enforce: finiteBool(raw.security_rate_limit_internal_enforce, "security_rate_limit_internal_enforce"),
  };
}

export function readWebhookRateLimitConfig(): WebhookRateLimitConfig {
  const raw = getSharedConfig();
  const escalation = escalationRows(raw);
  return {
    user: {
      points: finitePositive(raw.security_rate_limit_webhook_user_points, "security_rate_limit_webhook_user_points", true),
      duration_sec: finitePositive(raw.security_rate_limit_webhook_user_duration_sec, "security_rate_limit_webhook_user_duration_sec"),
      block_sec: finitePositive(raw.security_rate_limit_webhook_user_block_sec, "security_rate_limit_webhook_user_block_sec"),
    },
    ip: {
      points: finitePositive(raw.security_rate_limit_webhook_ip_points, "security_rate_limit_webhook_ip_points", true),
      duration_sec: finitePositive(raw.security_rate_limit_webhook_ip_duration_sec, "security_rate_limit_webhook_ip_duration_sec"),
    },
    escalation_steps_sec: escalation.steps,
    escalation_reset_sec: escalation.reset_sec,
    enforce: finiteBool(raw.security_rate_limit_webhook_enforce, "security_rate_limit_webhook_enforce"),
  };
}

/** Route-override rows are dynamic (`security_rate_limit_route_<key>_*`) —
 *  the BE distributes every row with that prefix; absent rows throw here and
 *  the consume site degrades to class-budget-only with a visible event. */
export function readRouteOverrideConfig(limitKey: string): RouteOverrideConfig {
  const raw = getSharedConfig() as Record<string, unknown>;
  return {
    points: finitePositive(raw[`security_rate_limit_route_${limitKey}_points`], `security_rate_limit_route_${limitKey}_points`, true),
    duration_sec: finitePositive(raw[`security_rate_limit_route_${limitKey}_duration_sec`], `security_rate_limit_route_${limitKey}_duration_sec`),
    block_sec: finitePositive(raw[`security_rate_limit_route_${limitKey}_block_sec`], `security_rate_limit_route_${limitKey}_block_sec`),
  };
}

function parseIpv4(ip: string): number[] | null {
  if (isIP(ip) !== 4) return null;
  return ip.split(".").map((part) => Number(part));
}

function parseIpv6(ipInput: string): number[] | null {
  let ip = ipInput.toLowerCase();
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  if (isIP(ip) !== 6) return null;

  if (ip.includes(".")) {
    const lastColon = ip.lastIndexOf(":");
    const ipv4 = ip.slice(lastColon + 1);
    const v4 = parseIpv4(ipv4);
    if (!v4) return null;
    const hex = `${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
    ip = `${ip.slice(0, lastColon + 1)}${hex}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = halves.length === 2
    ? [...left, ...Array(missing).fill("0"), ...right]
    : left;
  if (parts.length !== 8) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    const value = Number.parseInt(part, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function parseIpBytes(ipInput: string): { version: 4 | 6; bytes: number[] } | null {
  const ip = ipInput.trim().toLowerCase();
  const v4 = parseIpv4(ip);
  if (v4) return { version: 4, bytes: v4 };
  const v6 = parseIpv6(ip);
  if (!v6) return null;
  const ipv4Mapped = v6.length === 16
    && v6.slice(0, 10).every((b) => b === 0)
    && v6[10] === 0xff
    && v6[11] === 0xff;
  if (ipv4Mapped) return { version: 4, bytes: v6.slice(12) };
  return { version: 6, bytes: v6 };
}

function canonicalIp(ip: string): string {
  const parsed = parseIpBytes(ip);
  if (parsed?.version === 4) return parsed.bytes.join(".");
  return ip.trim().toLowerCase();
}

function cidrMatches(ipBytes: number[], networkBytes: number[], bits: number): boolean {
  if (ipBytes.length !== networkBytes.length) return false;
  for (let bit = 0; bit < bits; bit += 1) {
    const byteIndex = Math.floor(bit / 8);
    const mask = 0x80 >> (bit % 8);
    if ((ipBytes[byteIndex] & mask) !== (networkBytes[byteIndex] & mask)) return false;
  }
  return true;
}

interface ProxyRule {
  network: number[];
  bits: number;
}

function parseProxyRules(value: string): { rules: ProxyRule[]; invalid: boolean } {
  const entries = value.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (entries.length === 0) return { rules: [], invalid: true };
  const rules: ProxyRule[] = [];
  for (const entry of entries) {
    const [ipPart, bitsPart] = entry.split("/");
    const parsed = parseIpBytes(ipPart);
    if (!parsed) return { rules: [], invalid: true };
    if (bitsPart === undefined) {
      rules.push({ network: parsed.bytes, bits: parsed.bytes.length * 8 });
      continue;
    }
    if (!/^\d+$/.test(bitsPart)) return { rules: [], invalid: true };
    const bits = Number(bitsPart);
    if (bits < 0 || bits > parsed.bytes.length * 8 || entry.split("/").length !== 2) {
      return { rules: [], invalid: true };
    }
    rules.push({ network: parsed.bytes, bits });
  }
  return { rules, invalid: false };
}

const warnedProxyConfigFingerprints = new Set<string>();

export function deriveTrafficIpKey(
  req: IncomingMessage,
  config: { security_rate_limit_behind_reverse_proxy: boolean; security_rate_limit_trusted_proxies: string },
): { ip_key: string; proxy_config_invalid: boolean } {
  const socketIp = canonicalIp(req.socket.remoteAddress ?? "unknown");
  if (!config.security_rate_limit_behind_reverse_proxy) {
    return { ip_key: socketIp, proxy_config_invalid: false };
  }

  const parsedRules = parseProxyRules(config.security_rate_limit_trusted_proxies);
  if (parsedRules.invalid) {
    const fingerprint = config.security_rate_limit_trusted_proxies;
    if (!warnedProxyConfigFingerprints.has(fingerprint)) {
      warnedProxyConfigFingerprints.add(fingerprint);
      logger.warn("rate-limit trusted proxy configuration is invalid; XFF ignored", {
        security_event: "rate_limit_proxy_config_invalid",
      });
    }
    return { ip_key: socketIp, proxy_config_invalid: true };
  }

  const socketBytes = parseIpBytes(socketIp);
  const trusted = socketBytes
    ? parsedRules.rules.some((rule) => cidrMatches(socketBytes.bytes, rule.network, rule.bits))
    : false;
  if (!trusted) return { ip_key: socketIp, proxy_config_invalid: false };

  const header = req.headers["x-forwarded-for"];
  const raw = Array.isArray(header) ? header.join(",") : header;
  const rightmost = raw?.split(",").pop()?.trim().toLowerCase();
  if (!rightmost) return { ip_key: socketIp, proxy_config_invalid: false };
  return { ip_key: `${socketIp}:${canonicalIp(rightmost)}`, proxy_config_invalid: false };
}

function msToRetryAfterSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

function secondsToMs(seconds: number): number {
  return Math.max(1, Math.ceil(seconds * 1000));
}

function bucketIdentity(input: TrafficConsumeInput, bucket: "user" | "ip"): string {
  const identity = bucket === "user" ? input.user_key : input.ip_key;
  return `${input.traffic_class}:${input.route_pattern}:${identity}`;
}

function stateIdentity(input: TrafficConsumeInput): string {
  return `${input.traffic_class}:${input.route_pattern}:${input.ip_key}`;
}

type ConsumeOutcome =
  | { kind: "ok" }
  | { kind: "limited"; ms_before_next: number }
  | { kind: "error"; error: unknown };

function isRateLimiterRejection(error: unknown): error is { msBeforeNext: number } {
  return typeof error === "object"
    && error !== null
    && !(error instanceof Error)
    && typeof (error as { msBeforeNext?: unknown }).msBeforeNext === "number";
}

async function consumeBucket(limiter: RateLimiterRedis, key: string): Promise<ConsumeOutcome> {
  try {
    await limiter.consume(key);
    return { kind: "ok" };
  } catch (error) {
    if (isRateLimiterRejection(error)) {
      return { kind: "limited", ms_before_next: error.msBeforeNext };
    }
    return { kind: "error", error };
  }
}

const CLASS_PREFIX = "primebrick:security_rate_limit:class";
const ROUTE_PREFIX = "primebrick:security_rate_limit:route";

interface DualBucketShape {
  user: { points: number; duration_sec: number; block_sec: number };
  ip: { points: number; duration_sec: number };
  escalation_steps_sec: number[];
  escalation_reset_sec: number;
}

interface BucketVerdict {
  limited: boolean;
  retry_after_sec: number;
}

const missingRouteOverrideLogged = new Set<string>();

export function makeRedisTrafficPort(options: { client?: RedisClientType } = {}): TrafficPort {
  const clientOrThrow = (): RedisClientType => {
    const client = options.client ?? getRedisClient();
    if (!client) throw new Error("Redis client is not initialized");
    return client;
  };

  const userLimiter = (client: RedisClientType, shape: { points: number; duration_sec: number; block_sec: number }) => new RateLimiterRedis({
    storeClient: client,
    useRedisPackage: true,
    rejectIfRedisNotReady: true,
    points: shape.points,
    duration: shape.duration_sec,
    blockDuration: shape.block_sec,
    keyPrefix: USER_PREFIX,
  });

  const ipLimiter = (client: RedisClientType, shape: { points: number; duration_sec: number }) => new RateLimiterRedis({
    storeClient: client,
    useRedisPackage: true,
    rejectIfRedisNotReady: true,
    points: shape.points,
    duration: shape.duration_sec,
    blockDuration: 0,
    keyPrefix: IP_PREFIX,
  });

  const classLimiter = (client: RedisClientType, shape: { points: number; duration_sec: number; block_sec: number }) => new RateLimiterRedis({
    storeClient: client,
    useRedisPackage: true,
    rejectIfRedisNotReady: true,
    points: shape.points,
    duration: shape.duration_sec,
    blockDuration: shape.block_sec,
    keyPrefix: CLASS_PREFIX,
  });

  const routeLimiter = (client: RedisClientType, shape: { points: number; duration_sec: number; block_sec: number }) => new RateLimiterRedis({
    storeClient: client,
    useRedisPackage: true,
    rejectIfRedisNotReady: true,
    points: shape.points,
    duration: shape.duration_sec,
    blockDuration: shape.block_sec,
    keyPrefix: ROUTE_PREFIX,
  });

  /** Dual user+ip bucket consume with ip escalation — the pre-auth public
   *  surface shape, shared by auth-public and webhook with their own rows. */
  const consumeDualBucket = async (client: RedisClientType, input: TrafficConsumeInput, shape: DualBucketShape): Promise<BucketVerdict> => {
    const ipState = stateIdentity(input);
    const blockKey = `${BLOCK_PREFIX}:${ipState}`;
    const blockedTtlMs = await client.pTTL(blockKey);
    if (blockedTtlMs > 0) {
      return { limited: true, retry_after_sec: msToRetryAfterSeconds(blockedTtlMs) };
    }
    if (blockedTtlMs === -1) await client.del(blockKey);

    const ip = ipLimiter(client, shape.ip);
    const ipIdentity = bucketIdentity(input, "ip");
    const userIdentity = typeof input.user_key === "string" && input.user_key.length > 0
      ? bucketIdentity(input, "user")
      : null;
    const outcomes = await Promise.all([
      consumeBucket(ip, ipIdentity),
      userIdentity ? consumeBucket(userLimiter(client, shape.user), userIdentity) : Promise.resolve<ConsumeOutcome>({ kind: "ok" }),
    ]);
    const [ipOutcome, userOutcome] = outcomes;
    const limitedOutcomes = outcomes.filter((outcome): outcome is Extract<ConsumeOutcome, { kind: "limited" }> => outcome.kind === "limited");
    if (limitedOutcomes.length > 0) {
      let retryAfterSec = userOutcome.kind === "limited" ? msToRetryAfterSeconds(userOutcome.ms_before_next) : 0;
      if (ipOutcome.kind === "limited") {
        const penaltyKey = `${PENALTY_PREFIX}:${ipState}`;
        const stepsMs = shape.escalation_steps_sec.map(secondsToMs);
        const escalation = await client.eval(ESCALATE_IP_BLOCK_LUA, {
          keys: [penaltyKey, blockKey, ip.getKey(ipIdentity)],
          arguments: [
            String(secondsToMs(shape.escalation_reset_sec)),
            String(stepsMs.length),
            ...stepsMs.map(String),
          ],
        }) as [number | string, number | string];
        retryAfterSec = Math.max(retryAfterSec, msToRetryAfterSeconds(Number(escalation[1])));
      }
      return { limited: true, retry_after_sec: retryAfterSec };
    }

    const firstError = outcomes.find((outcome): outcome is Extract<ConsumeOutcome, { kind: "error" }> => outcome.kind === "error");
    if (firstError) throw firstError.error;
    return { limited: false, retry_after_sec: 0 };
  };

  /** Class-global single-bucket consume — post-auth classes key on the proven
   *  identity alone, so cross-route exfiltration cannot multiply the budget. */
  const consumeClassGlobal = async (client: RedisClientType, input: TrafficConsumeInput, shape: { points: number; duration_sec: number; block_sec: number }): Promise<BucketVerdict> => {
    if (typeof input.user_key !== "string" || input.user_key.length === 0) {
      return { limited: false, retry_after_sec: 0 };
    }
    const identity = `${input.traffic_class}:${input.user_key}`;
    const outcome = await consumeBucket(classLimiter(client, shape), identity);
    if (outcome.kind === "limited") {
      return { limited: true, retry_after_sec: msToRetryAfterSeconds(outcome.ms_before_next) };
    }
    if (outcome.kind === "error") throw outcome.error;
    return { limited: false, retry_after_sec: 0 };
  };

  /** Additional pattern-keyed route-override bucket — a route declaring
   *  `traffic.limit_key` always consumes its class budget AND this one. */
  const consumeRouteOverride = async (client: RedisClientType, input: TrafficConsumeInput, shape: RouteOverrideConfig): Promise<BucketVerdict> => {
    const identity = typeof input.user_key === "string" && input.user_key.length > 0 ? input.user_key : input.ip_key;
    const key = `${input.traffic_class}:${input.route_pattern}:${identity}`;
    const outcome = await consumeBucket(routeLimiter(client, shape), key);
    if (outcome.kind === "limited") {
      return { limited: true, retry_after_sec: msToRetryAfterSeconds(outcome.ms_before_next) };
    }
    if (outcome.kind === "error") throw outcome.error;
    return { limited: false, retry_after_sec: 0 };
  };

  return {
    async consume(input) {
      if (input.traffic_class === "exempt") return { allowed: true };
      const client = clientOrThrow();

      let limited = false;
      let retryAfterSec = 0;
      let enforce = true;

      if (input.traffic_class === "auth-public") {
        const config = readSecurityRateLimitConfig();
        const verdict = await consumeDualBucket(client, input, {
          user: {
            points: config.security_rate_limit_auth_public_user_points,
            duration_sec: config.security_rate_limit_auth_public_user_duration_sec,
            block_sec: config.security_rate_limit_auth_public_user_block_sec,
          },
          ip: {
            points: config.security_rate_limit_auth_public_ip_points,
            duration_sec: config.security_rate_limit_auth_public_ip_duration_sec,
          },
          escalation_steps_sec: config.security_rate_limit_ip_escalation_steps_sec,
          escalation_reset_sec: config.security_rate_limit_ip_escalation_reset_sec,
        });
        limited = verdict.limited;
        retryAfterSec = verdict.retry_after_sec;
      } else if (input.traffic_class === "webhook") {
        const config = readWebhookRateLimitConfig();
        const verdict = await consumeDualBucket(client, input, {
          user: config.user,
          ip: config.ip,
          escalation_steps_sec: config.escalation_steps_sec,
          escalation_reset_sec: config.escalation_reset_sec,
        });
        limited = verdict.limited;
        retryAfterSec = verdict.retry_after_sec;
        enforce = config.enforce;
      } else if (input.traffic_class === "authed" || input.traffic_class === "internal") {
        const config = input.traffic_class === "authed" ? readAuthedRateLimitConfig() : readInternalRateLimitConfig();
        const verdict = await consumeClassGlobal(client, input, config);
        limited = verdict.limited;
        retryAfterSec = verdict.retry_after_sec;
        enforce = config.enforce;
      }

      if (input.limit_key) {
        try {
          const overrideConfig = readRouteOverrideConfig(input.limit_key);
          const overrideVerdict = await consumeRouteOverride(client, input, overrideConfig);
          if (overrideVerdict.limited) {
            limited = true;
            retryAfterSec = Math.max(retryAfterSec, overrideVerdict.retry_after_sec);
          }
        } catch (error) {
          if (error instanceof TrafficConfigError) {
            if (!missingRouteOverrideLogged.has(input.limit_key)) {
              missingRouteOverrideLogged.add(input.limit_key);
              logger.warn("traffic route-override rows missing; degraded to class budget only", {
                security_event: "rate_limit_route_config_missing",
                traffic_class: input.traffic_class,
                route_pattern: input.route_pattern,
                limit_key: input.limit_key,
              });
            }
          } else {
            throw error;
          }
        }
      }

      if (!limited) return { allowed: true };
      if (!enforce) {
        logger.warn("traffic rate-limit threshold exceeded in shadow mode — request allowed, would-block recorded", {
          security_event: "rate_limit_would_block",
          traffic_class: input.traffic_class,
          route_pattern: input.route_pattern,
          user_key: input.user_key ?? undefined,
          limit_key: input.limit_key,
          retry_after_sec: retryAfterSec,
        });
        return { allowed: true };
      }
      return { allowed: false, retry_after_sec: retryAfterSec };
    },

    async reward(input) {
      if (typeof input.user_key !== "string" || input.user_key.length === 0) return;
      const config = readSecurityRateLimitConfig();
      const client = clientOrThrow();
      await userLimiter(client, {
        points: config.security_rate_limit_auth_public_user_points,
        duration_sec: config.security_rate_limit_auth_public_user_duration_sec,
        block_sec: config.security_rate_limit_auth_public_user_block_sec,
      }).delete(bucketIdentity(input, "user"));
    },
  };
}
