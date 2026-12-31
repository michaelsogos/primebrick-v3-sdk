import { connect, headers } from "@nats-io/transport-node";
import type { NatsConnection, Subscription, Msg, MsgHdrs } from "@nats-io/transport-node";
import { jetstream, jetstreamManager, AckPolicy, JetStreamApiError } from "@nats-io/jetstream";
import type { JetStreamClient, JetStreamManager, JsMsg } from "@nats-io/jetstream";
import { context, propagation, trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { logger } from "../lifecycle/logger.js";
import { extJsonStringify } from "../json/ext-json.js";
import { MessageIntegrityViolationError, MessageKeyUnknownError, MessagePlaintextRejectedError } from "./message-envelope.js";
import { getMessageKeyProvider } from "./message-key-provider.js";
import {
  decodeInboundMessage,
  encodeOutboundMessage,
  messageWithInboundView,
  peekEnvelopeGeneration,
  type InboundMessagePayload,
} from "./message-codec.js";
import { natsCarrier, extractNatsContext } from "../telemetry/otel.js";
import { preparePayloadForCapture, payloadCaptureEnabled } from "../telemetry/payload-capture.js";
import { internalIdentityHeaders } from "../http/internal-client.js";
import { resolvePinChainTarget, stampPinChainHeaders } from "./pin-chain.js";

/**
 * The ratified mesh retention envelope (2026-11-26, WP-C): every mesh
 * stream carries a bounded staleness horizon inside [floor, cap] — durable
 * means contingency inside the bound, never eternity. The cap doubles as
 * the encryption key-history window: a message can never outlive the
 * generations that sealed it, so trimmed keys never strand live ciphertext.
 */
export const MESH_RETENTION_FLOOR_SECS = 3600; // 1h floor — below this a consumer restart can never catch up
export const MESH_RETENTION_CAP_SECS = 7 * 24 * 3600; // 7d cap — autowired to the key-history window, never a second knob
export const WORK_STREAM_DEFAULT_MAX_AGE_SECS = 72 * 3600; // 72h default for service work streams

/** Validate a declared staleness horizon against the ratified envelope —
 *  loud at boot (enforcement by construction), never a silent clamp. */
/**
 * The durable publish contract could not be honored: no stream captured the
 * subject, so the message was NOT durably stored — the delivery guarantee the
 * primitive exists to provide is absent by construction. Surfaces in exactly
 * one class regardless of how the transport expresses it (the client throws
 * `JetStreamNotEnabled` when nothing listens at all; with core interest on
 * the subject the server answers a malformed ack carrying no stream
 * sequence — both observed live, WP-D prova). Consumers classify permanent
 * vs transient publish failures on this name — never on client internals.
 */
export class UncapturedSubjectError extends Error {
  constructor(
    public readonly subject: string,
    detail: string,
  ) {
    super(`no JetStream stream captures "${subject}" — the publish cannot be durably stored (${detail})`);
    this.name = "UncapturedSubjectError";
  }
}

export function assertWithinMeshRetentionEnvelope(maxAgeSecs: number, owner: string): void {
  if (!Number.isFinite(maxAgeSecs) || maxAgeSecs < MESH_RETENTION_FLOOR_SECS || maxAgeSecs > MESH_RETENTION_CAP_SECS) {
    throw new Error(
      `${owner}: declared max_age ${maxAgeSecs}s is outside the ratified mesh retention envelope ` +
        `[${MESH_RETENTION_FLOOR_SECS}s floor, ${MESH_RETENTION_CAP_SECS}s cap] — retention is a platform contract, not a service tunable`,
    );
  }
}
import { msgHeader } from "./msg-headers.js";
import {
  JOB_RUN_ID_HEADER,
  JOB_SCHEDULE_SUBJECT_HEADER,
  JOB_TRIGGER_ID_HEADER,
  jobResultSubject,
  type JobResultMessage,
} from "./job-contract.js";
import { lifecycleRegistry } from "../lifecycle/process-registry.js";
import { getRedisClient } from "../cache/redis-client.js";

/**
 * Systemic delivery-dedupe tuning for the JetStream consumption wrapper
 * (durability doctrine: dedupe is a transport guarantee, never the
 * consumer's job). Lease covers the in-flight processing window; the
 * heartbeat refreshes it and pings `working()` so ackWait never expires
 * under honest long-running handlers; DONE-TTL outlives any redelivery
 * chain so completed-work stragglers are ack'd without re-execution.
 */
const DEDUPE_LEASE_MS = 30_000;
/** Compare-and-delete release (TOC-6(a)): the lease is only ours to delete
 *  while the stored value is still our acquisition token — a lease since
 *  re-acquired by a concurrent owner (expiry mid-processing under heartbeat
 *  failure) must survive, or a third copy could enter the race. */
const DEDUPE_RELEASE_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const DEDUPE_HEARTBEAT_MS = 10_000;
const DEDUPE_DONE_TTL_MS = 6 * 60 * 60 * 1000;

/** Transport failures that self-classify by code-at-message-head — the
 *  wire convention every MESSAGE_* error follows. At delivery-budget
 *  exhaustion, a terminal error provably carrying one of these embeds
 *  `cause:<CODE>` in the exhaustion detail (GAP-2/D8); anything else is
 *  unproven and never re-labelled. */
const TRANSPORT_SELF_CLASSIFYING_CODES = [
  "MESSAGE_KEY_GENERATION_UNKNOWN",
  "MESSAGE_KEY_PROVIDER_UNAVAILABLE",
  "MESSAGE_PLAINTEXT_REJECTED",
  "MESSAGE_INTEGRITY_VIOLATION",
  "MESSAGE_DECRYPT_FAILED",
];
import type { AuthUser } from "../auth/types.js";

export { msgHeader, buildMsgHeaders } from "./msg-headers.js";

const natsTracer = trace.getTracer("@primebrick/sdk");

/** Inject W3C traceparent/tracestate into a MsgHdrs instance. */
function injectInto(hdrs: MsgHdrs): void {
  propagation.inject(context.active(), hdrs, natsCarrier);
}

/**
 * Extract the JetStream API error code (`err_code`) from a thrown error.
 * nats.js v3 wraps API errors in `JetStreamApiError` (`apiError().err_code`);
 * the raw `{api_error: {err_code}}` shape is kept as a fallback for errors
 * surfaced without the wrapper.
 */
function apiErrCode(error: unknown): number | undefined {
  if (error instanceof JetStreamApiError) return error.apiError().err_code;
  return (error as { api_error?: { err_code?: number } })?.api_error?.err_code;
}

/**
 * Stamp the caller's service identity (User-Agent)
 * onto outbound message headers — applied AFTER caller-supplied headers
 * so identity can never be overridden. Silent no-op until
 * `configureInternalClient()` runs at boot.
 *
 * Header names are written lowercase: MsgHdrs is case-sensitive (unlike
 * HTTP Headers), so the wire convention is lowercase — the same form the
 * SDK's `msgHeader` reader looks up first.
 */
function injectIdentity(hdrs: MsgHdrs): void {
  const identity = internalIdentityHeaders();
  if (!identity) return;
  for (const [name, value] of Object.entries(identity)) {
    hdrs.set(name.toLowerCase(), value);
  }
}

/**
 * Emit the execution outcome for a correlated message — one carrying
 * `x-job-run-id` and/or `x-job-schedule-subject` headers. Uncorrelated
 * messages are a no-op. NEVER throws: a result that fails to publish must
 * not break the consumer flow — the run row stays `dispatched` and the
 * job-handler sweeper marks it `lost` instead.
 */
export async function publishJobResultMessage(
  subject: string,
  headers: MsgHdrs | undefined,
  result: Pick<
    JobResultMessage,
    "status" | "error_code" | "error_detail" | "fire_seq" | "duration_ms" | "report" | "fire_attempts"
  >,
  /** Correlation the consumed message did NOT carry in headers but its
   *  payload declares (the `jobs.due.*` envelope contract stamps
   *  `schedule_subject` in the body). A verify-time denial happens
   *  BEFORE the handler ever sees the payload — without this the
   *  refusal is a silent term() with no run row. */
  fallback?: { schedule_subject?: string },
): Promise<void> {
  const run_id = msgHeader(headers, JOB_RUN_ID_HEADER) ?? undefined;
  const schedule_subject =
    msgHeader(headers, JOB_SCHEDULE_SUBJECT_HEADER) ?? fallback?.schedule_subject;
  const trigger_uuid = msgHeader(headers, JOB_TRIGGER_ID_HEADER) ?? undefined;
  if (run_id === undefined && schedule_subject === undefined) return;
  try {
    await NatsClient.publish(jobResultSubject(subject), {
      ...result,
      run_id,
      schedule_subject,
      trigger_uuid,
      target: subject,
    } satisfies JobResultMessage);
  } catch (error) {
    logger.warn(`job result publish failed for "${subject}"`, { tags: ["nats"], error });
  }
}

/**
 * Singleton NATS connection manager. Extracted from emailsender's
 * nats/client.ts:1-31.
 *
 * Requires `nats` as a peer dependency — consumers that don't need NATS
 * can skip installing it and won't import this module.
 * No DB dependency.
 *
 * The `publish()` and `subscribe()` methods use
 * Ext-JSON (BigInt-safe) serialization automatically. Consumers pass plain
 * TS objects and receive plain TS objects — they never call extJson functions
 * directly.
 */
export class NatsClient {
  private static nc: NatsConnection | null = null;
  private static js: JetStreamClient | null = null;
  private static jsm: JetStreamManager | null = null;
  private static serverVersion: string | null = null;
  private static serverUrl: string | null = null;
  private static connecting: Promise<NatsConnection> | null = null;
  /**
   * Work registered to run once the configured connection exists. Boot-time
   * wiring that happens before the config-table connect (e.g. dal-init entity
   * event emission) must NEVER open its own connection — it would resolve the
   * loopback default and make the `nats_url` row dead everywhere (latent on
   * host where the default coincides with dev truth, fatal inside containers).
   */
  private static connectHooks: Array<() => Promise<void>> = [];

  /**
   * Register work to execute once a connection is established. If one is
   * already alive the hook is scheduled on the microtask queue. Hooks fire
   * once, inside the establishing connect — boot ordering guarantee: the
   * work completes before `getConnection` resolves, hence before traffic.
   */
  static onConnect(hook: () => Promise<void>): void {
    if (NatsClient.isConnected()) {
      void Promise.resolve().then(hook);
      return;
    }
    NatsClient.connectHooks.push(hook);
  }

  static async getConnection(url?: string): Promise<NatsConnection> {
    if (NatsClient.nc && !NatsClient.nc.isClosed()) return NatsClient.nc;
    if (NatsClient.connecting) return NatsClient.connecting;
    if (NatsClient.nc) {
      // Permanently closed (broker down past the client's reconnect
      // window) — nats.js cannot revive it. Drop the dead handles so a
      // fresh connection can be made. Every subscription bound to the old
      // conn is dead too: clear the hot-reload dedupe map so callers
      // re-subscribing the same subject don't unsubscribe() ghosts.
      NatsClient.nc = null;
      NatsClient.js = null;
      NatsClient.jsm = null;
      NatsClient.serverVersion = null;
      NatsClient.serverUrl = null;
      lifecycleRegistry().natsSubscriptions?.clear();
      lifecycleRegistry().jetstreamSubscriptions?.clear();
      logger.warn("NATS connection was closed — opening a fresh one", { tags: ["core"] });
    }
    // Closed-set env contract: no NATS_URL env read — callers pass the URL
    // explicitly from their config_entries (`createMicroservice` requires
    // `nats_url`); the default is the local dev broker.
    const natsUrl = url ?? "nats://127.0.0.1:4222";
    NatsClient.connecting = (async () => {
      try {
        const nc = await connect({ servers: natsUrl });
        NatsClient.nc = nc;
        NatsClient.js = jetstream(nc);
        NatsClient.jsm = await jetstreamManager(nc);
        NatsClient.serverUrl = natsUrl;
        // nc.info is populated by the INFO handshake at connect time.
        // ServerInfo.version is a string like "2.14.3".
        NatsClient.serverVersion = nc.info?.version ?? null;
        logger.done(`NATS ${NatsClient.serverVersion ?? "unknown"} connected (${natsUrl})`, { tags: ["core"] });
        // Deferred boot wiring runs inside the establishing connect — the
        // stream ensures/subscriptions it performs land on THIS configured
        // connection, and boot does not proceed until they complete.
        const hooks = NatsClient.connectHooks.splice(0);
        for (const hook of hooks) await hook();
        return nc;
      } finally {
        NatsClient.connecting = null;
      }
    })();
    return NatsClient.connecting;
  }

  static getJetStream(): JetStreamClient {
    if (!NatsClient.js) {
      throw new Error("NATS JetStream not initialized. Call NatsClient.getConnection() first.");
    }
    return NatsClient.js;
  }

  static async getJetStreamManager(): Promise<JetStreamManager> {
    return NatsClient.jsm ?? (await jetstreamManager(await NatsClient.getConnection()));
  }

  /**
   * Check if the NATS connection is alive.
   * Returns false if the connection was never established or has been closed.
   */
  static isConnected(): boolean {
    return NatsClient.nc !== null && !NatsClient.nc.isClosed();
  }

  /**
   * Returns the NATS server version (from the INFO handshake), or null
   * if the connection was never established or the version was not available.
   */
  static getServerVersion(): string | null {
    return NatsClient.serverVersion;
  }

  /**
   * Returns the NATS server URL used for the connection, or null if
   * the connection was never established.
   */
  static getServerUrl(): string | null {
    return NatsClient.serverUrl;
  }

  static async close(): Promise<void> {
    if (NatsClient.nc) {
      await NatsClient.nc.close();
      NatsClient.nc = null;
      NatsClient.js = null;
      NatsClient.jsm = null;
      NatsClient.serverVersion = null;
      NatsClient.serverUrl = null;
      logger.info("NATS connection closed", { tags: ["core"] });
    }
  }


  /**
   * LOSSY fire-and-forget publish — core NATS, no persistence, no redelivery.
   * If the consumer is down, busy or mid-restart, the message is silently
   * gone. For this platform's reliability doctrine NO payload is
   * non-mission-critical, so this primitive is legitimate ONLY for the
   * governed exceptions of the 4-class doctrine (see nats-client.mdx):
   * ephemeral presence (self-superseding), invalidation hints whose
   * consumers re-pull truth on a TTL, and request/reply traffic.
   * Everything else must use `publish()` (JetStream-durable).
   * The name is deliberately deterrent — writing it should feel wrong.
   * Lint `no-fnf-nats-publish` bans call sites outside sanctioned paths.
   *
   * The data object is serialized with extJsonStringify (BigInt-safe)
   * and encoded as UTF-8 before publishing.
   *
   * @param subject - NATS subject
   * @param data - Any serializable object (bigint values are preserved)
   * @param hdrs - Optional NATS headers (e.g. auth headers for GATEWAY-RESOLVED mode)
   */
  static async publishEphemeralLossy(subject: string, data: unknown, hdrs?: Record<string, string>): Promise<void> {
    const nc = await NatsClient.getConnection();
    // Pin-chain propagation (S7): affinity rewrite first, continuation
    // stamp always while the chain is active — one central resolution,
    // zero call-site plumbing. Already-pinned subjects never re-pin.
    subject = resolvePinChainTarget(subject) ?? subject;
    hdrs = stampPinChainHeaders(hdrs);
    // Producer span — the messaging-semconv shape of the async handoff: the
    // consumer span downstream becomes ITS child (the injected context is the
    // producer span's own, never the ambient one), so the queue hop is visible
    // in the trace instead of collapsing the consumer directly onto the
    // producer's parent. Noop cost when telemetry is off.
    const span = natsTracer.startSpan(`nats.publish ${subject}`, {
      kind: SpanKind.PRODUCER,
      attributes: { "messaging.system": "nats", "messaging.destination.name": subject },
    });
    try {
      await context.with(trace.setSpan(context.active(), span), async () => {
        const outbound = await encodeOutboundMessage(data, hdrs);
        if (payloadCaptureEnabled()) {
          // journal: the emitted event payload is part of the story — the
          // user requirement is "quali eventi ha emesso" visible in the trace,
          // never just "a publish happened". Captured on the PLAINTEXT data
          // object pre-encryption: the wire bytes are the encrypted envelope
          // (ciphertext is journal-useless), and redaction runs in-process
          // before anything leaves — the at-rest encryption posture and the
          // capture redaction posture never weaken each other.
          let plaintext: string | undefined;
          try {
            plaintext = extJsonStringify(data);
          } catch {
            plaintext = undefined;
          }
          const captured = preparePayloadForCapture(plaintext);
          if (captured !== undefined) span.setAttribute("messaging.payload", captured);
        }
        const natsHeaders = headers();
        for (const [key, value] of Object.entries(outbound.transportHeaders)) {
          natsHeaders.set(key, value);
        }
        injectIdentity(natsHeaders);
        injectInto(natsHeaders);
        nc.publish(subject, outbound.payload, { headers: natsHeaders });
      });
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  }

  /**
   * Subscribe to a NATS subject with automatic Ext-JSON deserialization.
   * Each incoming message is decoded from UTF-8 and parsed with extJsonParse
   * (BigInt-safe). The handler receives a typed object — no manual decode/parse.
   *
   * @param subject - NATS subject to subscribe to
   * @param handler - Async function receiving the parsed message data and raw Msg
   * @returns The NATS Subscription (can be unsubscribed or iterated)
   *
   * Example:
   *   await NatsClient.subscribe<SendEmailRequest>(
   *     "emailsender.send",
   *     async (request) => {
   *       logger.info(`Received: ${request.requestId}`);
   *       // request.entity_id is bigint if present
   *     }
   *   );
   */
  static async subscribe<T = unknown>(
    subject: string,
    handler: (data: T, raw: Msg) => Promise<unknown>,
    opts?: { queue?: string },
  ): Promise<Subscription> {
    const nc = await NatsClient.getConnection();
    // Queue groups are for WORK items only (one replica processes each
    // message). Broadcasts every instance must receive — lifecycle events,
    // cache invalidation — stay unqueued.
    // Hot-reload dedupe: on `bun --hot`/`tsx watch` the connection survives
    // module reloads while new instances re-subscribe — replace the
    // previous subscription for the same subject+queue instead of
    // accumulating one delivery per reload.
    const subKey = `${subject}::${opts?.queue ?? ""}`;
    const prev = lifecycleRegistry().natsSubscriptions?.get(subKey);
    if (prev && typeof prev.unsubscribe === "function") prev.unsubscribe();
    const sub = nc.subscribe(subject, opts?.queue ? { queue: opts.queue } : undefined);
    (lifecycleRegistry().natsSubscriptions ??= new Map()).set(subKey, sub);

    (async () => {
      for await (const msg of sub) {
        const parentCtx = extractNatsContext(msg.headers);
        const span = natsTracer.startSpan(
          `nats.consume ${subject}`,
          { kind: SpanKind.CONSUMER, attributes: { "messaging.system": "nats", "messaging.destination.name": subject } },
          parentCtx,
        );
        await context.with(trace.setSpan(parentCtx, span), async () => {
          const t0 = performance.now();
          try {
            const inbound = await decodeInboundMessage<T>(msg.data, msg.headers);
            const view = messageWithInboundView(msg, inbound);
            const out = await handler(inbound.data, view);
            await publishJobResultMessage(subject, msg.headers, {
              status: "succeeded",
              duration_ms: Math.round(performance.now() - t0),
              report: typeof out === "object" && out !== null ? out : undefined,
            });
          } catch (error) {
            await publishJobResultMessage(subject, msg.headers, {
              status: "failed",
              error_code: "HANDLER_ERROR",
              error_detail: error instanceof Error ? error.message : String(error),
              duration_ms: Math.round(performance.now() - t0),
            });
            span.recordException(error as Error);
            span.setStatus({ code: SpanStatusCode.ERROR });
            logger.error(`Error processing message on "${subject}"`, { tags: ["nats"], error: error });
          } finally {
            span.end();
          }
        });
      }
    })();

    return sub;
  }


  /**
   * Ensure a JetStream stream exists (idempotent). Creates it if missing;
   * if it already exists and the requested options differ (e.g. the
   * `allow_msg_schedules` feature flag was added later), the stream config
   * is UPDATED in place — "ensure" means the declared state holds, not just
   * that the name exists. Requires the server to run with JetStream
   * enabled (`nats -js`).
   *
   * @param name - Stream name (e.g. "WEBHOOK")
   * @param subjects - Subjects bound to the stream (e.g. ["webhook.>"]). For
   *   scheduled-message streams BOTH the schedule subjects AND the fire
   *   targets must be covered (ADR-51).
   * @param opts.allowMsgSchedules - ADR-51: enables `Nats-Schedule*` header
   *   processing on this stream (requires JetStream API level ≥ 2, verified
   *   on nats-server 2.14.3).
   * @param opts.syncSubjects - reconcile the existing stream's `subjects`
   *   list to the provided one when they differ (default false — creating
   *   an existing stream is normally a no-op).
   */
  static async ensureStream(
    name: string,
    subjects: string[],
    opts?: {
      allowMsgSchedules?: boolean;
      syncSubjects?: boolean;
      /** `max_age` seconds — global staleness bound. */
      maxAgeSecs?: number;
      /** `max_msgs_per_subject` — per-subject history bound. */
      maxMsgsPerSubject?: number;
      /** Discard policy on limits — "old" = FIFO eviction (default server-side). */
      discard?: "old" | "new";
      /** Retention policy — "workqueue" removes a message on first ack
       *  (exact work-item semantics); "limits" (server default) keeps it
       *  for replay within the age/count bounds. */
      retention?: "limits" | "workqueue";
    },
  ): Promise<void> {
    const nc = await NatsClient.getConnection();
    const jsm = NatsClient.jsm ?? (await jetstreamManager(nc));
    const config = {
      name,
      subjects,
      ...(opts?.allowMsgSchedules ? { allow_msg_schedules: true } : {}),
      ...(opts?.maxAgeSecs !== undefined ? { max_age: opts.maxAgeSecs * 1e9 } : {}),
      ...(opts?.maxMsgsPerSubject !== undefined
        ? { max_msgs_per_subject: opts.maxMsgsPerSubject }
        : {}),
      ...(opts?.discard ? { discard: opts.discard } : {}),
      ...(opts?.retention ? { retention: opts.retention } : {}),
    };
    try {
      await jsm.streams.add(config);
      return;
    } catch (error) {
      // 10058 = stream name already in use — fall through to reconcile.
      if (apiErrCode(error) !== 10058) throw error;
    }
    const wantsSchedules = opts?.allowMsgSchedules === true;
    const wantsMaxAge = opts?.maxAgeSecs !== undefined;
    if (!wantsSchedules && !opts?.syncSubjects && !wantsMaxAge) return;
    const info = await jsm.streams.info(name);
    const cfg = info.config as unknown as Record<string, unknown>;
    let changed = false;
    if (wantsSchedules && !cfg.allow_msg_schedules) {
      cfg.allow_msg_schedules = true;
      changed = true;
    }
    if (
      opts?.syncSubjects &&
      extJsonStringify([...(cfg.subjects as string[] ?? [])].sort()) !==
        extJsonStringify([...subjects].sort())
    ) {
      cfg.subjects = subjects;
      changed = true;
    }
    // Declared staleness horizon reconciles exactly like subjects — the
    // declaration is the truth: an existing stream born unbounded (or
    // re-declared with a new bound) converges at the owner's next boot.
    // `max_age` nanoseconds on the wire; undefined declarations never
    // touch the live config (direct callers opting out of the contract).
    if (wantsMaxAge) {
      const wantedNanos = (opts?.maxAgeSecs as number) * 1e9;
      if (Number(cfg.max_age ?? 0) !== wantedNanos) {
        cfg.max_age = wantedNanos;
        changed = true;
      }
    }
    if (changed) {
      await jsm.streams.update(name, cfg as unknown as typeof info.config);
    }
  }

  /**
   * Publish a message — THE publish primitive of the platform. JetStream-durable
   * by construction: the write is confirmed server-side via PubAck before
   * returning, the message survives consumer downtime, and delivery is
   * at-least-once. This is the default and ONLY sanctioned way to publish
   * state-carrying traffic; the lossy core-NATS variant exists only for the
   * governed ephemeral exceptions as `publishEphemeralLossy`.
   * Same Ext-JSON serialization and header propagation everywhere.
   *
   * @returns The stream sequence number assigned by JetStream.
   */
  static async publish(
    subject: string,
    data: unknown,
    hdrs?: Record<string, string>,
  ): Promise<bigint> {
    // Pin-chain propagation (S7, D7.5): when the affinity rewrite fires the
    // delivery is pinned traffic — ephemeral core NATS BY CONSTRUCTION
    // (no platform stream ever captures `pin.>`, so the durable primitive
    // would fail closed with UncapturedSubjectError). The publish
    // consciously degrades to the core primitive; the stream-sequence
    // answer is 0n because ephemeral delivery carries no sequence — the
    // honest answer, never a fabricated one.
    const pinTarget = resolvePinChainTarget(subject);
    if (pinTarget) {
      await NatsClient.publishEphemeralLossy(pinTarget, data, hdrs);
      return 0n;
    }
    const js = NatsClient.getJetStream();
    hdrs = stampPinChainHeaders(hdrs);
    // Producer span — same messaging-semconv shape as the ephemeral path:
    // the injected context is the producer span's own, so the durable
    // handoff is visible in the trace and consumers link underneath it.
    const span = natsTracer.startSpan(`nats.publish ${subject}`, {
      kind: SpanKind.PRODUCER,
      attributes: { "messaging.system": "nats", "messaging.destination.name": subject },
    });
    let ack;
    try {
      ack = await context.with(trace.setSpan(context.active(), span), async () => {
        const outbound = await encodeOutboundMessage(data, hdrs);
        if (payloadCaptureEnabled()) {
          // journal: the emitted event payload is part of the story — the
          // user requirement is "quali eventi ha emesso" visible in the trace,
          // never just "a publish happened". Captured on the PLAINTEXT data
          // object pre-encryption: the wire bytes are the encrypted envelope
          // (ciphertext is journal-useless), and redaction runs in-process
          // before anything leaves — the at-rest encryption posture and the
          // capture redaction posture never weaken each other.
          let plaintext: string | undefined;
          try {
            plaintext = extJsonStringify(data);
          } catch {
            plaintext = undefined;
          }
          const captured = preparePayloadForCapture(plaintext);
          if (captured !== undefined) span.setAttribute("messaging.payload", captured);
        }
        const natsHeaders = headers();
        for (const [key, value] of Object.entries(outbound.transportHeaders)) {
          natsHeaders.set(key, value);
        }
        injectIdentity(natsHeaders);
        injectInto(natsHeaders);
        try {
          return await js.publish(subject, outbound.payload, { headers: natsHeaders });
        } catch (err) {
          // The client's own uncaptured signal — reclassify into the sdk-owned
          // error so consumers never depend on transport internals.
          if ((err as Error | undefined)?.constructor?.name === "JetStreamNotEnabled") {
            throw new UncapturedSubjectError(subject, "transport refused the publish");
          }
          throw err;
        }
      });
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
    // Malformed ack — no stream sequence means the message was NOT stored in
    // any stream even though the server answered (observed live when core
    // interest exists on the subject, WP-D prova): the durable contract is
    // absent, exactly as impossible as the thrown variant. Never let it
    // degrade into a downstream crash (BigInt(undefined)) misread as transient.
    if (typeof ack?.seq !== "number" && typeof ack?.seq !== "bigint") {
      throw new UncapturedSubjectError(subject, "the ack carries no stream sequence");
    }
    return BigInt(ack.seq);
  }

  /**
   * Subscribe to a JetStream stream via a durable pull consumer
   * (at-least-once). Creates the durable consumer if missing
   * (idempotent), then loops `fetch()`: auto-`ack()` after the handler
   * resolves, `nak(5000)` (redelivery) when it throws.
   *
   * Shield model — the `verify` callback runs BEFORE the handler, same
   * convention as NatsRouteVerify:
   *   - returns `AuthUser` → verified, handler receives `authUser`
   *   - returns `undefined` → verified, no user context (system lane)
   *   - returns `null` → denied: `term()` — auth failures are TERMINAL,
   *     redelivery would just re-deny (same policy as webhook-subscriber)
   *   - throws → transient: `nak()` redelivery applies
   *
   * `consumer` tunes the durable: `ackWaitMs` is the redelivery delay (size
   * it above the handler's worst case), `maxAckPending` caps in-flight
   * messages (concurrency), `maxDeliver` bounds retries.
   *
   * Consumer config convergence — when the durable already exists its
   * live config is reconciled IN PLACE with the declaration (JetStream
   * freezes creation-time config otherwise): `filterSubject` always, and
   * each of `ackWaitMs`/`maxDeliver`/`maxAckPending` only when declared
   * (undeclared fields carry no opinion and are never touched). The
   * consumer is never deleted/recreated — that would replay the entire
   * stream history. Convergence failure is logged and never boot-fatal.
   *
   * Delivery exhaustion — with `maxDeliver` declared, a handler/decode
   * failure on the LAST delivery (deliveryCount >= maxDeliver) is
   * terminal-by-budget: the server would never redeliver, so instead of
   * a meaningless `nak()` the message is `term()`inated with a governed
   * `MESSAGE_DELIVERY_EXHAUSTED` failure result (one single result per
   * fire) and metadata-only evidence. Below the budget, failure semantics
   * are unchanged (`nak(5000)` transient redelivery).
   *
   * @returns A handle whose `close()` stops the fetch loop.
   */
  static async jetstreamSubscribe<T = unknown>(opts: {
    stream: string;
    durable: string;
    filterSubject: string;
    consumer?: {
      batch?: number;
      fetchExpiresMs?: number;
      ackWaitMs?: number;
      maxDeliver?: number;
      maxAckPending?: number;
    };
    verify?: (msg: {
      subject?: string;
      headers?: MsgHdrs;
    }) => Promise<AuthUser | null | undefined>;
    /**
     * Terminal-error predicate — when the handler throws and this returns
     * true, the message is `term()`inated (no redelivery) instead of
     * `nak()`ed. Poison messages (schema-validation failures: the payload
     * will NEVER become valid) must be terminal, or they redeliver
     * forever. Handler/coding errors stay transient — redelivery is the
     * point of durability.
     */
    isTerminal?: (error: unknown) => boolean;
    handler: (
      data: T,
      msg: {
        subject: string;
        headers?: MsgHdrs;
        info: { redeliveryCount: number; streamSequence: number };
        authUser?: AuthUser;
      },
    ) => Promise<unknown>;
  }): Promise<{ close(): Promise<void> }> {
    const js = NatsClient.getJetStream();
    const jsm = NatsClient.jsm ?? (await jetstreamManager(await NatsClient.getConnection()));
    // Consumers may start before the ingress service has created the stream —
    // retry on "stream not found" (10059) the same way the registrar retries
    // service.register until the BE is up. Other errors are fatal.
    for (let attempt = 1; ; attempt++) {
      try {
        await jsm.consumers.add(opts.stream, {
          durable_name: opts.durable,
          ack_policy: AckPolicy.Explicit,
          filter_subject: opts.filterSubject,
          ...(opts.consumer?.ackWaitMs !== undefined
            ? { ack_wait: opts.consumer.ackWaitMs * 1e6 }
            : {}),
          ...(opts.consumer?.maxDeliver !== undefined
            ? { max_deliver: opts.consumer.maxDeliver }
            : {}),
          ...(opts.consumer?.maxAckPending !== undefined
            ? { max_ack_pending: opts.consumer.maxAckPending }
            : {}),
        });
        break;
      } catch (error) {
        const errCode = apiErrCode(error);
        // 10014/10148 = consumer name already in use. "Exists" is NOT "as
        // declared": the server freezes creation-time config and add()
        // never updates an existing durable, so without reconciliation the
        // live consumer drifts forever from the code's declaration — this
        // is exactly how `maxDeliver: 5` stayed dormant for months while
        // the live durable kept max_deliver=-1. Converge IN PLACE only:
        // delete+recreate is never acceptable because a fresh durable
        // replays the entire stream history (proven empirically), while
        // consumers.update preserves ack floor, term state and pending.
        if (errCode === 10014 || errCode === 10148) {
          try {
            const info = await jsm.consumers.info(opts.stream, opts.durable);
            const live = info.config;
            // Undeclared fields carry no opinion and are never touched —
            // otherwise two call sites with different intents would
            // oscillate the shared config on every boot.
            const delta: { filter_subject?: string; ack_wait?: number; max_deliver?: number; max_ack_pending?: number } = {};
            const previous: Record<string, unknown> = {};
            if (live.filter_subject !== opts.filterSubject) {
              delta.filter_subject = opts.filterSubject;
              previous.filter_subject = live.filter_subject;
            }
            if (opts.consumer?.ackWaitMs !== undefined) {
              const desired = opts.consumer.ackWaitMs * 1e6;
              if (live.ack_wait !== desired) {
                delta.ack_wait = desired;
                previous.ack_wait = live.ack_wait;
              }
            }
            if (opts.consumer?.maxDeliver !== undefined && (live.max_deliver ?? -1) !== opts.consumer.maxDeliver) {
              delta.max_deliver = opts.consumer.maxDeliver;
              previous.max_deliver = live.max_deliver ?? -1;
            }
            if (opts.consumer?.maxAckPending !== undefined && live.max_ack_pending !== opts.consumer.maxAckPending) {
              delta.max_ack_pending = opts.consumer.maxAckPending;
              previous.max_ack_pending = live.max_ack_pending;
            }
            if (Object.keys(delta).length > 0) {
              await jsm.consumers.update(opts.stream, opts.durable, delta);
              const verify = await jsm.consumers.info(opts.stream, opts.durable);
              const reconverged = Object.entries(delta).every(
                ([key, value]) => (verify.config as unknown as Record<string, unknown>)[key] === value,
              );
              if (reconverged) {
                logger.info(`JetStream consumer config converged on ${opts.stream}/${opts.durable}`, {
                  tags: ["nats"],
                  stream: opts.stream,
                  durable: opts.durable,
                  previous,
                  applied: delta,
                });
              } else {
                logger.error(`JetStream consumer config convergence verification failed on ${opts.stream}/${opts.durable} — continuing with live config`, {
                  tags: ["nats"],
                  stream: opts.stream,
                  durable: opts.durable,
                  delta_keys: Object.keys(delta),
                });
              }
            }
          } catch (convergenceError) {
            // Convergence is best-effort, never boot-fatal: a consumer
            // running with stale config is still functional, and the error
            // surface here makes the drift visible instead of silent.
            logger.error(`JetStream consumer config convergence failed on ${opts.stream}/${opts.durable} — continuing with live config`, {
              tags: ["nats"],
              stream: opts.stream,
              durable: opts.durable,
              err_code: apiErrCode(convergenceError),
              error: convergenceError,
            });
          }
          break;
        }
        if (errCode === 10059) {
          // Backoff discipline (S8): the retry MUST be infinite — zero-instance
          // doctrine means the ingress brick owning the stream may be asleep
          // and wake later — but the fixed-5s loop turned a legitimately-absent
          // stream into a log flood (720 warns/hour per subscription, measured
          // drowning herald's real errors 2026-12-28). Exponential backoff
          // capped at 60s with jitter; warns only for the first attempts and
          // then sparsely — the condition stays visible, the noise dies.
          const backoffMs = Math.min(60_000, 5_000 * 2 ** Math.min(attempt - 1, 4));
          const jitteredMs = Math.round(backoffMs * (0.8 + Math.random() * 0.4));
          if (attempt <= 3 || attempt % 10 === 0) {
            logger.warn(`JetStream stream "${opts.stream}" not found — retrying in ${Math.round(jitteredMs / 1000)}s`, { tags: ["nats"], attempt });
          }
          await new Promise((r) => setTimeout(r, jitteredMs));
          continue;
        }
        throw error;
      }
    }

    let stopped = false;
    const process = async (m: JsMsg): Promise<void> => {
      const subject = m.subject;
      const parentCtx = extractNatsContext(m.headers);
      const span = natsTracer.startSpan(
        `nats.consume ${subject}`,
        { kind: SpanKind.CONSUMER, attributes: { "messaging.system": "nats", "messaging.destination.name": subject } },
        parentCtx,
      );
      await context.with(trace.setSpan(parentCtx, span), async () => {
        // Hoisted above the try — the catch path releases the lease and
        // stops the heartbeat for messages whose processing failed, so
        // both must be visible in either block.
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let dedupeKey: string | undefined;
        let dedupeAcquired = false;
        // Ownership token written at acquire time and reused verbatim by the
        // heartbeat — freshness lives in the PX expiry, the VALUE is the
        // compare-and-delete ownership proof (TOC-6(a)).
        let dedupeLeaseValue: string | undefined;
        try {
          let inbound: InboundMessagePayload<T>;
          // Unknown-generation decode loop — a missing key is NOT proof of
          // poison on first failure: the reactive self-heal is debounced
          // fire-and-forget, so a rotation-hint loss or boot race would
          // false-terminal honest traffic. Exactly ONE foreground vault
          // refresh + ONE decode retry separate the two realities:
          //   - retry decodes          → stale cache, normal path resumes;
          //   - retry still misses on a ready vault → PROVEN terminal
          //     (foreign/cross-env or trimmed generation — redelivery can
          //     never heal it) → precise wire result + term();
          //   - vault read throws / vault not ready → UNPROVEN — rethrow
          //     into the outer transient nak, never term, never a failure
          //     result (a later healthy read may still heal the message
          //     and a false terminal row would be a lie).
          // The loop re-enters the SAME classification on the retry decode:
          // a generation healed by the refresh may still reveal an
          // integrity violation, which must keep its terminal security
          // semantics instead of falling into the transient path.
          let keyRefreshAttempted = false;
          for (;;) {
            try {
              inbound = await decodeInboundMessage<T>(m.data, m.headers);
              break;
            } catch (decryptError) {
            if (decryptError instanceof MessageKeyUnknownError) {
              if (!keyRefreshAttempted) {
                keyRefreshAttempted = true;
                // The provider cannot be null in practice — decodeInbound
                // would have failed earlier with PROVIDER_UNAVAILABLE —
                // but if it is, the failure stays transient by rethrow.
                const provider = getMessageKeyProvider();
                if (!provider) throw decryptError;
                // ONE foreground truth read. If the vault read itself
                // throws, the exception propagates into the outer catch:
                // unproven state is a transient nak, never a term.
                await provider.refresh();
                if (!provider.ready()) throw decryptError;
                continue;
              }
              const provider = getMessageKeyProvider();
              if (provider?.ready()) {
                // Terminal proof complete: a ready vault was just re-read
                // in the foreground and still lacks the generation.
                // Metadata-only security evidence FIRST — the term()+return
                // bypasses the outer error logger, same invariant as the
                // plaintext/integrity path below.
                span.recordException(decryptError);
                span.setStatus({ code: SpanStatusCode.ERROR });
                logger.error("NATS terminal message rejection — terminating without delivery", {
                  tags: ["nats", "security"],
                  security_event: "nats_message_key_generation_unknown",
                  subject,
                  stream: opts.stream,
                  durable: opts.durable,
                  stream_sequence: m.seq,
                  key_generation: peekEnvelopeGeneration(m.data),
                  error_code: "MESSAGE_KEY_GENERATION_UNKNOWN",
                });
                await publishJobResultMessage(subject, m.headers, {
                  status: "failed",
                  error_code: "MESSAGE_KEY_GENERATION_UNKNOWN",
                  error_detail: decryptError.message,
                  fire_seq: m.seq,
                  fire_attempts: m.info.deliveryCount,
                });
                // term() — redelivery stops here. The stream message is
                // NOT deleted: it stays as forensic evidence.
                m.term();
                return;
              }
              // The vault became incomplete/unavailable between refresh
              // and retry — unproven, redelivery is still correct.
              throw decryptError;
            }
            if (decryptError instanceof MessageIntegrityViolationError || decryptError instanceof MessagePlaintextRejectedError) {
              // Security evidence FIRST, before anything else: the term()+return
              // below bypasses the outer error logger, so without this log a
              // tampered/foreign message on a non-job-correlated subject would
              // vanish silently. Metadata only — never payload, ciphertext,
              // sensitive headers or key material.
              span.recordException(decryptError);
              span.setStatus({ code: SpanStatusCode.ERROR });
              logger.error("NATS terminal message rejection — terminating without delivery", {
                tags: ["nats", "security"],
                security_event: decryptError instanceof MessagePlaintextRejectedError ? "nats_message_plaintext_rejected" : "nats_message_integrity_violation",
                subject,
                stream: opts.stream,
                durable: opts.durable,
                stream_sequence: m.seq,
                key_generation: peekEnvelopeGeneration(m.data),
                error_code: decryptError instanceof MessagePlaintextRejectedError ? "MESSAGE_PLAINTEXT_REJECTED" : "MESSAGE_INTEGRITY_VIOLATION",
              });
              await publishJobResultMessage(subject, m.headers, {
                status: "failed",
                error_code: decryptError instanceof MessagePlaintextRejectedError ? "MESSAGE_PLAINTEXT_REJECTED" : "MESSAGE_INTEGRITY_VIOLATION",
                error_detail: decryptError.message,
                fire_seq: m.seq,
                fire_attempts: m.info.deliveryCount,
              });
              m.term();
              return;
            }
            await publishJobResultMessage(subject, m.headers, {
              status: "failed",
              error_code: "MESSAGE_DECRYPT_FAILED",
              error_detail: decryptError instanceof Error ? decryptError.message : String(decryptError),
              fire_seq: m.seq,
              fire_attempts: m.info.deliveryCount,
            });
            throw decryptError;
            }
          }
          let authUser: AuthUser | undefined;
          if (opts.verify) {
            const result = await opts.verify({ subject, headers: inbound.headers });
            if (result === null) {
              // Terminal denial — term() prevents pointless redelivery.
              // Correlate best-effort: job-lane envelopes declare their
              // `schedule_subject` in the payload — decode it so the
              // refusal lands as a visible `failed` run row instead of
              // vanishing (uncorrelated refusals used to be a silent
              // no-op — a denied due left zero trace anywhere).
              let fallback: { schedule_subject?: string } | undefined;
              if (
                typeof inbound.data === "object" &&
                inbound.data !== null &&
                typeof (inbound.data as { schedule_subject?: unknown }).schedule_subject === "string"
              ) {
                fallback = {
                  schedule_subject: (inbound.data as unknown as { schedule_subject: string }).schedule_subject,
                };
              }
              await publishJobResultMessage(
                subject,
                m.headers,
                { status: "failed", error_code: "DENIED", fire_seq: m.seq, fire_attempts: m.info.deliveryCount },
                fallback,
              );
              m.term();
              return;
            }
            authUser = result;
          }
          // ── Systemic dedupe gate (Redis) ─────────────────────────────
          // At-least-once means redeliveries HAPPEN; dedupe is the
          // transport's responsibility, never the handler's. Keyed on
          // stream+sequence — transport-native, no payload-contract
          // dependency. Three states: absent → acquire and process;
          // WACK-fresh → a live worker owns it, defer (nak with lease
          // delay — never term, never blind-ack: if the owner crashes the
          // lease expires and the deferred copy takes over); DONE →
          // completed-work straggler, ack without re-executing.
          // Redis erroring = transient infrastructure failure → throw
          // into the outer nak path (fail-closed, the message is safe in
          // the stream). Redis absent (service never initialized it) →
          // process without dedupe, logged once below.
          dedupeKey = `natsjs:dedupe:${opts.stream}:${m.seq}`;
          const redis = getRedisClient();
          if (redis !== null) {
            dedupeLeaseValue = String(Date.now());
            const acquired = await redis.set(dedupeKey, dedupeLeaseValue, {
              NX: true,
              PX: DEDUPE_LEASE_MS,
            });
            if (acquired === null) {
              const state = await redis.get(dedupeKey);
              if (state === "DONE") {
                m.ack();
                return;
              }
              m.nak(DEDUPE_LEASE_MS);
              return;
            }
            dedupeAcquired = true;
          } else if (!(process as unknown as { dedupeWarned?: boolean }).dedupeWarned) {
            (process as unknown as { dedupeWarned?: boolean }).dedupeWarned = true;
            logger.warn(
              `JetStream dedupe inactive on ${opts.stream}/${opts.durable} — no Redis client initialized; redeliveries may re-execute`,
              { tags: ["nats"] },
            );
          }
          heartbeat = setInterval(() => {
            m.working();
            if (dedupeAcquired) {
              getRedisClient()
                ?.set(dedupeKey!, dedupeLeaseValue!, { PX: DEDUPE_LEASE_MS, XX: true })
                .catch(() => {});
            }
          }, DEDUPE_HEARTBEAT_MS);
          const t0 = performance.now();
          let out: unknown;
          try {
            out = await opts.handler(inbound.data, {
              subject,
              headers: inbound.headers,
              info: { redeliveryCount: m.info.deliveryCount, streamSequence: m.seq },
              authUser,
            });
          } catch (handlerError) {
            const terminal = opts.isTerminal?.(handlerError) === true;
            const exhausted =
              opts.consumer?.maxDeliver !== undefined && m.info.deliveryCount >= opts.consumer.maxDeliver;
            // Exhausted-and-not-terminal publishes NOTHING here: the outer
            // catch owns the single MESSAGE_DELIVERY_EXHAUSTED result —
            // two results for one fire would double-publish the failure.
            if (terminal || !exhausted) {
              await publishJobResultMessage(subject, m.headers, {
                status: "failed",
                error_code: "HANDLER_ERROR",
                error_detail:
                  handlerError instanceof Error ? handlerError.message : String(handlerError),
                fire_seq: m.seq,
                fire_attempts: m.info.deliveryCount,
                duration_ms: Math.round(performance.now() - t0),
              });
            }
            if (terminal) {
              // Poison message — redelivery can never succeed, so terminate
              // instead of nak-looping. The lease is released: nothing will
              // ever reprocess this key, and DONE must not be written (the
              // work did NOT complete — terminal ≠ success).
              clearInterval(heartbeat);
              if (dedupeAcquired) {
                await getRedisClient()
                  ?.eval(DEDUPE_RELEASE_LUA, { keys: [dedupeKey!], arguments: [dedupeLeaseValue!] })
                  .catch(() => {});
              }
              m.term();
              return;
            }
            throw handlerError;
          }
          await publishJobResultMessage(subject, m.headers, {
            status: "succeeded",
            fire_seq: m.seq,
            fire_attempts: m.info.deliveryCount,
            duration_ms: Math.round(performance.now() - t0),
            report: typeof out === "object" && out !== null ? out : undefined,
          });
          // DONE before ack — a straggler redelivery after this point
          // short-circuits at the gate without re-executing. If we crash
          // between DONE and ack the straggler still finds DONE; if we
          // crash before DONE the lease expires and the copy takes over —
          // the residual at-least-once window shrinks to the crash-exact
          // instant, which no transport-level mechanism can close.
          if (dedupeAcquired) {
            await getRedisClient()
              ?.set(dedupeKey, "DONE", { PX: DEDUPE_DONE_TTL_MS, XX: true })
              .catch(() => {});
          }
          clearInterval(heartbeat);
          m.ack();
        } catch (error) {
          clearInterval(heartbeat);
          // Failure path — release the lease so redelivery reprocesses
          // fresh instead of deferring against a dead worker's key.
          // Compare-and-delete: only while the token is still ours (TOC-6).
          if (dedupeAcquired) {
            await getRedisClient()
              ?.eval(DEDUPE_RELEASE_LUA, { keys: [dedupeKey!], arguments: [dedupeLeaseValue!] })
              .catch(() => {});
          }
          span.recordException(error as Error);
          span.setStatus({ code: SpanStatusCode.ERROR });
          // Delivery-budget exhaustion: with maxDeliver declared, at the
          // last delivery a nak() is semantically empty — the server will
          // never redeliver, so the message would die silently (proven
          // empirically: num_pending=0, num_ack_pending=0, no log, no row).
          // Terminate VISIBLY instead: metadata-only evidence + one
          // governed failure result. The wire code states the exhaustion
          // fact, not the underlying error class — an unproven decrypt or
          // infrastructure failure is never re-labelled as poison.
          const exhausted =
            opts.consumer?.maxDeliver !== undefined && m.info.deliveryCount >= opts.consumer.maxDeliver;
          if (exhausted) {
            logger.error(`NATS delivery exhaustion — terminating without redelivery on "${subject}"`, {
              tags: ["nats"],
              event: "nats_delivery_exhausted",
              subject,
              stream: opts.stream,
              durable: opts.durable,
              stream_sequence: m.seq,
              delivery_count: m.info.deliveryCount,
              error_name: error instanceof Error ? error.name : "unknown",
            });
            // GAP-2/D8 cause chain: transport failures self-classify by
            // code-at-message-head (the wire convention — MESSAGE_* errors
            // carry their own code). When the terminal error is provably
            // one of those, embed `cause:<CODE>` so the failure budget
            // attributes the truthful class (crypto-caused exhaustion must
            // never misattribute job_fault). An arbitrary handler throw is
            // NOT proof of anything — never re-labelled, the detail stays
            // bare (the original design invariant).
            const rawError = error instanceof Error ? error.message : String(error);
            const cause = TRANSPORT_SELF_CLASSIFYING_CODES.find((c) => rawError.startsWith(c));
            await publishJobResultMessage(subject, m.headers, {
              status: "failed",
              error_code: "MESSAGE_DELIVERY_EXHAUSTED",
              error_detail: `MESSAGE_DELIVERY_EXHAUSTED: delivery budget exhausted after ${m.info.deliveryCount} deliveries${cause ? ` — cause:${cause}` : ""} — last error: ${rawError}`,
              fire_seq: m.seq,
              fire_attempts: m.info.deliveryCount,
            });
            m.term();
          } else {
            logger.error(`Error processing JetStream message on "${subject}"`, { tags: ["nats"], error: error });
            m.nak(5000);
          }
        } finally {
          span.end();
        }
      });
    };

    const pullConsumer = await js.consumers.get(opts.stream, opts.durable);
    (async () => {
      while (!stopped && NatsClient.isConnected()) {
        try {
          const batch = await pullConsumer.fetch({ max_messages: 10, expires: 5000 });
          for await (const m of batch) {
            if (stopped) {
              m.nak();
              continue;
            }
            await process(m);
          }
        } catch (error) {
          if (stopped) break;
          logger.error(`JetStream fetch failed on ${opts.stream}/${opts.durable}`, { tags: ["nats"], error: error });
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();

    const handle = {
      async close(): Promise<void> {
        stopped = true;
      },
    };
    // Hot-reload dedupe — same invariant as core subscribe: a reloaded
    // module replaces the previous fetch loop on this durable instead of
    // stacking one (stacked loops keep running the stale module's closure
    // and steal messages round-robin — silent split-brain consumption).
    const subKey = `${opts.stream}::${opts.durable}`;
    const reg = lifecycleRegistry();
    const prev = reg.jetstreamSubscriptions?.get(subKey);
    if (prev !== undefined) await prev.close().catch(() => {});
    (reg.jetstreamSubscriptions ??= new Map()).set(subKey, handle);
    return handle;
  }
}
