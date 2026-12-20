/** RedisCachePort atomic gate contract — RED before implementation. */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { RedisCachePort } from "../redis-cache-port.js";
import { createRedisClient, closeRedisClient } from "../redis-client.js";
import { extJsonParse } from "../../json/ext-json.js";

function redisMock(result: "OK" | null) {
  return {
    set: vi.fn(async () => result),
  };
}

describe("RedisCachePort.setIfAbsent", () => {
  it("uses one atomic NX+PX write and returns true when the gate is acquired", async () => {
    const redis = redisMock("OK");
    const port = new RedisCachePort(redis as never);

    await expect(port.setIfAbsent("gate:user:1", { state: "locked" }, 300_000)).resolves.toBe(true);

    expect(redis.set).toHaveBeenCalledTimes(1);
    const [key, raw, options] = redis.set.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect(key).toBe("gate:user:1");
    expect(extJsonParse(raw)).toEqual({ state: "locked" });
    expect(options).toMatchObject({ PX: 300_000, NX: true });
  });

  it("returns false when the atomic write loses the race", async () => {
    const redis = redisMock(null);
    const port = new RedisCachePort(redis as never);

    await expect(port.setIfAbsent("gate:user:1", true, 300_000)).resolves.toBe(false);
  });

  it("requires a bounded ttl — permanent business gates are not representable", async () => {
    const redis = redisMock("OK");
    const port = new RedisCachePort(redis as never);

    await expect(port.setIfAbsent("gate:user:1", true, 0)).rejects.toThrow(/ttl/i);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("live Redis proof — concurrent writers acquire the same bounded gate exactly once", async () => {
    let redis;
    try {
      redis = await createRedisClient("redis://127.0.0.1:6379");
    } catch {
      return; // live-proof branch: meaningless without the dev-stack Redis
    }
    const key = `test:set-if-absent:${randomUUID()}`;
    const port = new RedisCachePort(redis);
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => port.setIfAbsent(key, { acquired: true }, 5_000)),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    } finally {
      await redis.del(key).catch(() => {});
      await closeRedisClient().catch(() => {});
    }
  });
});
