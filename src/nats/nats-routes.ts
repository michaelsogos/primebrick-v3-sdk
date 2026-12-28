/**
 * makeNatsRoutes / makeNatsRequestRoute — the ONLY legal way to expose NATS
 * endpoints. Mirrors makeRpcRouter for the message transport: auth
 * (GATEWAY-RESOLVED via verifyNatsMessage), RBAC (enforceNatsRbac), payload
 * validation, and optional Redis cache are MANDATORY middleware — no free
 * NATS endpoints, same as no free HTTP endpoints.
 *
 * Route kinds:
 *   - `makeNatsRoutes`      → fire-and-forget subscribers (the default)
 *   - `makeNatsRequestRoute` → governed correlation-reply endpoint: the caller
 *     publishes on the subject with a private _INBOX reply subject, the
 *     responder publishes the result there. Pure pub/sub primitives — this
 *     REPLACES the banned NatsClient.request()/subscribeRequest() while
 *     keeping auth+RBAC enforced. Caller side: `callNats()`.
 *
 * Queue groups: every subscription joins a queue named after the service
 * code by default → identical replicas get ONE copy round-robin; a service
 * that wants every message (e.g. cache invalidation listeners) passes
 * `queue: null` explicitly — visible and auditable in the declaration.
 */

import { createInbox, headers as natsHeaders, type Msg, type NatsConnection, type Subscription } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { decodeInboundMessage, encodeOutboundMessage, messageWithInboundView } from "./message-codec.js";
import {
  NatsClient,
  publishJobResultMessage,
  assertWithinMeshRetentionEnvelope,
  WORK_STREAM_DEFAULT_MAX_AGE_SECS,
} from "./nats-client.js";
import { internalIdentityHeaders } from "../http/internal-client.js";
import { extJsonParse, extJsonStringify } from "../json/ext-json.js";
import { verifyNatsMessage } from "../auth/verify-nats.js";
import { pinSubjectFor, pinAffinitySubjectFor, getInstanceAffinity, AFFINITY_PIN_HEADER } from "../service/instance-identity.js";
import { runWithPinChain } from "../service/pin-context.js";
import { msgHeader } from "./msg-headers.js";
import { enforceNatsRbac, RbacDeniedError } from "../auth/rbac-enforce.js";
import { AuthError } from "../auth/verify.js";
import { toValidationError, ValidationError } from "../http/rpc-router.js";
import { getAuthConfig } from "../auth/auth-config-cache.js";
import type { AuthUser } from "../auth/types.js";
import { logger } from "../lifecycle/logger.js";
import { lifecycleRegistry } from "../lifecycle/process-registry.js";
import { recordCallable } from "./callable-registry.js";

/**
 * Hot-reload dedupe for route subscriptions — the connection survives
 * module reloads while each reload re-registers its routes; replace the
 * previous subscription for the same subject+queue instead of letting a
 * stale module's closure keep answering deliveries.
 */
function dedupedSubscribe(nc: NatsConnection, subject: string, queue?: string): Subscription {
  const subKey = `route:${subject}::${queue ?? ""}`;
  const reg = (lifecycleRegistry().natsSubscriptions ??= new Map());
  const prev = reg.get(subKey);
  if (prev && typeof prev.unsubscribe === "function") prev.unsubscribe();
  const sub = nc.subscribe(subject, queue ? { queue } : undefined);
  reg.set(subKey, sub);
  return sub;
}

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * The callable payload contract — ONE declaration, both faces:
 *   - `schema`: the JSON Schema served to the census/FE/docs
 *     (typically `z.toJSONSchema(zodSchema)`);
 *   - `parse`:  the runtime validator bound to the SAME declaration
 *     (typically `zodSchema.parse`) — MANDATORY, runs on every message
 *     before the handler.
 *
 * A callable cannot list itself in `endpoints.callables` without runtime
 * validation — the field carries both, so an unvalidated contract is
 * undeclarable (enforcement over verification; no lint needed).
 */
export interface CallablePayloadContract<TReq = unknown> {
  schema: Record<string, unknown>;
  parse: (raw: unknown) => TReq;
}

export interface NatsRouteContext<TReq = unknown> {
  /**
   * Resolved caller (GATEWAY-RESOLVED headers). `undefined` for
   * service-lane routes (`verify` service check) — services have
   * no AuthUser.
   */
  user?: AuthUser;
  /** Validated request payload. */
  request: TReq;
  /** Raw NATS message — headers, subject, reply. */
  msg: Msg;
}

/**
 * Custom caller verification. Replaces the default
 * verifyNatsMessage+enforceNatsRbac chain. Return:
 *   - `AuthUser`  → caller verified (user available in ctx.user)
 *   - `undefined` → caller verified, no user (service-to-service lane identity)
 *   - `null`      → denied (auth error to the caller / drop for pub/sub)
 */
export type NatsRouteVerify = (msg: Msg) => Promise<AuthUser | null | undefined>;

/**
 * Service-to-service lane verification: declares explicitly that the route
 * carries no user context — the sealed A7 envelope (validated at the
 * transport layer before any route logic runs) IS the provenance proof, and
 * no user identity exists to resolve. Mount on routes that exist for
 * service-to-service traffic only (service.register, config.get, …).
 *
 * Routes that MAY carry user context depending on the lane must instead
 * deserialize opportunistically and decide inside the handler.
 */
export const serviceLaneVerify: NatsRouteVerify = async () => undefined;

export interface NatsRoute<TReq = unknown> {
  /** NATS subject, e.g. "emailsender.send". */
  subject: string;
  /**
   * Queue group. Default: the service code (one copy round-robin across
   * replicas). Pass `null` ONLY for broadcast listeners that must see every
   * message — that intent stays visible in the declaration.
   */
  queue?: string | null;
  /** RBAC permissions — MANDATORY unless `verify` is set. */
  permissions: readonly string[];
  rbacMode?: "any" | "all";
  /**
   * Service-identity verification (service-lane check) instead of
   * the default AuthUser+RBAC chain. Use for service-to-BE subjects where
   * the caller is a service, not a user.
   */
  verify?: NatsRouteVerify;
  /**
   * Enrollment channel — the route's `verify` REPLACES the global Layer-1
   * caller-verification layer entirely (it must do the equivalent check itself,
   * typically with `allowNewPrefix`). Only legal on routes whose purpose
   * is first-time client enrollment (service.register): everywhere else a
   * skipped L1 is a security hole and the flag must never be set.
   */
  enrollment?: boolean;
  /** Extra payload validator — runs AFTER the `payload_schema` contract
   *  parse, for checks the emitted JSON Schema cannot express (or any
   *  route carrying no contract). Throws on invalid shape. */
  validate?: (raw: TReq) => TReq;
  /**
   * Request payload contract — `{schema, parse}` (see
   * CallablePayloadContract). Declaring it lists the route in
   * `endpoints.callables` — the census schedulers/rule-forms consume —
   * AND wires the mandatory runtime validation. Omit for private routes:
   * a callable without a contract is not mappable.
   */
  payload_schema?: CallablePayloadContract<TReq>;
  /** i18n keys for the callable census entry (picker label/description). */
  label_key?: string;
  description_key?: string;
  /**
   * Durable work-item transport — the route is consumed through JetStream
   * (at-least-once + systemic Redis dedupe) instead of lossy core pub/sub.
   * The factory ensures the per-service workqueue stream `<SERVICECODE>`
   * capturing exactly this subject and wires the same verify/RBAC/contract
   * middleware — the declaration is identical, only the transport changes.
   * THE default for state-carrying work items (durability doctrine);
   * absence is legitimate only for the governed ephemeral exceptions.
   *
   * Retention honesty contract (ratified 2026-11-26, WP-C): the work stream
   * is born bounded — `WORK_STREAM_DEFAULT_MAX_AGE_SECS` (72h) when the plain
   * `true` form is used. The object form declares a per-stream override ONCE
   * (`max_age_secs`); values outside the ratified envelope
   * [floor 1h, cap 7d] are rejected at boot — retention is construction,
   * never a tunable a service can forget. Durable = contingency inside the
   * bound, never eternity: consumers must restart within the horizon.
   */
  durable?: boolean | { max_age_secs?: number };
  /**
   * The ONE service call. An object the handler returns is carried onto
   * the `jobs.result.*` outcome message as `report` (same convention as
   * `NatsClient.jetstreamSubscribe`) — a fire-and-forget route that wants
   * its execution report recorded on the run row just returns it.
   */
  handler: (ctx: NatsRouteContext<TReq>) => Promise<unknown>;
}

export interface NatsRequestRoute<TReq = unknown, TRes = unknown> {
  subject: string;
  queue?: string | null;
  /** RBAC permissions — MANDATORY unless `verify` is set. */
  permissions: readonly string[];
  rbacMode?: "any" | "all";
  /** Service-identity verification — see NatsRoute.verify. */
  verify?: NatsRouteVerify;
  /** Enrollment channel — see NatsRoute.enrollment. */
  enrollment?: boolean;
  /** Extra payload validator — runs AFTER the `payload_schema` contract
   *  parse (see NatsRoute.validate). */
  validate?: (raw: TReq) => TReq;
  /**
   * Request payload contract — `{schema, parse}` (see
   * CallablePayloadContract / NatsRoute.payload_schema).
   * `request`-kind callables additionally let the caller capture the reply
   * (execution outcome for run-recording).
   */
  payload_schema?: CallablePayloadContract<TReq>;
  /** i18n keys for the callable census entry (picker label/description). */
  label_key?: string;
  description_key?: string;
  /** Returns the reply payload — published to msg.reply. */
  handler: (ctx: NatsRouteContext<TReq>) => Promise<TRes>;
}

export interface NatsRouterDeps {
  /** Queue-group default — the registered service code. */
  serviceCode: string;
  /** Injectable for tests — defaults to NatsClient.getConnection(). */
  connection?: NatsConnection;
}

interface NatsReplyError {
  error: { code: string; message: string };
}

function isReplyError(x: unknown): x is NatsReplyError {
  if (!x || typeof x !== "object" || !("error" in x)) return false;
  const error = (x as { error?: unknown }).error;
  return (
    !!error &&
    typeof error === "object" &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { message?: unknown }).message === "string"
  );
}

/** Contract-first validation: the payload_schema `parse` ALWAYS runs when
 *  a contract is declared (mandatory — the callable's own zod), then any
 *  extra `validate` hook. Failures surface as `VALIDATION_ERROR`, never
 *  as a handler `INTERNAL_ERROR`. */
function runContract<TReq>(
  route: { payload_schema?: CallablePayloadContract<TReq>; validate?: (raw: TReq) => TReq },
  raw: unknown,
): TReq {
  try {
    const parsed = route.payload_schema ? route.payload_schema.parse(raw) : (raw as TReq);
    return route.validate ? route.validate(parsed) : parsed;
  } catch (e) {
    throw toValidationError(e);
  }
}

async function verifyAndAuthorize(
  msg: Msg,
  route: {
    permissions: readonly string[];
    rbacMode?: "any" | "all";
    verify?: NatsRouteVerify;
    enrollment?: boolean;
  },
): Promise<AuthUser | undefined> {
  // A7 — the client-shield publisher check is removed from the NATS user
  // layer: a valid sealed envelope can only be produced by a service holding
  // vault-derived message keys, so envelope validity IS the provenance proof
  // (stronger than a cleartext stamp). Provenance verification stays at the
  // HTTP edge, where the threat model is real. RBAC and route.verify are
  // unchanged.
  // Layer 2 — caller verification: custom service-auth hook, or the
  // default AuthUser + RBAC chain.
  if (route.verify) {
    const result = await route.verify(msg);
    if (result === null) throw new AuthError("SERVICE_AUTH_DENIED", "caller identity rejected");
    return result ?? undefined;
  }
  const user = await verifyNatsMessage(msg, getAuthConfig());
  enforceNatsRbac(user, route.permissions, route.rbacMode);
  return user;
}

// ─── Fire-and-forget subscribers ────────────────────────────────────────────

/**
 * Durable work-item transport wiring — the same governance chain as the
 * core path (verify/RBAC → contract parse → handler), consumed
 * through JetStream so the message survives consumer downtime and the
 * systemic dedupe in jetstreamSubscribe absorbs redeliveries.
 *
 * Stream topology: one workqueue stream per service (`<SERVICECODE>`),
 * capturing exactly the service's durable subjects — capture is
 * per-subject, so the publisher migrates independently and nothing is
 * lost in the cutover window. Filter subjects are disjoint by
 * construction (one route per subject), satisfying the workqueue
 * single-consumer-group constraint.
 */
/**
 * Per-stream retention declarations inside this process — the override is
 * declared ONCE per stream (ratified): two different `max_age_secs` values
 * on routes sharing the service stream are a contract violation, loud at
 * boot. Routes that don't express a preference (`true`) yield to the one
 * declared override; silence everywhere means the 72h default.
 */
const streamRetentionDeclarations = new Map<string, number>();

function resolveStreamMaxAgeSecs<TReq>(streamName: string, route: NatsRoute<TReq>): number {
  const declared =
    typeof route.durable === "object" && route.durable !== null ? route.durable.max_age_secs : undefined;
  if (declared !== undefined) {
    assertWithinMeshRetentionEnvelope(declared, `route ${route.subject}`);
    const previous = streamRetentionDeclarations.get(streamName);
    if (previous !== undefined && previous !== declared) {
      throw new Error(
        `stream ${streamName}: conflicting max_age_secs declarations (${previous}s vs ${declared}s) — ` +
          `the per-stream override is declared ONCE; routes sharing a stream must agree`,
      );
    }
    streamRetentionDeclarations.set(streamName, declared);
    return declared;
  }
  return streamRetentionDeclarations.get(streamName) ?? WORK_STREAM_DEFAULT_MAX_AGE_SECS;
}

// Per-stream registration mutex — the union-merge below is a read-modify-write
// and concurrent registrations (the brick boot fires separate makeNatsRoutes
// batches without awaiting them: herald's send+notify is the measured case)
// otherwise lose subjects to last-writer-wins whenever the stream is absent
// or partial. The race is dormant in steady state (existing full capture set
// makes every union identical) and lethal exactly on cold boot or post-wipe —
// measured live 2026-12-28: HERALD stream reborn with herald.notify only,
// herald.send.email lost until manual repair. Serializing makes intra-process
// convergence deterministic; the verify-retry loop inside covers the
// cross-process case (replica boots in production).
const streamMergeTails = new Map<string, Promise<unknown>>();

async function withStreamMergeLock<T>(streamName: string, fn: () => Promise<T>): Promise<T> {
  const prev = streamMergeTails.get(streamName) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  streamMergeTails.set(streamName, run.catch(() => {}));
  return run;
}

async function subscribeDurableRoute<TReq>(route: NatsRoute<TReq>, deps: NatsRouterDeps): Promise<void> {
  const streamName = deps.serviceCode.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const maxAgeSecs = resolveStreamMaxAgeSecs(streamName, route);
  // Union-merge with any existing capture set — a service registering
  // durable routes in multiple makeNatsRoutes batches must not shrink
  // the stream's subjects to the latest batch. Under the per-stream lock,
  // with verify-after-write: unions are monotonic and commutative, so the
  // convergent retry terminates even under cross-process races.
  await withStreamMergeLock(streamName, async () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      let subjects = [route.subject];
      try {
        const jsm = await NatsClient.getJetStreamManager();
        const info = await jsm.streams.info(streamName);
        const existing = (info.config.subjects ?? []).filter((s) => s !== route.subject);
        subjects = [...existing, route.subject];
      } catch {
        // Stream absent — first durable route creates it with this subject.
      }
      await NatsClient.ensureStream(streamName, subjects, { retention: "workqueue", syncSubjects: true, maxAgeSecs });
      try {
        const jsm = await NatsClient.getJetStreamManager();
        const verify = await jsm.streams.info(streamName);
        if ((verify.config.subjects ?? []).includes(route.subject)) return;
      } catch {
        // verify read failed — fall through to retry
      }
      await new Promise((r) => setTimeout(r, 150 + Math.random() * 300 * (attempt + 1)));
    }
    throw new Error(
      `JetStream stream "${streamName}" does not capture "${route.subject}" after 6 convergence rounds — the registration cannot be trusted`,
    );
  });

  const durableName = `${deps.serviceCode}-${route.subject.replace(/[^a-zA-Z0-9]/g, "_")}`;
  await NatsClient.jetstreamSubscribe<TReq>({
    stream: streamName,
    durable: durableName,
    filterSubject: route.subject,
    verify: async (m) => {
      try {
        return await verifyAndAuthorize(m as unknown as Msg, route);
      } catch (err) {
        // Auth/RBAC denial is TERMINAL — redelivery would re-deny the same
        // caller identity forever (same policy as the webhook template).
        if (err instanceof AuthError || err instanceof RbacDeniedError) return null;
        throw err;
      }
    },
    // A contract-validation failure can never succeed on redelivery — the
    // payload is immutable. Terminal, not a nak-loop.
    isTerminal: (err) => err instanceof ValidationError,
    handler: async (data, jmsg) => {
      // Pin-chain capture on the durable plane (S7): a durable stream never
      // captures `pin.>` by construction, so the ONLY continuation trigger
      // here is the affinity continuation header — the fallback-hop case.
      const continuesChain = msgHeader(jmsg.headers as never, AFFINITY_PIN_HEADER) !== null;
      const dispatch = async () => {
        const request = runContract(route, data);
        return await route.handler({
          user: jmsg.authUser,
          request,
          msg: { subject: jmsg.subject, headers: jmsg.headers } as unknown as Msg,
        });
      };
      if (continuesChain) return await runWithPinChain(dispatch);
      return await dispatch();
    },
  });
  logger.info(`Subscribed to ${route.subject} (durable, stream ${streamName})`, { tags: ["nats-sub"] });
}

/**
 * Register governed pub/sub subscribers. Errors are logged, never thrown
 * into the message loop — fire-and-forget has no caller to answer to.
 */
export async function makeNatsRoutes<TReq = unknown>(
  routes: NatsRoute<TReq>[],
  deps: NatsRouterDeps,
): Promise<Subscription[]> {
  const nc = deps.connection ?? (await NatsClient.getConnection());
  const subs: Subscription[] = [];

  for (const route of routes) {
    if (route.payload_schema) {
      recordCallable({
        subject: route.subject,
        kind: "pub",
        permissions: route.permissions,
        payload_schema: route.payload_schema.schema,
        label_key: route.label_key,
        description_key: route.description_key,
      });
    }

    // Instance-pin shadow (arch-dynamic-port-fabric S1): EVERY route — core
    // or durable — is also mounted on `pin.<instance-id>.<subject>`, WITHOUT
    // queue group and through core NATS only. The shadow is instance-exclusive
    // by subject construction (no other replica ever subscribes it), ephemeral
    // by stream construction (no platform stream captures `pin.>`), and runs
    // the IDENTICAL governance chain — same verify/RBAC/contract/handler.
    // Pinned traffic is how a test forces deliverability to its own replica
    // while the shared fabric keeps production semantics for everything else.
    const processCore = async (msg: Msg): Promise<void> => {
      const t0 = performance.now();
      // Pin-chain capture (S7, D7.4): the chain context is established when
      // the message arrives on ANY pin shadow subject (exact or affinity)
      // OR carries the affinity continuation header — the fallback-hop case,
      // where a mid-chain publish went canonical because that brick has no
      // affinity twin but downstream hops must still attempt theirs.
      // Presence, never value: the affinity a brick propagates is its own.
      const continuesChain =
        msg.subject.startsWith("pin.") || msgHeader(msg.headers, AFFINITY_PIN_HEADER) !== null;
      const dispatch = async (): Promise<void> => {
      try {
        const inbound = await decodeInboundMessage(msg.data, msg.headers);
        const view = messageWithInboundView(msg, inbound);
        const user = await verifyAndAuthorize(view, route);
        const request = runContract(route, inbound.data);
        const out = await route.handler({ user, request, msg: view });
        await publishJobResultMessage(route.subject, msg.headers, {
          status: "succeeded",
          duration_ms: Math.round(performance.now() - t0),
          report: typeof out === "object" && out !== null ? out : undefined,
        });
      } catch (err) {
        await publishJobResultMessage(route.subject, msg.headers, {
          status: "failed",
          error_code:
            err instanceof AuthError ||
            (err != null &&
              typeof (err as { internal_code?: unknown }).internal_code === "string")
              ? (err as { internal_code: string }).internal_code
            : err instanceof RbacDeniedError ? "RBAC_PERMISSION_DENIED"
            : err instanceof ValidationError ? "VALIDATION_ERROR"
            : "HANDLER_ERROR",
          error_detail: err instanceof Error ? err.message : String(err),
          duration_ms: Math.round(performance.now() - t0),
        });
        if (err instanceof AuthError || err instanceof RbacDeniedError) {
          logger.warn(`${route.subject} denied: ${err.message}`, { tags: ["nats-routes"] });
        } else if (err instanceof ValidationError) {
          logger.warn(`${route.subject} payload rejected: ${err.message}`, { tags: ["nats-routes"] });
        } else {
          logger.error(`${route.subject} handler error`, { tags: ["nats-routes"], error: err });
        }
      }
      };
      if (continuesChain) await runWithPinChain(dispatch);
      else await dispatch();
    };
    const pinShadow = dedupedSubscribe(nc, pinSubjectFor(route.subject), undefined);
    subs.push(pinShadow);
    (async () => {
      for await (const msg of pinShadow) await processCore(msg);
    })();

    // Affinity-pin shadow (S7, D7.7): replicas carrying an affinity also
    // subscribe `pin.af.<affinity>.<subject>` — same governance chain, core
    // NATS only, WITH a queue group keyed affinity+service so parallel
    // same-affinity replicas share the work exactly like canonical ones
    // (lanes run single-instance by devstack construction; the correct
    // shape costs nothing and never relies on that).
    const affinity = getInstanceAffinity();
    if (affinity) {
      const affinityShadow = dedupedSubscribe(
        nc,
        pinAffinitySubjectFor(route.subject, affinity),
        `pin-af-${affinity}-${deps.serviceCode ?? "svc"}`,
      );
      subs.push(affinityShadow);
      (async () => {
        for await (const msg of affinityShadow) await processCore(msg);
      })();
    }

    if (route.durable) {
      // Durable handles self-register in the lifecycle registry (hot-reload
      // dedupe inside jetstreamSubscribe) — no core Subscription to return.
      await subscribeDurableRoute(route, deps);
      continue;
    }
    const queue = route.queue === null ? undefined : (route.queue ?? deps.serviceCode);
    const sub = dedupedSubscribe(nc, route.subject, queue);
    subs.push(sub);

    (async () => {
      for await (const msg of sub) await processCore(msg);
    })();
  }
  return subs;
}

// ─── Correlation-reply endpoints (replaces NATS req/res) ────────────────────

/**
 * Register a governed request/reply-style endpoint over pure pub/sub:
 * the caller publishes with `reply: <private inbox>`; the response is
 * published back there. Auth + RBAC enforced exactly like makeNatsRoutes;
 * denials/failures reply with `{ error: { code, message } }`.
 */
export async function makeNatsRequestRoute<TReq = unknown, TRes = unknown>(
  routes: NatsRequestRoute<TReq, TRes>[],
  deps: NatsRouterDeps,
): Promise<Subscription[]> {
  const nc = deps.connection ?? (await NatsClient.getConnection());
  const subs: Subscription[] = [];

  for (const route of routes) {
    if (route.payload_schema) {
      recordCallable({
        subject: route.subject,
        kind: "request",
        permissions: route.permissions,
        payload_schema: route.payload_schema.schema,
        label_key: route.label_key,
        description_key: route.description_key,
      });
    }

    // Instance-pin shadow — same construction as makeNatsRoutes: the
    // request/reply chain runs identically on `pin.<instance-id>.<subject>`,
    // so a test can callNats its own replica deterministically.
    const processCore = async (msg: Msg): Promise<void> => {
      const replyError = async (code: string, message: string, extra?: Record<string, unknown>) => {
        if (msg.reply) {
          const outbound = await encodeOutboundMessage({ error: { code, message, ...(extra ? { extra } : {}) } });
          msg.respond(outbound.payload);
        }
      };
      const t0 = performance.now();
      // Pin-chain capture — same construction as makeNatsRoutes (S7, D7.4).
      const continuesChain =
        msg.subject.startsWith("pin.") || msgHeader(msg.headers, AFFINITY_PIN_HEADER) !== null;
      const dispatch = async (): Promise<void> => {
      try {
        const inbound = await decodeInboundMessage(msg.data, msg.headers);
        const view = messageWithInboundView(msg, inbound);
        const user = await verifyAndAuthorize(view, route);
        const request = runContract(route, inbound.data);
        const result = await route.handler({ user, request, msg: view });
        if (msg.reply) msg.respond((await encodeOutboundMessage(result ?? null)).payload);
        await publishJobResultMessage(route.subject, msg.headers, {
          status: "succeeded",
          duration_ms: Math.round(performance.now() - t0),
        });
      } catch (err) {
        await publishJobResultMessage(route.subject, msg.headers, {
          status: "failed",
          error_code:
            err instanceof AuthError ||
            (err != null &&
              typeof (err as { internal_code?: unknown }).internal_code === "string")
              ? (err as { internal_code: string }).internal_code
            : err instanceof RbacDeniedError ? "RBAC_PERMISSION_DENIED"
            : err instanceof ValidationError ? "VALIDATION_ERROR"
            : "HANDLER_ERROR",
          error_detail: err instanceof Error ? err.message : String(err),
          duration_ms: Math.round(performance.now() - t0),
        });
        if (err instanceof AuthError) {
          replyError(err.internal_code, err.message);
        } else if (err instanceof RbacDeniedError) {
          replyError("RBAC_PERMISSION_DENIED", err.message);
        } else if (err instanceof ValidationError) {
          replyError("VALIDATION_ERROR", err.message, err.extra);
        } else {
          logger.error(`${route.subject} request handler error`, { tags: ["nats-routes"], error: err });
          replyError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
        }
      }
      };
      if (continuesChain) await runWithPinChain(dispatch);
      else await dispatch();
    };
    const pinShadow = dedupedSubscribe(nc, pinSubjectFor(route.subject), undefined);
    subs.push(pinShadow);
    (async () => {
      for await (const msg of pinShadow) await processCore(msg);
    })();

    // Affinity-pin shadow — same construction as makeNatsRoutes (S7, D7.7).
    const affinity = getInstanceAffinity();
    if (affinity) {
      const affinityShadow = dedupedSubscribe(
        nc,
        pinAffinitySubjectFor(route.subject, affinity),
        `pin-af-${affinity}-${deps.serviceCode ?? "svc"}`,
      );
      subs.push(affinityShadow);
      (async () => {
        for await (const msg of affinityShadow) await processCore(msg);
      })();
    }

    const queue = route.queue === null ? undefined : (route.queue ?? deps.serviceCode);
    const sub = dedupedSubscribe(nc, route.subject, queue);
    subs.push(sub);

    (async () => {
      for await (const msg of sub) await processCore(msg);
    })();
  }
  return subs;
}

/**
 * Caller side of the correlation-reply pattern — the governed replacement
 * for `NatsClient.request()`. Publishes on `subject` with a private reply
 * inbox and resolves with the responder's payload (or rejects on
 * `{error}`/timeout). Auth headers are the caller's responsibility (BE
 * uses `buildNatsAuthHeaders` to forward the resolved user).
 */
export async function callNats<TRes = unknown>(
  subject: string,
  data: unknown,
  opts: { timeoutMs?: number; headers?: Record<string, string>; connection?: NatsConnection; natsClient?: typeof NatsClient } = {},
): Promise<TRes> {
  const nc = opts.connection ?? (await (opts.natsClient ?? NatsClient).getConnection());
  const inbox = createInbox();
  const timeoutMs = opts.timeoutMs ?? 5000;

  const outbound = await encodeOutboundMessage(data, opts.headers);
  return new Promise<TRes>((resolve, reject) => {
    const timer = setTimeout(() => {
      sub.unsubscribe();
      reject(new Error(`callNats timeout after ${timeoutMs}ms on ${subject}`));
    }, timeoutMs);

    const sub = nc.subscribe(inbox, { max: 1 });
    (async () => {
      for await (const msg of sub) {
        clearTimeout(timer);
        try {
          // NATS no-responder fast-fail: the server answers immediately with
          // a headers-only empty reply carrying status code 503 when no
          // subscriber exists for the subject (verified empirically against
          // NATS 2.14 — 100 was the legacy informational shape). Without this
          // check the decode yields null and callers crash on a cryptic
          // null-deref — a boot race must name its real cause instead.
          if (msg.headers && msg.headers.code === 503) {
            reject(new Error(`no responders for ${subject}`));
            continue;
          }
          const decoded = (await decodeInboundMessage<unknown>(msg.data, msg.headers)).data;
          if (isReplyError(decoded)) {
            reject(new Error(`${decoded.error.code}: ${decoded.error.message}`));
          } else {
            resolve(decoded as TRes);
          }
        } catch (e) {
          reject(e);
        }
      }
    })();

    let hdrs;
    const transportEntries = Object.entries(outbound.transportHeaders);
    if (transportEntries.length > 0) {
      hdrs = natsHeaders();
      for (const [k, v] of transportEntries) hdrs.set(k, v);
    }
    // Stamp service identity (User-Agent) — observability attribution on
    // every hop. Identity is applied AFTER caller headers so it can never
    // be overridden. No-op until configureInternalClient() runs.
    const identity = internalIdentityHeaders();
    if (identity) {
      hdrs ??= natsHeaders();
      for (const [name, value] of Object.entries(identity)) hdrs.set(name.toLowerCase(), value);
    }
    nc.publish(subject, outbound.payload, { reply: inbox, headers: hdrs });
  });
}