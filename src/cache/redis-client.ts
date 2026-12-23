/**
 * Redis client factory — singleton Redis client, mirroring the SDK's `NatsClient` pattern.
 *
 * The URL is passed in by the caller (the BE, which loads it from `auth_configurations`).
 * The SDK NEVER reads ENV for Redis — per the project rule, the only ENV-allowed variable
 * is the PG connection string. `redis_url` comes from `auth_configurations` via the BE's
 * `loadAuthConfig`.
 *
 * Uses lazyConnect + explicit `connect()` so connection failures throw to the caller, who
 * decides whether to warn-and-continue or fail. The BE's `initCache()` warns and continues
 * — the cache is a feature, not a requirement.
 */

import { createClient, type RedisClientType } from "redis";
import { logger } from "../lifecycle/logger.js";

let client: RedisClientType | null = null;

/**
 * Create (or return the existing) Redis client. Singleton — subsequent calls with a
 * different URL return the existing client (the URL is only used on first call).
 *
 * @param url Redis URL, e.g. `redis://localhost:6379` or `rediss://host:6380` (TLS).
 * @throws if the connection fails. The caller should catch and warn-and-continue.
 */
export async function createRedisClient(url: string): Promise<RedisClientType> {
  if (client) return client;
  // Boot-time bound, steady-state patience: node-redis applies the reconnect
  // strategy even to the INITIAL connect, so an unreachable URL otherwise
  // retries forever and the caller's warn-and-continue never fires (latent on
  // host where loopback redis always answers; fatal inside dev containers
  // where the BE-shared loopback URL is the container itself). Before the
  // first established connection the strategy gives up fast — connect()
  // rejects, the caller degrades to no-cache. Once a connection has been
  // established the counter resets and drops get patient retries, exactly
  // the long-running-service behavior the default always had.
  let everConnected = false;
  const candidate = createClient({
    url,
    socket: {
      reconnectStrategy: (retries) => {
        if (everConnected) return Math.min(retries * 200, 3000);
        if (retries > 4) return new Error("redis unreachable at boot — refusing to hang the service");
        return Math.min(retries * 100, 500);
      },
    },
  }) as RedisClientType;
  candidate.on("error", (err) => logger.error("client error", { tags: ["cache"], error: err }));
  candidate.on("ready", () => { everConnected = true; });
  try {
    await candidate.connect();
  } catch (err) {
    try { candidate.disconnect(); } catch { /* half-open socket — nothing to close cleanly */ }
    throw err;
  }
  client = candidate;
  return client;
}

/** Existing singleton client, or null if never created. */
export function getRedisClient(): RedisClientType | null {
  return client;
}

/**
 * Graceful shutdown — disconnect the Redis client. Safe to call multiple times.
 * Registered with the SDK's `GracefulShutdown` by the BE (or US) at bootstrap.
 */
export async function closeRedisClient(): Promise<void> {
  if (client) {
    try {
      await client.quit();
    } catch {
      // If quit fails (e.g. already disconnected), force disconnect.
      client.disconnect();
    }
    client = null;
  }
}
