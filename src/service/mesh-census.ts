/**
 * Mesh census — the passive, in-memory census of live brick instances,
 * fed by the heartbeats every replica already publishes.
 *
 * Why this exists (arch-dynamic-port-fabric S7, D7.3): the pin-chain
 * publish rewrite must answer one question at publish time — "does the
 * TARGET brick carry an online instance with MY affinity?" — and the
 * answer must come without the SDK touching any database (the SDK is
 * DB-agnostic by construction: zero driver deps, DAL injected by the
 * consumer). The mesh itself already broadcasts the answer:
 *
 *   - every replica publishes `service.heartbeat` every ~30s over
 *     EPHEMERAL core NATS (service-registrar.ts), carrying `code` +
 *     `instance_id` — exactly the tuple the resolution needs;
 *   - core NATS fanout delivers an independent copy to every subscriber,
 *     so observing heartbeats never steals them from the platform
 *     consumer (the BE subscription is untouched by construction);
 *   - the same mechanism works identically in dev docker, UAT and
 *     production k8s — no environment-specific plumbing, ever.
 *
 * Honest degradation, documented in the design: a freshly booted brick
 * has an empty census for the first seconds — affinity resolution during
 * that window answers "unknown", and unknown means the canonical subject
 * (the unpinned production default). Entries expire after 2.5 heartbeat
 * intervals, so a dead instance stops attracting affinity traffic within
 * ~75s worst case — the same order of magnitude the mesh itself needs to
 * notice the loss.
 *
 * Cost: one extra core-NATS subscription per brick, traffic volume is
 * replicas × 1 small message / 30s — negligible by construction.
 */

import { SERVICE_SUBJECTS } from "./service-lifecycle-subjects.js";

interface CensusEntry {
  last_seen: number;
}

/** code → instance_id → last heartbeat time */
const census = new Map<string, Map<string, CensusEntry>>();

/** Entries older than this are dead replicas — eviction horizon. */
const ENTRY_TTL_MS = 75_000;

let subscriptionStarted = false;

function recordHeartbeat(code: string, instanceId: string): void {
  let byInstance = census.get(code);
  if (!byInstance) {
    byInstance = new Map();
    census.set(code, byInstance);
  }
  byInstance.set(instanceId, { last_seen: Date.now() });
}

function evictExpired(): void {
  const horizon = Date.now() - ENTRY_TTL_MS;
  for (const [code, byInstance] of census) {
    for (const [instanceId, entry] of byInstance) {
      if (entry.last_seen < horizon) byInstance.delete(instanceId);
    }
    if (byInstance.size === 0) census.delete(code);
  }
}

/**
 * Does the target service code carry a live instance whose identity ends
 * with `-<affinity>` (or IS the affinity token itself)? The dash-boundary
 * match is exact: affinity `compliance` matches `blaise-compliance` but
 * never `blaise-xcompliance` or `blaise-compliance2`.
 */
export function censusHasAffinityInstance(code: string, affinity: string): boolean {
  evictExpired();
  const byInstance = census.get(code);
  if (!byInstance) return false;
  for (const instanceId of byInstance.keys()) {
    if (instanceId === affinity || instanceId.endsWith(`-${affinity}`)) return true;
  }
  return false;
}

/** Test/probe observability — a snapshot of the live census. */
export function meshCensusSnapshot(): Record<string, string[]> {
  evictExpired();
  const out: Record<string, string[]> = {};
  for (const [code, byInstance] of census) {
    out[code] = [...byInstance.keys()];
  }
  return out;
}

/**
 * Start the passive census feed — idempotent, wired once by
 * createMicroservice after the NATS connection AND the message key
 * material exist (heartbeats travel as sealed envelopes like every
 * governed message — the census decodes them through the same codec,
 * never around it). Plain subscription, never a queue group: every brick
 * receives its own copy of every heartbeat, independent of any other
 * consumer — the BE's lifecycle consumption is untouched by construction.
 */
export async function startMeshCensus(): Promise<void> {
  if (subscriptionStarted) return;
  subscriptionStarted = true;
  const { NatsClient } = await import("../nats/nats-client.js");
  await NatsClient.subscribe<{ code?: unknown; instance_id?: unknown }>(
    SERVICE_SUBJECTS.HEARTBEAT,
    async (payload) => {
      if (payload && typeof payload.code === "string" && typeof payload.instance_id === "string") {
        recordHeartbeat(payload.code, payload.instance_id);
      }
    },
  );
}

/** Test hook — drops all census state. */
export function resetMeshCensus(): void {
  census.clear();
  subscriptionStarted = false;
}
