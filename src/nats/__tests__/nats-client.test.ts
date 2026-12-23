import { describe, it, expect, vi, beforeEach, afterEach, mock } from "bun:test";

// Mock functions are plain module-scope constants: bun evaluates mock.module
// factories lazily on first access, so no hoisting dance is needed.
const mocks = (() => {
  const mockPublish = vi.fn();
  const mockSubscribe = vi.fn();
  const mockClose = vi.fn(async () => {});
  const mockJsPublish = vi.fn(async () => ({ seq: 42 }));
  const mockConsumersAdd = vi.fn(async () => ({}));
  const mockConsumersInfo = vi.fn(async () => ({ config: {} }));
  const mockConsumersUpdate = vi.fn(async () => ({}));
  const mockConsumersDelete = vi.fn(async () => true);
  const mockConsumerFetch = vi.fn();
  const mockConsumersGet = vi.fn(async () => ({ fetch: mockConsumerFetch }));
  const mockJetstream = vi.fn(() => ({ publish: mockJsPublish, consumers: { get: mockConsumersGet } }));
  const mockJetstreamManager = vi.fn(async () => ({ consumers: { add: mockConsumersAdd, info: mockConsumersInfo, update: mockConsumersUpdate, delete: mockConsumersDelete } }));
  const mockRequest = vi.fn(async () => ({ data: new Uint8Array(0) }));
  const nc = {
    close: mockClose,
    isClosed: vi.fn(() => false),
    publish: mockPublish,
    subscribe: mockSubscribe,
    request: mockRequest,
  };
  const mockConnect = vi.fn(async () => nc);
  return { mockPublish, mockSubscribe, mockClose, mockJsPublish, mockConsumersAdd, mockConsumersInfo, mockConsumersUpdate, mockConsumersDelete, mockConsumerFetch, mockConsumersGet, mockJetstream, mockJetstreamManager, mockRequest, mockConnect, nc };
})();

mock.module("@nats-io/transport-node", () => ({
  connect: mocks.mockConnect,
  // MsgHdrs stand-in faithful to real nats.js: CASE-SENSITIVE verbatim
  // get/set. A previous version normalized keys to lowercase, masking the
  // real library's behaviour — that is the exact bug this must not hide.
  headers: () => {
    const map = new Map<string, string[]>();
    return {
      get: (k: string) => map.get(k)?.[0],
      set: (k: string, v: string) => map.set(k, [v]),
      append: (k: string, v: string) => map.set(k, [...(map.get(k) ?? []), v]),
      keys: () => [...map.keys()],
      delete: (k: string) => map.delete(k),
      [Symbol.iterator]: function* () {
        yield* map.entries();
      },
    };
  },
}));

// Keep the real module for AckPolicy/JetStreamApiError; only the two
// client factories are faked (v3: standalone functions, not nc methods).
mock.module("@nats-io/jetstream", () => ({
  jetstream: mocks.mockJetstream,
  jetstreamManager: mocks.mockJetstreamManager,
}));

import { NatsClient } from "../nats-client.js";
import { connect as natsConnect, headers as natsHeaders } from "@nats-io/transport-node";
import { extJsonParse, extJsonStringify } from "../../json/ext-json.js";
import { isEnvelope, openEnvelope, sealEnvelope } from "../message-envelope.js";
import { deriveMessageKey, MESSAGE_KEY_PART_A, MessageKeyProvider, setMessageKeyProvider, type MessageKeyMaterial } from "../message-key-provider.js";
import { serializeAuthUserToHeaders } from "../../auth/auth-user-serializer.js";
import { initAuthConfig, loadAuthConfig, resetAuthConfigForTest } from "../../auth/auth-config-cache.js";
import { AuthMode, type AuthConfig, type AuthUser } from "../../auth/types.js";
import { logger } from "../../lifecycle/logger.js";

async function readyProvider(): Promise<MessageKeyProvider> {
  const provider = new MessageKeyProvider(async () => ({
    generation: 7,
    generations: { "7": "test-partb-material" },
  }));
  await provider.refresh();
  return provider;
}

function resetPlaintextWarningForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("primebrick.sdk.message-key-plaintext-warned")];
}

describe("NatsClient", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Reset singleton state via close
    NatsClient.close();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
  });

  it("getConnection returns a connection and connects once (singleton)", async () => {
    const nc1 = await NatsClient.getConnection();
    const nc2 = await NatsClient.getConnection();
    expect(nc1).toBe(nc2);
    expect(natsConnect).toHaveBeenCalledTimes(1);
  });

  it("getJetStream throws before getConnection()", async () => {
    expect(() => NatsClient.getJetStream()).toThrow(/not initialized/);
  });

  it("getJetStream returns a JetStream client after getConnection()", async () => {
    await NatsClient.getConnection();
    const js = NatsClient.getJetStream();
    expect(js).toBeDefined();
  });

  it("close() nullifies the singleton so next getConnection reconnects", async () => {
    await NatsClient.getConnection();
    await NatsClient.close();
    expect(natsConnect).toHaveBeenCalledTimes(1);
    await NatsClient.getConnection();
    expect(natsConnect).toHaveBeenCalledTimes(2);
  });

  it("close() is a no-op when no connection exists", async () => {
    await expect(NatsClient.close()).resolves.toBeUndefined();
  });
});

describe("NatsClient.publishEphemeralLossy", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setMessageKeyProvider(null);
    resetAuthConfigForTest();
    resetPlaintextWarningForTest();
    NatsClient.close();
  });

  it("fail-closed without key provider: publish throws, nothing reaches the wire", async () => {
    await NatsClient.getConnection();
    await expect(
      NatsClient.publishEphemeralLossy("legacy.subject", { secret_field: "plaintext-value" }),
    ).rejects.toThrow("MESSAGE_KEY_PROVIDER_UNAVAILABLE");
    expect(mocks.mockPublish).not.toHaveBeenCalled();
  });

  it("seals payload and sensitive x-user headers when the key provider is ready", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    await NatsClient.getConnection();
    await NatsClient.publishEphemeralLossy(
      "encrypted.subject",
      { secret_field: "topsecret-value", count: 42n },
      { "x-user-id": "user-123", "X-User-Email": "user@example.com", "x-job-run-id": "run-1" },
    );

    const [, payload, opts] = mocks.mockPublish.mock.calls[0];
    const wireText = new TextDecoder().decode(payload);
    expect(wireText).not.toContain("topsecret-value");
    expect(wireText).not.toContain("secret_field");
    expect(wireText).not.toContain("user-123");
    expect(wireText).not.toContain("user@example.com");
    expect(opts.headers.get("x-user-id")).toBeUndefined();
    expect(opts.headers.get("X-User-Email")).toBeUndefined();
    expect(opts.headers.get("x-job-run-id")).toBe("run-1");

    const parsed = extJsonParse(wireText);
    expect(isEnvelope(parsed)).toBe(true);
    const opened = await openEnvelope(parsed as never, (generation) => provider.keyForGeneration(generation));
    expect(opened.payload).toEqual({ secret_field: "topsecret-value", count: 42n });
    expect(opened.headers).toEqual({ "x-user-id": "user-123", "X-User-Email": "user@example.com" });
  });

  it("seals configured auth-user header names — identity never travels cleartext", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const config: AuthConfig = {
      mode: AuthMode.GATEWAY,
      roles_path: "roles",
      oidc: {},
      gateway: {
        secret: "shield-secret",
        secret_header_name: "x-client-shield-secret",
        headers: { user_id: "auth-principal", permissions: "auth-permissions" },
      },
      enable_email_verification_check: false,
      enable_webauthn: false,
      passkey_required: false,
      enable_mfa: false,
    };
    initAuthConfig({ load: async () => config });
    await loadAuthConfig();
    const user: AuthUser = {
      id: "user-custom",
      idp_code: "idp-subject",
      email: null,
      name: null,
      roles: [],
      permissions: new Set(["test.permission"]),
      isAdmin: false,
      isSystem: false,
      idp_org: null,
      idp_username: null,
    };
    const authHeaders = serializeAuthUserToHeaders(user, config);

    await NatsClient.getConnection();
    await NatsClient.publishEphemeralLossy("encrypted.custom-headers", { ok: true }, authHeaders);

    const [, payload, opts] = mocks.mockPublish.mock.calls[0];
    expect(opts.headers.get("auth-principal")).toBeUndefined();
    expect(opts.headers.get("auth-permissions")).toBeUndefined();
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(payload)) as never, (generation) =>
      provider.keyForGeneration(generation),
    );
    expect((opened.headers as Record<string, string>)["auth-principal"]).toBe("user-custom");
    expect((opened.headers as Record<string, string>)["auth-permissions"]).toBe("test.permission");
  });

  it("serializes payload with extJsonStringify inside the sealed envelope", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    await NatsClient.getConnection();
    await NatsClient.publishEphemeralLossy("test.subject", { id: 42n, name: "test" });
    expect(mocks.mockPublish).toHaveBeenCalledTimes(1);
    const [subject, payload] = mocks.mockPublish.mock.calls[0];
    expect(subject).toBe("test.subject");
    expect(payload).toBeInstanceOf(Uint8Array);
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(payload)) as never, (g) => provider.keyForGeneration(g));
    expect((opened.payload as { id: bigint }).id).toBe(42n);
    expect((opened.payload as { name: string }).name).toBe("test");
  });

  it("serializes bigint values correctly inside the sealed envelope (round-trip)", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    await NatsClient.getConnection();
    const data = { count: 9007199254740993n, nested: { value: 123n } };
    await NatsClient.publishEphemeralLossy("bigint.subject", data);
    const payload = mocks.mockPublish.mock.calls[0][1] as Uint8Array;
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(payload)) as never, (g) => provider.keyForGeneration(g));
    expect((opened.payload as typeof data).count).toBe(9007199254740993n);
    expect((opened.payload as typeof data).nested.value).toBe(123n);
  });
});

describe("NatsClient.publish", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setMessageKeyProvider(null);
    resetAuthConfigForTest();
    NatsClient.close();
  });

  it("seals durable JetStream publishes with the current generation and returns the stream sequence", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    await NatsClient.getConnection();
    const seq = await NatsClient.publish(
      "durable.subject",
      { secret_field: "durable-secret", entity_id: 99n },
      { "x-user-id": "user-456", "x-job-run-id": "run-2" },
    );

    expect(seq).toBe(42n);
    expect(mocks.mockJsPublish).toHaveBeenCalledTimes(1);
    const [subject, payload, opts] = mocks.mockJsPublish.mock.calls[0];
    expect(subject).toBe("durable.subject");
    const wireText = new TextDecoder().decode(payload);
    expect(wireText).not.toContain("durable-secret");
    expect(wireText).not.toContain("user-456");
    expect(opts.headers.get("x-user-id")).toBeUndefined();
    expect(opts.headers.get("x-job-run-id")).toBe("run-2");

    const parsed = extJsonParse(wireText);
    expect(isEnvelope(parsed)).toBe(true);
    const opened = await openEnvelope(parsed as never, (generation) => provider.keyForGeneration(generation));
    expect(opened.payload).toEqual({ secret_field: "durable-secret", entity_id: 99n });
    expect(opened.headers).toEqual({ "x-user-id": "user-456" });
  });
});

describe("NatsClient.jetstreamSubscribe encryption", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setMessageKeyProvider(null);
    resetAuthConfigForTest();
    mocks.mockConsumerFetch.mockReset();
    NatsClient.close();
  });

  function fakeJsMsg(data: Uint8Array, hdrs?: ReturnType<typeof natsHeaders>) {
    return {
      subject: "durable.subject",
      data,
      headers: hdrs,
      seq: 77,
      info: { deliveryCount: 0 },
      working: vi.fn(),
      ack: vi.fn(),
      nak: vi.fn(),
      term: vi.fn(),
    };
  }

  function endlessAfterFirst(first: ReturnType<typeof fakeJsMsg>) {
    mocks.mockConsumerFetch
      .mockImplementationOnce(async () => ({
        async *[Symbol.asyncIterator]() { yield first; },
      }))
      .mockImplementation(async () => new Promise(() => {}));
  }

  it("opens durable payloads before verify/handler and merges sealed auth headers", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    const outer = natsHeaders();
    outer.set("traceparent", "00-test-trace");
    const wire = await sealEnvelope(current!.key, current!.generation, { durable_secret: "sealed-durable" }, { "x-user-id": "user-js" });
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer);
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => {});
    const verify = vi.fn(async () => undefined);

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      verify,
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handle.close();

    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][0].headers.get("x-user-id")).toBe("user-js");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toEqual({ durable_secret: "sealed-durable" });
    expect(handler.mock.calls[0][1].headers.get("x-user-id")).toBe("user-js");
    expect(handler.mock.calls[0][1].headers.get("traceparent")).toBe("00-test-trace");
    expect(msg.ack).toHaveBeenCalledTimes(1);
  });

  it("terminates tampered durable ciphertext without delivering it", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    const wire = extJsonParse(await sealEnvelope(current!.key, current!.generation, { durable_secret: "sealed-durable" }, {})) as {
      enc: number;
      gen: number;
      iv: string;
      data: string;
    };
    wire.data = wire.data.slice(0, 4) + (wire.data[4] === "A" ? "B" : "A") + wire.data.slice(5);
    const msg = fakeJsMsg(new TextEncoder().encode(extJsonStringify(wire)));
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => {});
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await handle.close();

    expect(handler).not.toHaveBeenCalled();
    expect(msg.term).toHaveBeenCalledTimes(1);
    expect(msg.ack).not.toHaveBeenCalled();

    // Security evidence: the term()+return path bypasses the outer error
    // logger, so the violation MUST surface as its own structured security
    // event — metadata only, never payload/ciphertext material.
    const securityLogs = errorSpy.mock.calls.filter(
      ([msg]) => typeof msg === "string" && msg.includes("terminal message rejection"),
    );
    expect(securityLogs).toHaveLength(1);
    const meta = securityLogs[0][1] as Record<string, unknown>;
    expect(meta.security_event).toBe("nats_message_integrity_violation");
    expect(meta.error_code).toBe("MESSAGE_INTEGRITY_VIOLATION");
    expect(meta.stream).toBe("SVC");
    expect(meta.durable).toBe("svc-durable");
    expect(meta.stream_sequence).toBe(77);
    expect(meta.key_generation).toBe(Number(current!.generation));
    expect(meta.subject).toBe("durable.subject");
    expect(meta.tags).toEqual(expect.arrayContaining(["nats", "security"]));
    const serializedMeta = extJsonStringify(meta);
    expect(serializedMeta).not.toContain("sealed-durable");
    expect(serializedMeta).not.toContain("durable_secret");
    errorSpy.mockRestore();
  });

  it("refresh-heals-stale-cache: one foreground vault refresh lets a stale-cache consumer decode, deliver and ack — with no premature failure result", async () => {
    // The vault rotates to generation 8 AFTER this consumer cached generation 7.
    // A fire sealed under generation 8 must not be terminal and must not emit
    // any failure result: the foreground refresh heals the cache and the
    // message follows the normal delivery path.
    let material: MessageKeyMaterial = { generation: 7, generations: { "7": "test-partb-material-7" } };
    const provider = new MessageKeyProvider(async () => material);
    await provider.refresh();
    expect(provider.keyForGeneration(8)).toBeNull();
    setMessageKeyProvider(provider);
    material = { generation: 8, generations: { "7": "test-partb-material-7", "8": "test-partb-material-8" } };

    const gen8Key = await deriveMessageKey(MESSAGE_KEY_PART_A, "test-partb-material-8", 8);
    const wire = await sealEnvelope(gen8Key, 8, { durable_secret: "sealed-with-gen-8" }, {});
    const outer = natsHeaders();
    outer.set("x-job-schedule-subject", "jobs.schedule.chancellor.test-schedule");
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer);
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => {});

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toEqual({ durable_secret: "sealed-with-gen-8" });
    expect(msg.ack).toHaveBeenCalledTimes(1);
    expect(msg.nak).not.toHaveBeenCalled();
    expect(msg.term).not.toHaveBeenCalled();

    // The false-failure regression assertion: at no point may a failed
    // decrypt result reach the wire for a fire that later succeeds —
    // the only result published is the success after the handler ran.
    const resultPublishes = mocks.mockJsPublish.mock.calls.filter(([subject]) => subject === "jobs.result.durable.subject");
    expect(resultPublishes).toHaveLength(1);
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(resultPublishes[0]![1] as Uint8Array)) as never, (g) =>
      provider.keyForGeneration(g),
    );
    const resultPayload = opened.payload as { status?: string; error_code?: string };
    expect(resultPayload.status).toBe("succeeded");
    expect(resultPayload.error_code).toBeUndefined();
  });

  it("unknown-after-refresh-is-terminal: a ready vault still lacking the generation terms exactly once with a precise MESSAGE_KEY_GENERATION_UNKNOWN result", async () => {
    const provider = await readyProvider(); // vault knows generation 7 only — generation 37 never exists
    setMessageKeyProvider(provider);
    const foreignKey = await deriveMessageKey(MESSAGE_KEY_PART_A, "foreign-partb-material", 37);
    const wire = await sealEnvelope(foreignKey, 37, { durable_secret: "undecryptable-poison" }, {});
    const outer = natsHeaders();
    outer.set("x-job-schedule-subject", "jobs.schedule.chancellor.poison-schedule");
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer);
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => {});
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    expect(handler).not.toHaveBeenCalled();
    expect(msg.term).toHaveBeenCalledTimes(1);
    expect(msg.nak).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();

    // Security evidence: metadata only, same contract as the integrity path.
    const securityLogs = errorSpy.mock.calls.filter(
      ([entry]) => typeof entry === "string" && entry.includes("terminal message rejection"),
    );
    expect(securityLogs).toHaveLength(1);
    const meta = securityLogs[0]![1] as Record<string, unknown>;
    expect(meta.security_event).toBe("nats_message_key_generation_unknown");
    expect(meta.error_code).toBe("MESSAGE_KEY_GENERATION_UNKNOWN");
    expect(meta.key_generation).toBe(37);
    expect(meta.stream).toBe("SVC");
    expect(meta.durable).toBe("svc-durable");
    expect(meta.stream_sequence).toBe(77);
    expect(meta.subject).toBe("durable.subject");
    expect(meta.tags).toEqual(expect.arrayContaining(["nats", "security"]));
    const serializedMeta = extJsonStringify(meta);
    expect(serializedMeta).not.toContain("undecryptable-poison");
    expect(serializedMeta).not.toContain("durable_secret");

    // Exactly one governed failure result, with the precise wire code —
    // never the legacy umbrella MESSAGE_DECRYPT_FAILED.
    const resultPublishes = mocks.mockJsPublish.mock.calls.filter(([subject]) => subject === "jobs.result.durable.subject");
    expect(resultPublishes).toHaveLength(1);
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(resultPublishes[0]![1] as Uint8Array)) as never, (g) =>
      provider.keyForGeneration(g),
    );
    const resultPayload = opened.payload as Record<string, unknown>;
    expect(resultPayload.status).toBe("failed");
    expect(resultPayload.error_code).toBe("MESSAGE_KEY_GENERATION_UNKNOWN");
    expect(resultPayload.error_detail).toBe("MESSAGE_KEY_GENERATION_UNKNOWN: no key available for generation 37");
    expect(Number(resultPayload.fire_seq)).toBe(77);
    expect(resultPayload.schedule_subject).toBe("jobs.schedule.chancellor.poison-schedule");
    expect(resultPayload.target).toBe("durable.subject");
    expect(resultPayload.duration_ms).toBeUndefined();
    errorSpy.mockRestore();
  });

  it("refresh-read-failure-stays-transient: a failing vault read naks, never terms, and emits no decrypt-failure result", async () => {
    let failReads = false;
    const provider = new MessageKeyProvider(async () => {
      if (failReads) throw new Error("vault read unavailable");
      return { generation: 7, generations: { "7": "test-partb-material" } };
    });
    await provider.refresh();
    setMessageKeyProvider(provider);
    failReads = true;

    const foreignKey = await deriveMessageKey(MESSAGE_KEY_PART_A, "foreign-partb-material", 37);
    const wire = await sealEnvelope(foreignKey, 37, { durable_secret: "undecryptable-poison" }, {});
    const outer = natsHeaders();
    outer.set("x-job-schedule-subject", "jobs.schedule.chancellor.poison-schedule");
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer);
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => {});

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    // Unproven state — redelivery is still the correct outcome: nak, never
    // term, and above all no failure result, because a later healthy read
    // could still heal this message and a false terminal row would be a lie.
    expect(handler).not.toHaveBeenCalled();
    expect(msg.nak).toHaveBeenCalledTimes(1);
    expect(msg.term).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    const resultPublishes = mocks.mockJsPublish.mock.calls.filter(([subject]) => subject === "jobs.result.durable.subject");
    expect(resultPublishes).toHaveLength(0);
  });
});

describe("NatsClient.jetstreamSubscribe consumer convergence", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setMessageKeyProvider(null);
    resetAuthConfigForTest();
    mocks.mockConsumerFetch.mockReset();
    mocks.mockConsumersAdd.mockReset();
    mocks.mockConsumersInfo.mockReset();
    mocks.mockConsumersUpdate.mockReset();
    mocks.mockConsumersDelete.mockReset();
    mocks.mockConsumersAdd.mockResolvedValue({});
    NatsClient.close();
  });

  function fakeJsMsg(data: Uint8Array, hdrs?: ReturnType<typeof natsHeaders>, deliveryCount = 1) {
    return {
      subject: "durable.subject",
      data,
      headers: hdrs,
      seq: 77,
      info: { deliveryCount },
      working: vi.fn(),
      ack: vi.fn(),
      nak: vi.fn(),
      term: vi.fn(),
    };
  }

  function endlessAfterFirst(first: ReturnType<typeof fakeJsMsg>) {
    mocks.mockConsumerFetch
      .mockImplementationOnce(async () => ({
        async *[Symbol.asyncIterator]() { yield first; },
      }))
      .mockImplementation(async () => new Promise(() => {}));
  }

  function alreadyExists() {
    mocks.mockConsumersAdd.mockRejectedValue({ api_error: { err_code: 10148 }, message: "consumer already exists" });
  }

  async function sealedJobMsg(deliveryCount: number) {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    const wire = await sealEnvelope(current!.key, current!.generation, { job_secret: "convergence-test" }, {});
    const outer = natsHeaders();
    outer.set("x-job-schedule-subject", "jobs.schedule.chancellor.exhaustion-schedule");
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer, deliveryCount);
    endlessAfterFirst(msg);
    return { msg, provider };
  }

  it("config-drift-is-converged: existing durable with drifted max_deliver is updated in place — never deleted", async () => {
    alreadyExists();
    mocks.mockConsumersInfo.mockResolvedValue({
      config: { filter_subject: "durable.subject", max_deliver: -1, ack_wait: 30e9, max_ack_pending: 1000 },
    } as never);
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler: vi.fn(async () => {}),
    });
    await handle.close();
    expect(mocks.mockConsumersInfo).toHaveBeenCalledWith("SVC", "svc-durable");
    expect(mocks.mockConsumersUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.mockConsumersUpdate).toHaveBeenCalledWith("SVC", "svc-durable", { max_deliver: 5 });
    expect(mocks.mockConsumersDelete).not.toHaveBeenCalled();
  });

  it("in-config-consumer-not-touched: live config already matching the declaration converges nothing (idempotent reboot)", async () => {
    alreadyExists();
    mocks.mockConsumersInfo.mockResolvedValue({
      config: { filter_subject: "durable.subject", max_deliver: 5, ack_wait: 30e9, max_ack_pending: 1000 },
    } as never);
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler: vi.fn(async () => {}),
    });
    await handle.close();
    expect(mocks.mockConsumersUpdate).not.toHaveBeenCalled();
    expect(mocks.mockConsumersDelete).not.toHaveBeenCalled();
  });

  it("undeclared-fields-not-converged: a field the call site does not declare is never part of the delta", async () => {
    alreadyExists();
    mocks.mockConsumersInfo.mockResolvedValue({
      config: { filter_subject: "durable.subject", max_deliver: -1, max_ack_pending: 500 },
    } as never);
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler: vi.fn(async () => {}),
    });
    await handle.close();
    expect(mocks.mockConsumersUpdate).toHaveBeenCalledTimes(1);
    const delta = mocks.mockConsumersUpdate.mock.calls[0]![2] as Record<string, unknown>;
    expect(delta).toEqual({ max_deliver: 5 });
    expect("max_ack_pending" in delta).toBe(false);
  });

  it("convergence-failure-is-nonfatal: a rejecting update logs the error and the subscription is still established", async () => {
    alreadyExists();
    mocks.mockConsumersInfo.mockResolvedValue({
      config: { filter_subject: "durable.subject", max_deliver: -1 },
    } as never);
    mocks.mockConsumersUpdate.mockRejectedValue(new Error("update rejected by server"));
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler: vi.fn(async () => {}),
    });
    await handle.close();
    // Subscription established despite the failure — the consumer fetch loop started.
    expect(mocks.mockConsumersGet).toHaveBeenCalledWith("SVC", "svc-durable");
    const convergenceErrors = errorSpy.mock.calls.filter(
      ([entry]) => typeof entry === "string" && entry.includes("convergence"),
    );
    expect(convergenceErrors).toHaveLength(1);
    expect(mocks.mockConsumersDelete).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("last-delivery-throw-is-terminal: handler error at the delivery budget exhausts visibly — term, single EXHAUSTED result, no nak", async () => {
    const { msg, provider } = await sealedJobMsg(5);
    const handler = vi.fn(async () => { throw new Error("deterministic boom"); });
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(msg.term).toHaveBeenCalledTimes(1);
    expect(msg.nak).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();

    const exhaustionLogs = errorSpy.mock.calls.filter(
      ([entry]) => typeof entry === "string" && entry.includes("delivery exhaustion"),
    );
    expect(exhaustionLogs).toHaveLength(1);
    const meta = exhaustionLogs[0]![1] as Record<string, unknown>;
    expect(meta.stream).toBe("SVC");
    expect(meta.durable).toBe("svc-durable");
    expect(meta.stream_sequence).toBe(77);
    expect(extJsonStringify(meta)).not.toContain("convergence-test");

    // Exactly ONE result — the exhaustion one. A HANDLER_ERROR result on top
    // would double-publish for a single fire.
    const resultPublishes = mocks.mockJsPublish.mock.calls.filter(([subject]) => subject === "jobs.result.durable.subject");
    expect(resultPublishes).toHaveLength(1);
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(resultPublishes[0]![1] as Uint8Array)) as never, (g) =>
      provider.keyForGeneration(g),
    );
    const resultPayload = opened.payload as Record<string, unknown>;
    expect(resultPayload.status).toBe("failed");
    expect(resultPayload.error_code).toBe("MESSAGE_DELIVERY_EXHAUSTED");
    expect(String(resultPayload.error_detail)).toContain("MESSAGE_DELIVERY_EXHAUSTED");
    expect(String(resultPayload.error_detail)).toContain("deterministic boom");
    errorSpy.mockRestore();
  });

// ─── GAP-2 / D8 (ratified 2026-12-08) — classified cause propagation ────
// At delivery-budget exhaustion the terminal error is inspected: transport
// errors self-classify by code-at-message-head (the wire convention). A
// provable cause embeds `cause:<CODE>` in the detail so the failure budget
// attributes the truthful class; an unproven error is never re-labelled.
describe("NatsClient.jetstreamSubscribe delivery-exhaustion cause chain (GAP-2)", async () => {
  it("crypto-caused exhaustion embeds the classified cause — the budget can attribute platform_crypto", async () => {
    const { msg, provider } = await sealedJobMsg(5);
    const handler = vi.fn(async () => { throw new Error("MESSAGE_DECRYPT_FAILED: envelope integrity check failed"); });
    vi.spyOn(logger, "error").mockImplementation(() => {});
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    const resultPublishes = mocks.mockJsPublish.mock.calls.filter(([subject]) => subject === "jobs.result.durable.subject");
    expect(resultPublishes).toHaveLength(1);
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(resultPublishes[0]![1] as Uint8Array)) as never, (g) =>
      provider.keyForGeneration(g),
    );
    const resultPayload = opened.payload as Record<string, unknown>;
    expect(resultPayload.error_code).toBe("MESSAGE_DELIVERY_EXHAUSTED");
    expect(String(resultPayload.error_detail)).toContain("cause:MESSAGE_DECRYPT_FAILED");
  });

  it("unproven-cause exhaustion stays bare — never re-labelled (the original design invariant)", async () => {
    const { msg, provider } = await sealedJobMsg(5);
    const handler = vi.fn(async () => { throw new Error("deterministic boom"); });
    vi.spyOn(logger, "error").mockImplementation(() => {});
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    const resultPublishes = mocks.mockJsPublish.mock.calls.filter(([subject]) => subject === "jobs.result.durable.subject");
    expect(resultPublishes).toHaveLength(1);
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(resultPublishes[0]![1] as Uint8Array)) as never, (g) =>
      provider.keyForGeneration(g),
    );
    const resultPayload = opened.payload as Record<string, unknown>;
    expect(String(resultPayload.error_detail)).not.toContain("cause:");
  });
});

  it("mid-delivery-throw-stays-transient: handler error below the budget naks exactly as today", async () => {
    const { msg, provider } = await sealedJobMsg(3);
    const handler = vi.fn(async () => { throw new Error("maybe transient"); });
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      consumer: { maxDeliver: 5 },
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    expect(msg.nak).toHaveBeenCalledTimes(1);
    expect(msg.term).not.toHaveBeenCalled();
    const resultPublishes = mocks.mockJsPublish.mock.calls.filter(([subject]) => subject === "jobs.result.durable.subject");
    expect(resultPublishes).toHaveLength(1);
    const opened = await openEnvelope(extJsonParse(new TextDecoder().decode(resultPublishes[0]![1] as Uint8Array)) as never, (g) =>
      provider.keyForGeneration(g),
    );
    expect((opened.payload as Record<string, unknown>).error_code).toBe("HANDLER_ERROR");
  });

  it("no-maxDeliver-declared-no-escalation: without a declared budget, high delivery counts still nak — unlimited semantics preserved", async () => {
    const { msg } = await sealedJobMsg(9);
    const handler = vi.fn(async () => { throw new Error("boom"); });
    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.close();

    expect(msg.nak).toHaveBeenCalledTimes(1);
    expect(msg.term).not.toHaveBeenCalled();
  });
});

async function flushAsyncProcessing(attempts = 40): Promise<void> {
  for (let i = 0; i < attempts; i++) await new Promise((resolve) => setImmediate(resolve));
}

// Poll a condition with real time: bun's native crypto completes in
// wall-clock time, not event-loop ticks — a fixed setImmediate count is a
// race, not a wait. Bounded; throws on timeout so a genuinely dead pipeline
// still fails the test instead of passing vacuously.
async function waitUntil(condition: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil: condition never became true");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("NatsClient.subscribe", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setMessageKeyProvider(null);
    resetAuthConfigForTest();
    NatsClient.close();
  });

  it("calls handler with parsed message (bigint preserved)", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const key = await provider.currentKey();
    const handler = vi.fn();
    const wire = await sealEnvelope(key.key, key.generation, { id: 99n, action: "create" }, {});
    const testMsg = {
      data: new TextEncoder().encode(wire),
      reply: "",
      subject: "test.subject",
      sid: 1,
    };
    const asyncIterable = {
      async *[Symbol.asyncIterator]() {
        yield testMsg;
      },
    };
    mocks.mockSubscribe.mockReturnValue(asyncIterable);
    await NatsClient.getConnection();
    await NatsClient.subscribe("test.subject", handler);
    await waitUntil(() => handler.mock.calls.length > 0);

    expect(handler).toHaveBeenCalledTimes(1);
    const [parsed] = handler.mock.calls[0];
    expect(parsed.id).toBe(99n);
    expect(parsed.action).toBe("create");
  });

  it("opens encrypted messages before the handler and merges sensitive headers", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    const outerHeaders = natsHeaders();
    outerHeaders.set("x-job-run-id", "run-9");
    const wire = await sealEnvelope(current!.key, current!.generation, { secret_field: "sealed-value" }, { "x-user-id": "user-999" });
    const handler = vi.fn();
    const testMsg = {
      data: new TextEncoder().encode(wire),
      headers: outerHeaders,
      reply: "",
      subject: "test.subject",
      sid: 1,
    };
    mocks.mockSubscribe.mockReturnValue({
      async *[Symbol.asyncIterator]() { yield testMsg; },
    });

    await NatsClient.getConnection();
    await NatsClient.subscribe("test.subject", handler);
    await waitUntil(() => handler.mock.calls.length > 0);

    expect(handler).toHaveBeenCalledTimes(1);
    const [data, raw] = handler.mock.calls[0];
    expect(data).toEqual({ secret_field: "sealed-value" });
    expect(raw.headers.get("x-user-id")).toBe("user-999");
    expect(raw.headers.get("x-job-run-id")).toBe("run-9");
  });

  it("passes a closed decrypted view to the handler — ciphertext unreachable through it", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    const wire = await sealEnvelope(current!.key, current!.generation, { secret_field: "sealed-value" }, { "x-user-id": "user-view" });
    const respond = vi.fn(() => true);
    const testMsg = {
      data: new TextEncoder().encode(wire),
      headers: natsHeaders(),
      reply: "reply.subject",
      subject: "test.subject",
      sid: 1,
      respond,
    };
    const handler = vi.fn();
    mocks.mockSubscribe.mockReturnValue({
      async *[Symbol.asyncIterator]() { yield testMsg; },
    });

    await NatsClient.getConnection();
    await NatsClient.subscribe("test.subject", handler);
    await waitUntil(() => handler.mock.calls.length > 0);

    expect(handler).toHaveBeenCalledTimes(1);
    const [, view] = handler.mock.calls[0] as [unknown, {
      data: Uint8Array;
      string: () => string;
      respond: () => boolean;
      subject: string;
      reply: string;
    }];
    expect(extJsonParse(new TextDecoder().decode(view.data))).toEqual({ secret_field: "sealed-value" });
    expect(view.string()).not.toBe(wire);
    view.respond();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(view.subject).toBe("test.subject");
    expect(view.reply).toBe("reply.subject");
  });

  it("never delivers a tampered encrypted message to the handler", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    const wire = extJsonParse(await sealEnvelope(current!.key, current!.generation, { secret_field: "sealed-value" }, {})) as {
      enc: number;
      gen: number;
      iv: string;
      data: string;
    };
    wire.data = wire.data.slice(0, 4) + (wire.data[4] === "A" ? "B" : "A") + wire.data.slice(5);
    const handler = vi.fn();
    mocks.mockSubscribe.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield { data: new TextEncoder().encode(extJsonStringify(wire)), reply: "", subject: "test.subject", sid: 1 };
      },
    });

    await NatsClient.getConnection();
    await NatsClient.subscribe("test.subject", handler);
    // negative assertion: real-time grace for the pipeline to (not) deliver —
    // a pollable positive signal does not exist by construction here.
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(handler).not.toHaveBeenCalled();
  });

  it("handles empty msg.data by calling handler with null", async () => {
    const handler = vi.fn();
    const testMsg = {
      data: new Uint8Array(0),
      reply: "",
      subject: "test.subject",
      sid: 1,
    };
    const asyncIterable = {
      async *[Symbol.asyncIterator]() {
        yield testMsg;
      },
    };
    mocks.mockSubscribe.mockReturnValue(asyncIterable);

    await NatsClient.getConnection();
    await NatsClient.subscribe("test.subject", handler);

    await waitUntil(() => handler.mock.calls.length > 0);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toBeNull();
  });
});
