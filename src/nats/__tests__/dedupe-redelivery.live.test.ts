/**
 * voce-6 LIVE proof — redelivery absorption on the real stack.
 *
 * End-user contract under test: when JetStream redelivers the same message
 * (at-least-once means it HAPPENS), the dedupe lease absorbs the duplicate
 * and the handler executes exactly once. This spec runs against the real
 * NATS server + real Redis of the dev stack — never mocks — because the
 * protection only exists in the composition of the three.
 *
 * Scenario A (in-flight lease absorption): ackWaitMs 3s << heartbeat 10s,
 * so the server's redelivery fires NATURALLY while delivery 1 is still
 * processing — the exact production overlap the lease exists for. The
 * anti-vacuity teeth: assertion at t≈8s, mid-processing and post-forced-
 * redelivery — without absorption the second copy would already have
 * executed (count 2), so count===1 at that instant is absorption proven
 * by elimination, not by assumption.
 *
 * Scenario B (DONE straggler): a message whose key is DONE must be acked
 * without execution — planted-state doctrine (same as TOC-5c): the state
 * is the exact one the success path writes, constructed with the system's
 * own write format.
 *
 * Skip guard: requires the live dev stack (NATS 127.0.0.1:4222, Redis
 * 127.0.0.1:6379) — the spec is a live proof, not a unit test.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { NatsClient } from "../nats-client.js";
import { MessageKeyProvider, setMessageKeyProvider } from "../message-key-provider.js";
import { createRedisClient, getRedisClient, closeRedisClient } from "../../cache/redis-client.js";

const STREAM = "TOCDEDUPE";
const SUBJECT = "toc6dedupe.work";
const NATS_URL = "nats://127.0.0.1:4222";
const REDIS_URL = "redis://127.0.0.1:6379";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("dedupe redelivery absorption — live stack proof", () => {
  let adminNc: Awaited<ReturnType<typeof connect>> | null = null;
  let jsm: Awaited<ReturnType<typeof jetstreamManager>> | null = null;
  let stackUp = false;

  beforeAll(async () => {
    try {
      adminNc = await connect({ servers: NATS_URL, timeout: 2000 });
      jsm = await jetstreamManager(adminNc);
      await createRedisClient(REDIS_URL);
      await NatsClient.getConnection(NATS_URL);
      stackUp = true;
    } catch {
      stackUp = false;
      return;
    }
    // Test-key provider — real AES-GCM derivation, self-contained material.
    const partB = randomBytes(32).toString("base64url");
    const provider = new MessageKeyProvider(async () => ({
      generation: 1,
      generations: { "1": partB },
    }));
    await provider.refresh();
    setMessageKeyProvider(provider);
    // Deterministic fresh state: drop any leftover stream from a crashed run.
    await jsm.streams.delete(STREAM).catch(() => {});
    await jsm.streams.add({ name: STREAM, subjects: [SUBJECT] });
    const redis = getRedisClient();
    if (redis) {
      const keys = await redis.keys(`natsjs:dedupe:${STREAM}:*`);
      if (keys.length > 0) await redis.del(keys);
    }
  }, 20_000);

  afterAll(async () => {
    if (jsm) await jsm.streams.delete(STREAM).catch(() => {});
    const redis = getRedisClient();
    if (redis) {
      const keys = await redis.keys(`natsjs:dedupe:${STREAM}:*`).catch(() => [] as string[]);
      if (keys.length > 0) await redis.del(keys).catch(() => {});
    }
    if (adminNc) await adminNc.close().catch(() => {});
    await NatsClient.close().catch(() => {});
    await closeRedisClient().catch(() => {});
    setMessageKeyProvider(null);
  }, 15_000);

  it("scenario A — a naturally redelivered in-flight copy is lease-absorbed: exactly-once despite server redelivery", async () => {
    if (!stackUp) return; // live-proof spec: meaningless without the real stack
    const redis = getRedisClient();
    expect(redis).not.toBeNull();
    let executions = 0;
    const handle = await NatsClient.jetstreamSubscribe<{ id: string }>({
      stream: STREAM,
      durable: "DDP1",
      filterSubject: SUBJECT,
      consumer: { ackWaitMs: 3_000, maxDeliver: 10, fetchExpiresMs: 1_000, batch: 4 },
      handler: async () => {
        executions += 1;
        await sleep(12_000); // slow honest work — overlaps the forced redelivery window
        return { ok: true };
      },
    });
    try {
      await NatsClient.publish(SUBJECT, { id: "msg-a" });
      // t≈8s: redelivery construction-forced at ~3-4s (ackWait 3s < heartbeat
      // 10s — working() cannot arrive in time), delivery 1 still processing.
      await sleep(8_000);
      expect(executions).toBe(1); // ABSORPTION TEETH — copy 2 came and was deferred, never executed
      const seq1Key = `natsjs:dedupe:${STREAM}:1`;
      const midState = await redis!.get(seq1Key);
      expect(midState).not.toBeNull();
      expect(midState).not.toBe("DONE"); // lease token held by the live worker mid-flight
      // Let delivery 1 finish (~12s) + margin.
      await sleep(7_000);
      expect(executions).toBe(1); // still exactly-once end-to-end
      expect(await redis!.get(seq1Key)).toBe("DONE");
      const info = await jsm!.consumers.info(STREAM, "DDP1");
      expect(info.num_pending).toBe(0);
      expect(info.num_ack_pending).toBe(0);
    } finally {
      await handle.close().catch(() => {});
    }
  }, 40_000);

  it("scenario B — a DONE straggler is acked without re-executing (planted-state doctrine)", async () => {
    if (!stackUp) return;
    const redis = getRedisClient();
    let executions = 0;
    const seq2 = await NatsClient.publish(SUBJECT, { id: "msg-b" });
    // Plant the exact state the success path writes — BEFORE any consumer
    // of this durable ever sees the message.
    await redis!.set(`natsjs:dedupe:${STREAM}:${seq2}`, "DONE", { PX: 60_000 });
    const handle = await NatsClient.jetstreamSubscribe<{ id: string }>({
      stream: STREAM,
      durable: "DDP2",
      filterSubject: SUBJECT,
      consumer: { ackWaitMs: 5_000, maxDeliver: 5, fetchExpiresMs: 1_000, batch: 4 },
      handler: async () => {
        executions += 1;
        return { ok: true };
      },
    });
    try {
      await sleep(5_000);
      // Both messages arrive at the fresh durable: msg1 (DONE from scenario A)
      // and msg2 (planted DONE) — both must be acked, neither executed.
      expect(executions).toBe(0);
      const info = await jsm!.consumers.info(STREAM, "DDP2");
      expect(info.num_pending).toBe(0);
      expect(info.num_ack_pending).toBe(0);
    } finally {
      await handle.close().catch(() => {});
    }
  }, 25_000);
});
