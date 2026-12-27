import { describe, it, expect } from "bun:test";
import { setSharedConfig, type SharedConfig } from "../../config/shared-config.js";
import {
  readAuthedRateLimitConfig,
  readInternalRateLimitConfig,
  readWebhookRateLimitConfig,
  readSecurityRateLimitConfig,
  readTrafficProxyConfig,
  readRouteOverrideConfig,
} from "../traffic/rate-limit.js";
import { extJsonStringify, extJsonParse } from "../../json/ext-json.js";

// Slice-3 spec (security lane, 2026-12-27) — the config.get wire truth.
//
// Isolated root cause on the real stack: every integer crossing the NATS
// ext-json boundary arrives as native bigint (core ext-json contract:
// "ALL integer-valued numbers are returned as native bigint"). The reader
// strict typeof guards threw TrafficConfigError on every consume in every
// microservice — security_event rate_limit_config_unavailable measured on
// crm with a healthy owner, healthy distribution, complete rows — while the
// same enforcement works inside lancelot only because those values never
// cross the wire there. Precedent for the conversion doctrine:
// mass-export-detection.ts:102-106 (boundary Number() conversion, ratified
// 2026-12-24).
//
// The spec feeds the holder through the REAL wire codec roundtrip — never
// hand-written bigints — so the test follows the codec truth if it ever
// changes. End-user result codified: rate-limit readers NEVER throw on
// wire-delivered configuration, so the consume path never fails open.

function fullConfig(): Record<string, unknown> {
  return {
    security_rate_limit_auth_public_user_points: 5,
    security_rate_limit_auth_public_user_duration_sec: 300,
    security_rate_limit_auth_public_user_block_sec: 900,
    security_rate_limit_auth_public_ip_points: 50,
    security_rate_limit_auth_public_ip_duration_sec: 300,
    security_rate_limit_ip_escalation_steps_sec: [60, 300, 900, 3600],
    security_rate_limit_ip_escalation_reset_sec: 86400,
    security_rate_limit_behind_reverse_proxy: false,
    security_rate_limit_trusted_proxies: "",
    security_rate_limit_authed_user_points: 600,
    security_rate_limit_authed_user_duration_sec: 300,
    security_rate_limit_authed_user_block_sec: 300,
    security_rate_limit_authed_enforce: false,
    security_rate_limit_internal_key_points: 2000,
    security_rate_limit_internal_key_duration_sec: 300,
    security_rate_limit_internal_key_block_sec: 60,
    security_rate_limit_internal_enforce: false,
    security_rate_limit_webhook_user_points: 5,
    security_rate_limit_webhook_user_duration_sec: 300,
    security_rate_limit_webhook_user_block_sec: 900,
    security_rate_limit_webhook_ip_points: 50,
    security_rate_limit_webhook_ip_duration_sec: 300,
    security_rate_limit_webhook_enforce: false,
    security_rate_limit_route_export_points: 10,
    security_rate_limit_route_export_duration_sec: 60,
    security_rate_limit_route_export_block_sec: 120,
  };
}

/** Holder content exactly as the config.get reply delivers it on the wire. */
function wireHolder(): SharedConfig {
  return extJsonParse(extJsonStringify(fullConfig())) as SharedConfig;
}

describe("traffic config readers — ext-json wire boundary truth", () => {
  it("sanity: integers really cross as bigint in this codec (doctrine anchor)", () => {
    const wire = wireHolder() as Record<string, unknown>;
    expect(typeof wire.security_rate_limit_authed_user_points).toBe("bigint");
  });

  it("auth-public reader never throws on wire-truth config, values exact", () => {
    setSharedConfig(wireHolder());
    const c = readSecurityRateLimitConfig();
    expect(c.security_rate_limit_auth_public_user_points).toBe(5);
    expect(c.security_rate_limit_ip_escalation_steps_sec).toEqual([60, 300, 900, 3600]);
    expect(c.security_rate_limit_ip_escalation_reset_sec).toBe(86400);
    expect(c.security_rate_limit_behind_reverse_proxy).toBe(false);
    expect(c.security_rate_limit_trusted_proxies).toBe("");
  });

  it("authed reader never throws on wire-truth config, values exact", () => {
    setSharedConfig(wireHolder());
    const c = readAuthedRateLimitConfig();
    expect(c).toEqual({ points: 600, duration_sec: 300, block_sec: 300, enforce: false });
  });

  it("internal reader never throws on wire-truth config", () => {
    setSharedConfig(wireHolder());
    const c = readInternalRateLimitConfig();
    expect(c).toEqual({ points: 2000, duration_sec: 300, block_sec: 60, enforce: false });
  });

  it("webhook reader never throws on wire-truth config, escalation exact", () => {
    setSharedConfig(wireHolder());
    const c = readWebhookRateLimitConfig();
    expect(c.user.points).toBe(5);
    expect(c.escalation_steps_sec).toEqual([60, 300, 900, 3600]);
    expect(c.escalation_reset_sec).toBe(86400);
  });

  it("route-override reader never throws on wire-truth config", () => {
    setSharedConfig(wireHolder());
    const c = readRouteOverrideConfig("export");
    expect(c).toEqual({ points: 10, duration_sec: 60, block_sec: 120 });
  });

  it("proxy reader never throws on wire-truth config", () => {
    setSharedConfig(wireHolder());
    const c = readTrafficProxyConfig();
    expect(c.security_rate_limit_behind_reverse_proxy).toBe(false);
    expect(c.security_rate_limit_trusted_proxies).toBe("");
  });
});
