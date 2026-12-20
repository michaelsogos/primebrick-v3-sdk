import { describe, it, expect, vi, beforeEach, mock } from "bun:test";
import { ServiceRegistrar } from "../service-registrar.js";
import { logger } from "../../lifecycle/logger.js";
import { SERVICE_SUBJECTS } from "../service-lifecycle-subjects.js";

import { extJsonStringify, extJsonParse } from '../../json/ext-json.js';
import { sealEnvelope, openEnvelope } from "../../nats/message-envelope.js";
import { MessageKeyProvider, setMessageKeyProvider, deriveMessageKey, MESSAGE_KEY_PART_A } from "../../nats/message-key-provider.js";

// Web Crypto completes on the threadpool — real event-loop turns, which
// fake timers freeze. A captured real setImmediate keeps the loop turning
// while the test advances the fake clock.
// The registrar reaches the STATIC NatsClient for the gateway_online
// broadcast subscription — bypassing the injected instance. Overwriting the
// module export is the only interception point; the export delegates to the
// test's current mock so per-test reply batches keep working.
let activeNatsMock: {
  subscribe: (...args: never[]) => unknown;
  getConnection: (...args: never[]) => unknown;
  publishEphemeralLossy: (...args: never[]) => unknown;
  isConnected: () => boolean;
} | null = null;
mock.module("../../nats/nats-client.js", () => ({
  NatsClient: {
    subscribe: (...args: never[]) => activeNatsMock?.subscribe(...args),
    getConnection: (...args: never[]) => activeNatsMock?.getConnection(...args),
    publishEphemeralLossy: (...args: never[]) => activeNatsMock?.publishEphemeralLossy(...args),
    isConnected: () => activeNatsMock?.isConnected() ?? false,
  },
}));

const REG_TEST_GENERATION = 7;
const REG_TEST_KEY = await deriveMessageKey(MESSAGE_KEY_PART_A, "test-partb-material", REG_TEST_GENERATION);
async function wireRegProvider(): Promise<void> {
  const provider = new MessageKeyProvider(async () => ({ generation: REG_TEST_GENERATION, generations: { "7": "test-partb-material" } }));
  await provider.refresh();
  setMessageKeyProvider(provider);
}
/**
 * callNats() drives the register handshake: publish with a reply inbox,
 * then one message on the inbox subscription. The mock connection
 * yields queued replies (or nothing → callNats timeout → retry).
 */
function makeNatsMock(replyBatches: unknown[][] = [[{ registered: true }]]) {
  const conn = {
    publish: vi.fn(),
    subscribe: vi.fn((_inbox: string, _opts?: unknown) => {
      const msgs = replyBatches.shift() ?? [];
      return {
        unsubscribe: vi.fn(),
        [Symbol.asyncIterator]: async function* () {
          for (const r of msgs) {
            const sealed = await sealEnvelope(REG_TEST_KEY, REG_TEST_GENERATION, r, {});
            yield { data: new TextEncoder().encode(sealed) };
          }
          // keep the iterator open — simulates "no reply yet"
          await new Promise(() => {});
        },
      };
    }),
  };
  return {
    publishEphemeralLossy: vi.fn(async () => {}),
    conn,
    getConnection: vi.fn(async () => conn),
    subscribe: vi.fn(async () => {}),
    isConnected: vi.fn(() => true),
  };
}

const baseConfig = {
  serviceCode: "emailsender",
  baseUrl: "http://localhost:8081",
  endpoints: { send: "/send" },
};

describe("ServiceRegistrar", () => {
  let nats: ReturnType<typeof makeNatsMock>;
  let registrar: ServiceRegistrar;

  beforeEach(async () => {
    await wireRegProvider();
    nats = makeNatsMock();
    activeNatsMock = nats as never;
    registrar = new ServiceRegistrar(nats as any, baseConfig);
  });

  it("register() sends a service.register request and resolves on ack", async () => {
    await registrar.register();
    expect(nats.conn.publish).toHaveBeenCalledTimes(1);
    const [subject, raw] = nats.conn.publish.mock.calls[0];
    const payload = (await openEnvelope(extJsonParse(new TextDecoder().decode(raw)) as never, (g) => (g === REG_TEST_GENERATION ? REG_TEST_KEY : null))).payload as any;
    expect(subject).toBe(SERVICE_SUBJECTS.REGISTER);
    expect(payload.code).toBe("emailsender");
    expect(payload.base_url).toBe("http://localhost:8081");
    expect(payload.endpoints).toEqual({ send: "/send" });
    expect(payload.is_behind_scaler).toBe(false);
    expect(payload.http_healthy).toBe(true);
    expect(payload.nats_connected).toBe(true);
    expect(payload.checks).toEqual({});
  });

  it("register() includes metadata fields when provided", async () => {
    registrar = new ServiceRegistrar(nats as any, {
      ...baseConfig,
      name: "Email Sender",
      description: "Sends emails",
      author: "PrimeBrick",
      github_repo_url: "https://github.com/primebrick/emailsender",
      service_version: "1.2.3",
      is_behind_scaler: true,
    });
    await registrar.register();
    const payload = (await openEnvelope(extJsonParse(new TextDecoder().decode(nats.conn.publish.mock.calls[0][1])) as never, (g) => (g === REG_TEST_GENERATION ? REG_TEST_KEY : null))).payload as any;
    expect(payload.name).toBe("Email Sender");
    expect(payload.description).toBe("Sends emails");
    expect(payload.author).toBe("PrimeBrick");
    expect(payload.github_repo_url).toBe("https://github.com/primebrick/emailsender");
    expect(payload.service_version).toBe("1.2.3");
    expect(payload.is_behind_scaler).toBe(true);
  });

  it("register() retries until acked (no ack = no resolve)", async () => {
    // Real timers by honest design: this test verifies TIMING behaviour —
    // timeout, backoff, retry — of a pipeline whose steps complete in real
    // wall-clock time (threadpool crypto seals every reply envelope).
    // Simulating the clock proved unfaithful in bun: the multi-layer race
    // between instant fake time and real crypto completion deadlocks in
    // ways isolated probes cannot even reproduce. The production delays
    // (3s timeout + 5s backoff) make this test cost ~20 real seconds —
    // the correct price for measuring reality instead of a simulation.
    {
      nats = makeNatsMock([
        [], // attempt 1: no reply → callNats timeout
        [{ registered: false, error: "publisher identity rejected" }],
        [{ registered: true }],
      ]);
      activeNatsMock = nats as never;
      registrar = new ServiceRegistrar(nats as any, baseConfig);
      const warn = vi.spyOn(logger, "warn");
      const p = registrar.register();
      await p;
      expect(nats.conn.publish).toHaveBeenCalledTimes(3);
      // A negative service.register ack is an APPLICATION result, not a
      // transport failure: the operator must see the BE's exact rejection
      // reason, never a collapsed `undefined: undefined` envelope error.
      expect(warn.mock.calls.some(([message]) =>
        String(message).includes("service.register rejected by BE — publisher identity rejected"),
      )).toBe(true);
      warn.mockRestore();
    }
  // Real-time budget: attempt-1 timeout (3s) + two 5s backoffs + slack.
  // The 5s bun default kills this test mid-retry — the honest cost of
  // measuring real timing must be declared, or the measurement is a lie.
  }, 25_000);

  it("sendHeartbeat() publishes to service.heartbeat subject", async () => {
    await registrar.sendHeartbeat();
    expect(nats.publishEphemeralLossy).toHaveBeenCalledTimes(1);
    const [subject, payload] = nats.publishEphemeralLossy.mock.calls[0];
    expect(subject).toBe(SERVICE_SUBJECTS.HEARTBEAT);
    expect(payload.code).toBe("emailsender");
    expect(payload.base_url).toBe("http://localhost:8081");
    // heartbeat does NOT include endpoints
    expect(payload.endpoints).toBeUndefined();
    expect(payload.http_healthy).toBe(true);
    expect(payload.nats_connected).toBe(true);
  });

  it("sendHeartbeat() includes service_version when configured", async () => {
    registrar = new ServiceRegistrar(nats as any, { ...baseConfig, service_version: "2.0.0" });
    await registrar.sendHeartbeat();
    const payload = nats.publishEphemeralLossy.mock.calls[0][1];
    expect(payload.service_version).toBe("2.0.0");
  });

  it("sendHeartbeat() swallows errors", async () => {
    nats.publishEphemeralLossy.mockRejectedValue(new Error("nats down"));
    await expect(registrar.sendHeartbeat()).resolves.toBeUndefined();
  });

  it("unregister() publishes to service.unregister subject", async () => {
    await registrar.unregister();
    expect(nats.publishEphemeralLossy).toHaveBeenCalledTimes(1);
    const [subject, payload] = nats.publishEphemeralLossy.mock.calls[0];
    expect(subject).toBe(SERVICE_SUBJECTS.UNREGISTER);
    expect(payload.code).toBe("emailsender");
    expect(payload.base_url).toBe("http://localhost:8081");
    expect(payload.is_behind_scaler).toBe(false);
  });

  it("startHeartbeat returns a timer and stopHeartbeat clears it", async () => {
    const timer = registrar.startHeartbeat();
    expect(typeof timer).toBe("object");
    registrar.stopHeartbeat();
    // No throw — clearing twice is safe
    registrar.stopHeartbeat();
  });

  it("uses default heartbeatIntervalMs (30000) when not provided", async () => {
    const r = new ServiceRegistrar(nats as any, {
      serviceCode: "x",
      baseUrl: "http://x",
      endpoints: {},
    });
    r.startHeartbeat();
    r.stopHeartbeat();
  });

  it("uses healthCheckFn when provided", async () => {
    const healthCheckFn = vi.fn(async () => ({
      http_healthy: false,
      checks: { db: { ok: false, error: "connection refused" } },
    }));
    registrar = new ServiceRegistrar(nats as any, baseConfig, healthCheckFn);
    await registrar.sendHeartbeat();
    const payload = nats.publishEphemeralLossy.mock.calls[0][1];
    expect(payload.http_healthy).toBe(false);
    expect(payload.checks.db.ok).toBe(false);
    expect(payload.checks.db.error).toBe("connection refused");
    expect(healthCheckFn).toHaveBeenCalledTimes(1);
  });

  it("nats_connected reflects NatsClient.isConnected() result", async () => {
    nats.isConnected = vi.fn(() => false);
    await registrar.sendHeartbeat();
    const payload = nats.publishEphemeralLossy.mock.calls[0][1];
    expect(payload.nats_connected).toBe(false);
  });
});
