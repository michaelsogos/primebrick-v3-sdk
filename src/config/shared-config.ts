/**
 * Shared config protocol — NATS `config.get` request/reply.
 *
 * DEPRECATO — NON PASSIAMO DA NATS REQ/RES. Pending migration to pub/sub
 * correlation reply (`config.get` → `config.response.<requestId>`).
 * New code must NOT add req/res subjects.
 *
 * Allows microservices to discover configuration that is centralized in the BE's
 * `auth_configurations` table (e.g. `redis_url`) without duplicating it in their
 * own config tables.
 *
 * The BE subscribes to `config.get` and responds with a `SharedConfig` object.
 * Microservices call `fetchSharedConfig(nats)` (or indirectly via
 * `initCacheFromSharedConfig`) to get the shared config.
 *
 * The `SharedConfig` interface is extensible — future fields (e.g. `s3_url`,
 * `feature_flags`) can be added without breaking consumers. All fields are
 * optional: the BE only includes what it has configured.
 */

import { NatsClient } from "../nats/nats-client.js";
import { callNats, makeNatsRequestRoute, serviceLaneVerify, type NatsRouteVerify } from "../nats/nats-routes.js";

/**
 * Shape of the shared config object exchanged via NATS `config.get`.
 * Extensible — future fields can be added without breaking consumers.
 * All fields are optional: the BE only includes what it has configured.
 */
export interface SharedConfig {
  /** Redis cache URL, e.g. `redis://localhost:6379`. Empty/undefined = cache disabled. */
  redis_url?: string;
  /**
   * Telemetry/logging config — BE-owned (config_entries rows), shared with
   * all microservices. Single point of configuration; changes are pushed
   * via the `config.changed` broadcast subject.
   */
  telemetry?: TelemetrySharedConfig;
  /** Auth-public account-bucket points per window (BE-owned config row). */
  security_rate_limit_auth_public_user_points?: number;
  /** Auth-public account-bucket window in seconds. */
  security_rate_limit_auth_public_user_duration_sec?: number;
  /** Auth-public account-bucket fixed block in seconds. */
  security_rate_limit_auth_public_user_block_sec?: number;
  /** Auth-public IP-bucket points per window. */
  security_rate_limit_auth_public_ip_points?: number;
  /** Auth-public IP-bucket window in seconds. */
  security_rate_limit_auth_public_ip_duration_sec?: number;
  /** IP block escalation ladder in seconds; the last step is the cap. */
  security_rate_limit_ip_escalation_steps_sec?: number[];
  /** Inactivity window after which the IP escalation penalty level resets. */
  security_rate_limit_ip_escalation_reset_sec?: number;
  /** Whether the service is behind a trusted reverse proxy. */
  security_rate_limit_behind_reverse_proxy?: boolean;
  /** Comma-separated trusted proxy IPs/CIDRs for rightmost-XFF keying. */
  security_rate_limit_trusted_proxies?: string;
  /** Authed class-global per-user budget points per window (Surface-2). */
  security_rate_limit_authed_user_points?: number;
  /** Authed class-global per-user window in seconds. */
  security_rate_limit_authed_user_duration_sec?: number;
  /** Authed fixed block in seconds — never escalates. */
  security_rate_limit_authed_user_block_sec?: number;
  /** Authed enforcement switch — false = shadow (count+record would-blocks, never block). */
  security_rate_limit_authed_enforce?: boolean;
  /** Internal per-api-key budget points per window. */
  security_rate_limit_internal_key_points?: number;
  /** Internal per-api-key window in seconds. */
  security_rate_limit_internal_key_duration_sec?: number;
  /** Internal fixed block in seconds — never escalates. */
  security_rate_limit_internal_key_block_sec?: number;
  /** Internal enforcement switch — false = shadow. */
  security_rate_limit_internal_enforce?: boolean;
  /** Webhook per-source bucket points per window. */
  security_rate_limit_webhook_user_points?: number;
  /** Webhook per-source window in seconds. */
  security_rate_limit_webhook_user_duration_sec?: number;
  /** Webhook per-source fixed block in seconds. */
  security_rate_limit_webhook_user_block_sec?: number;
  /** Webhook IP-bucket points per window. */
  security_rate_limit_webhook_ip_points?: number;
  /** Webhook IP-bucket window in seconds. */
  security_rate_limit_webhook_ip_duration_sec?: number;
  /** Webhook enforcement switch — false = shadow. */
  security_rate_limit_webhook_enforce?: boolean;
  /** Mass-export detection threshold (rows) — BE-owned config row
   *  `security_mass_export_threshold`; the export chokepoint reports a
   *  MASS_EXPORT anomaly when a completed export exceeds it. */
  security_mass_export_threshold?: number;
  /** Anomaly-intake dedup cooldown (minutes) — bedivere machine door:
   *  a same-key (type/ip/actor/subject) report inside the cooldown is
   *  absorbed, never duplicated. Ratified default 60 when the row is
   *  absent. */
  security_anomaly_dedup_minutes?: number;
  /**
   * Content version of the served snapshot — epoch milliseconds of the newest
   * config_entries write (`max(updated_at)`, single DB clock, never skewed).
   * The anti-regression contract (security-lane TASK 25, ratifica A+D): every
   * write bumps the version; a consumer holding a versioned baseline MUST
   * reject snapshots with an older or absent version, because they are
   * positive proof of a stale serve (a divergent in-memory replica answering
   * `config.get` in the shared queue). Absent on legacy responders — during
   * fleet transition a versionless answer is acceptable only until the
   * consumer's first versioned baseline exists.
   */
  config_version?: number;
  // Future: s3_url?, feature_flags?, etc.
}

/** Telemetry/logging block distributed via SharedConfig. */
export interface TelemetrySharedConfig {
  enabled?: boolean;
  otlp_endpoint?: string;
  otlp_headers?: Record<string, string>;
  sampler?: "always_on" | "always_off" | "traceidratio";
  sampler_arg?: number;
  log_format?: "pretty" | "json";
  log_level?: "debug" | "info" | "warn" | "error";
  /** Journal payload capture on spans — default ON (the journal is the
   *  requirement); false disables capture without touching the pipeline. */
  capture_payloads?: boolean;
  /** Capture byte cap per payload — default 4096. */
  capture_payload_cap_bytes?: number;
}

/** NATS subject for the shared config request/reply. */
export const SHARED_CONFIG_SUBJECT = "config.get";

/**
 * NATS broadcast subject for config-change notifications.
 * The BE publishes `{ keys: [...] }` (fire-and-forget) whenever relevant
 * config rows are written; microservices re-fetch `config.get` and apply.
 */
export const CONFIG_CHANGED_SUBJECT = "config.changed";

/**
 * The `config.changed` broadcast payload. `keys` is the legacy vestigial
 * hint (consumers re-fetch everything regardless); `config_version` is the
 * content version of the write that triggered the broadcast — the consumer
 * uses it as the convergence target for bounded retries against the
 * serve-side lottery (a stale replica answering config.get is positive
 * proof the fresh truth exists elsewhere in the queue).
 */
export interface ConfigChangedPayload {
  keys?: string[];
  config_version?: number;
}

/**
 * Microservice side: subscribe to `config.changed` broadcasts.
 * The handler fires on every notification — it should re-fetch the shared
 * config and apply changes (telemetry restart, logger options, etc.).
 */
export async function subscribeConfigChanged(
  nats: typeof NatsClient,
  handler: (payload: ConfigChangedPayload) => Promise<void>,
): Promise<void> {
  // Shield-gated broadcast: only registered clients may trigger a config
  // reload — a rogue publisher must not force config/auth refreshes.
  await NatsClient.subscribe<ConfigChangedPayload>(CONFIG_CHANGED_SUBJECT, handler);
}

/** Timeout for the NATS request (ms). If the BE doesn't respond, the caller continues without shared config. */
const SHARED_CONFIG_TIMEOUT_MS = 5_000;

/**
 * BE side: subscribe to `config.get` on NATS and respond with the shared config object.
 *
 * The `getConfig` function is called on each request — the BE passes a function that
 * reads from its auth config (already loaded in memory via `getAuthConfig()`).
 *
 * @param nats The NatsClient class (uses the singleton connection)
 * @param getConfig Function that returns the current SharedConfig
 *
 * Example:
 *   await subscribeSharedConfig(NatsClient, () => {
 *     const cfg = getAuthConfig();
 *     return { redis_url: cfg.redis_url };
 *   });
 */
export async function subscribeSharedConfig(
  nats: typeof NatsClient,
  getConfig: () => SharedConfig,
  verify?: NatsRouteVerify,
): Promise<void> {
  // Governed correlation-reply endpoint (makeNatsRequestRoute): the caller
  // publishes with a private reply inbox — pure pub/sub, never req/res.
  await makeNatsRequestRoute<unknown, SharedConfig>(
    [
      {
        subject: SHARED_CONFIG_SUBJECT,
        queue: "primebrick-api",
        permissions: [],
        verify: verify ?? serviceLaneVerify,
        handler: async () => {
          // Failure must propagate as failure, never as empty success: a
          // throwing getConfig produces the route's error envelope, so the
          // consumer's fetch fails cleanly and the consumer keeps its last
          // known-good config (the config.changed wipe doctrine). Masking
          // the throw into `{}` here would make owner-side failure
          // indistinguishable from a genuinely empty configuration.
          return getConfig();
        },
      },
    ],
    { serviceCode: "primebrick-api" },
  );
}

/**
 * Microservice side: fetch the shared config from the BE via NATS request/reply.
 *
 * TRI-STATE contract: the return value distinguishes failure from truth.
 *  - a resolved object (even an empty one) is DOWNLOADED TRUTH — the BE
 *    answered and this is what it carries, deletions included;
 *  - `null` is FAILURE — timeout, no responder, transport error, error
 *    envelope or an absent payload: nothing was downloaded, and the caller
 *    MUST NOT treat it as configuration. The correct consumer reaction is
 *    to keep the last known-good config (the `config.changed` wipe debt —
 *    a failed fetch is indistinguishable from an empty config if both
 *    collapse to `{}`, and the total-replacement holder then silently
 *    drops every security/telemetry/cache key until the next restart).
 *
 * @param nats The NatsClient class (uses the singleton connection)
 * @returns The SharedConfig object on success, `null` on any failure
 *
 * Example:
 *   const shared = await fetchSharedConfig(NatsClient);
 *   if (shared === null) { /* keep last known-good, degrade visibly *\/ }
 */
export async function fetchSharedConfig(
  nats: typeof NatsClient,
): Promise<SharedConfig | null> {
  try {
    const response = await callNats<SharedConfig>(
      SHARED_CONFIG_SUBJECT,
      // send a JSON body: keep this as `{}` for robustness.
      {},
      { timeoutMs: SHARED_CONFIG_TIMEOUT_MS },
    );
    // An absent/non-object payload is not configuration truth either — the
    // healthy responder always answers with an object (possibly empty).
    if (response === null || response === undefined || typeof response !== "object") return null;
    return response;
  } catch {
    return null;
  }
}

/**
 * Holder for the last SharedConfig received from the BE — set by
 * `createMicroservice` at startup and refreshed on `config.changed`.
 * Request-time modules (rate limiters, integrations) read `redis_url`
 * and friends from here instead of env vars.
 */
let currentSharedConfig: SharedConfig = {};

export function setSharedConfig(config: SharedConfig): void {
  currentSharedConfig = config;
}

export function getSharedConfig(): SharedConfig {
  return currentSharedConfig;
}
