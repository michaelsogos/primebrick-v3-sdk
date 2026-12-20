/**
 * TOC-6 — SDK nats-client defect cluster (campaign row 17, TIC-6 verified).
 *
 * End-user contract encoded — user decisions ratified 2026-12-09:
 *
 * (a) lease shadow + compare-and-delete — user direction "(i)". A transient
 *     handler failure MUST release the dedupe lease so the redelivery
 *     reprocesses fresh instead of deferring and burning a maxDeliver
 *     attempt without processing. The release must be conditional: a lease
 *     since overwritten by a concurrent owner is NOT ours to delete.
 *     Pre-fix the outer-catch release NEVER fires: the inner `let` shadows
 *     the hoisted binding, so every transient failure burns two of the
 *     fire's finite delivery attempts.
 *
 * (b) malformed non-JSON plaintext — deterministic poison MUST terminate,
 *     not nak-loop. Garbage bytes are not valid ext-json, so extJsonParse
 *     throws a raw SyntaxError BEFORE the typed rejection — the consumer's
 *     instanceof classification never matches and the message redelivers
 *     forever, mislabeled MESSAGE_DECRYPT_FAILED. The codec must classify
 *     unparseable inbound as the plaintext violation it is.
 *
 * (c) fire attempt count in the result contract — user direction "voglio
 *     vedere 1, tentativi non retry": the result message must carry the
 *     FIRE's delivery count (1-based: 1 = first try), because the recorder
 *     otherwise writes the delivery count of the RESULT message — a number
 *     that is always 1 and answers a question nobody asks.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => {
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
  const nc = {
    close: mockClose,
    isClosed: vi.fn(() => false),
    publish: mockPublish,
    subscribe: mockSubscribe,
    request: vi.fn(async () => ({ data: new Uint8Array(0) })),
  };
  const mockConnect = vi.fn(async () => nc);
  // Controllable fake redis — the dedupe lease backend. `store` simulates
  // the real keyspace so compare-and-delete semantics can be behavioral,
  // not just call-shape assertions.
  const redisStore = new Map<string, string>();
  const redisDel = vi.fn(async (key: string) => (redisStore.delete(key) ? 1 : 0));
  const redisEval = vi.fn(async (script: string, args: { keys: string[]; arguments: string[] }) => {
    // Mini-semantics of the compare-and-delete Lua the contract requires:
    // delete only when the stored value still equals ours.
    if (script.includes("compare") || script.includes("get") || script.length > 0) {
      const [key] = args.keys;
      const [expected] = args.arguments;
      if (redisStore.get(key) === expected) {
        redisStore.delete(key);
        return 1;
      }
      return 0;
    }
    return 0;
  });
  const redisSet = vi.fn(async (key: string, value: string, opts?: { NX?: boolean; PX?: number; XX?: boolean }) => {
    if (opts?.NX && redisStore.has(key)) return null;
    if (opts?.XX && !redisStore.has(key)) return null;
    redisStore.set(key, value);
    return "OK";
  });
  const redisGet = vi.fn(async (key: string) => redisStore.get(key) ?? null);
  const fakeRedis = { set: redisSet, get: redisGet, del: redisDel, eval: redisEval };
  return {
    mockPublish, mockSubscribe, mockClose, mockJsPublish, mockConsumersAdd, mockConsumersInfo,
    mockConsumersUpdate, mockConsumersDelete, mockConsumerFetch, mockConsumersGet, mockJetstream,
    mockJetstreamManager, mockConnect, nc,
    redisStore, redisDel, redisEval, redisSet, redisGet, fakeRedis,
  };
});

vi.mock("@nats-io/transport-node", () => ({
  connect: mocks.mockConnect,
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

vi.mock("@nats-io/jetstream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@nats-io/jetstream")>();
  return {
    ...actual,
    jetstream: mocks.mockJetstream,
    jetstreamManager: mocks.mockJetstreamManager,
  };
});

vi.mock("../../cache/redis-client.js", () => ({
  getRedisClient: () => mocks.fakeRedis,
  createRedisClient: async () => mocks.fakeRedis,
  closeRedisClient: async () => {},
}));

import { NatsClient } from "../nats-client.js";
import { headers as natsHeaders } from "@nats-io/transport-node";
import { extJsonParse, extJsonStringify } from "../../json/ext-json.js";
import { openEnvelope, sealEnvelope } from "../message-envelope.js";
import { deriveMessageKey, MESSAGE_KEY_PART_A, MessageKeyProvider, setMessageKeyProvider } from "../message-key-provider.js";
import { JOB_RUN_ID_HEADER } from "../job-contract.js";
import { resetAuthConfigForTest } from "../../auth/auth-config-cache.js";
import { logger } from "../../lifecycle/logger.js";

async function readyProvider(): Promise<MessageKeyProvider> {
  const provider = new MessageKeyProvider(async () => ({
    generation: 7,
    generations: { "7": "test-partb-material" },
  }));
  await provider.refresh();
  return provider;
}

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

async function decodePublishedResult(call: unknown[]): Promise<Record<string, unknown>> {
  const payload = call[1] as Uint8Array | string;
  const text = typeof payload === "string" ? payload : new TextDecoder().decode(payload);
  const parsed = extJsonParse(text) as Record<string, unknown>;
  // Result publications are envelope-sealed when the provider is ready.
  if (typeof parsed.gen === "number" || typeof parsed.gen === "bigint") {
    const key = await deriveMessageKey(MESSAGE_KEY_PART_A, "test-partb-material", Number(parsed.gen));
    const opened = await openEnvelope(parsed as never, () => key);
    return opened.payload as Record<string, unknown>;
  }
  return parsed;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.redisStore.clear();
  setMessageKeyProvider(null);
  resetAuthConfigForTest();
  mocks.mockConsumerFetch.mockReset();
  NatsClient.close();
});

describe("TOC-6 (a) — dedupe lease release on transient failure", async () => {
  it("a transient handler failure releases the lease so redelivery reprocesses fresh", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    const outer = natsHeaders();
    outer.set(JOB_RUN_ID_HEADER, "run-aaa");
    const wire = await sealEnvelope(current!.key, current!.generation, { x: 1 }, {});
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer, 1);
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => {
      throw new Error("transient downstream timeout");
    });

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await handle.close();

    // The failure path MUST release the lease — deferral against a dead
    // worker's key is what burns the fire's finite delivery budget.
    const leaseKey = "natsjs:dedupe:SVC:77";
    const released = mocks.redisDel.mock.calls.some(([k]) => k === leaseKey)
      || mocks.redisEval.mock.calls.some(([, args]) => (args as { keys: string[] }).keys[0] === leaseKey);
    expect(released).toBe(true);
    expect(mocks.redisStore.has(leaseKey)).toBe(false);
  });

  it("compare-and-delete: a lease overwritten by a concurrent owner is NOT deleted by our release", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    const outer = natsHeaders();
    outer.set(JOB_RUN_ID_HEADER, "run-bbb");
    const wire = await sealEnvelope(current!.key, current!.generation, { x: 1 }, {});
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer, 1);
    endlessAfterFirst(msg);
    const leaseKey = "natsjs:dedupe:SVC:77";
    // Simulate the concurrent-owner race at release time: the fake redis
    // eval applies real compare semantics, so a value that no longer
    // matches ours must survive. We capture our acquisition value first,
    // then overwrite before the failure release runs.
    let overwritten = false;
    mocks.redisSet.mockImplementation(async (key: string, value: string, opts?: { NX?: boolean; PX?: number; XX?: boolean }) => {
      if (opts?.NX && mocks.redisStore.has(key)) return null;
      if (opts?.XX && !mocks.redisStore.has(key)) return null;
      mocks.redisStore.set(key, value);
      if (!overwritten && opts?.NX) {
        overwritten = true;
        // A concurrent owner acquires after our value expired — same key,
        // different (later) timestamp value.
        queueMicrotask(() => mocks.redisStore.set(key, String(Number(value) + 99999)));
      }
      return "OK";
    });
    const handler = vi.fn(async () => {
      // Overwrite happens while the handler runs — before the release.
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("transient failure");
    });

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await handle.close();

    // The concurrent owner's lease must survive — deleting it would open
    // the door to a third concurrent processor.
    expect(mocks.redisStore.has(leaseKey)).toBe(true);
  });
});

describe("TOC-6 (b) — malformed plaintext terminates, never nak-loops", async () => {
  it("garbage bytes are terminal MESSAGE_PLAINTEXT_REJECTED — term once, never nak, handler never runs", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const outer = natsHeaders();
    outer.set(JOB_RUN_ID_HEADER, "run-ccc");
    const msg = fakeJsMsg(new TextEncoder().encode("not json at all{{{"), outer, 1);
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
    await new Promise((resolve) => setTimeout(resolve, 30));
    await handle.close();

    expect(handler).not.toHaveBeenCalled();
    expect(msg.term).toHaveBeenCalledTimes(1);
    expect(msg.nak).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();

    // The failure result — when correlation exists — must carry the honest
    // security code, not the misleading MESSAGE_DECRYPT_FAILED umbrella.
    const resultCalls = mocks.mockJsPublish.mock.calls.filter(([subject]) =>
      typeof subject === "string" && subject.startsWith("jobs.result."),
    );
    expect(resultCalls.length).toBeGreaterThan(0);
    const payload = await decodePublishedResult(resultCalls[0]);
    expect(payload.error_code).toBe("MESSAGE_PLAINTEXT_REJECTED");

    const securityLogs = errorSpy.mock.calls.filter(
      ([m]) => typeof m === "string" && m.includes("terminal message rejection"),
    );
    expect(securityLogs).toHaveLength(1);
    expect((securityLogs[0][1] as Record<string, unknown>).security_event).toBe("nats_message_plaintext_rejected");
    errorSpy.mockRestore();
  });
});

describe("TOC-6 (c) — the result carries the FIRE attempt count (1-based)", async () => {
  it("a fire consumed at deliveryCount=3 publishes its result with fire_attempts=3", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    const outer = natsHeaders();
    outer.set(JOB_RUN_ID_HEADER, "run-ddd");
    const wire = await sealEnvelope(current!.key, current!.generation, { x: 1 }, {});
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer, 3);
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => ({ ok: true }));

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await handle.close();

    const resultCalls = mocks.mockJsPublish.mock.calls.filter(([subject]) =>
      typeof subject === "string" && subject.startsWith("jobs.result."),
    );
    expect(resultCalls.length).toBeGreaterThan(0);
    const payload = await decodePublishedResult(resultCalls[0]);
    expect(payload.status).toBe("succeeded");
    expect(Number(payload.fire_attempts)).toBe(3);
  });

  it("a first-try success reads as exactly 1 attempt — the user asked to see 1, not 0", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    const outer = natsHeaders();
    outer.set(JOB_RUN_ID_HEADER, "run-eee");
    const wire = await sealEnvelope(current!.key, current!.generation, { x: 1 }, {});
    const msg = fakeJsMsg(new TextEncoder().encode(wire), outer, 1);
    endlessAfterFirst(msg);
    const handler = vi.fn(async () => ({ ok: true }));

    await NatsClient.getConnection();
    const handle = await NatsClient.jetstreamSubscribe({
      stream: "SVC",
      durable: "svc-durable",
      filterSubject: "durable.subject",
      handler,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await handle.close();

    const resultCalls = mocks.mockJsPublish.mock.calls.filter(([subject]) =>
      typeof subject === "string" && subject.startsWith("jobs.result."),
    );
    expect(resultCalls.length).toBeGreaterThan(0);
    const payload = await decodePublishedResult(resultCalls[0]);
    expect(Number(payload.fire_attempts)).toBe(1);
  });
});
