/**
 * makeRpcRouter — the ONLY legal way to expose non-entity HTTP routes on a
 * microservice. Closed-by-design counterpart of the BE's `makeEntityRouter`:
 * the mandatory chain (auth → RBAC → validation → ONE handler → RFC 7807)
 * is baked in and cannot be bypassed by the consumer.
 *
 * Auth kinds:
 *   "user"    — GATEWAY-RESOLVED: deserialize AuthUser headers (edge-provenanced)
 *   "api_key" — API key verification via ApiKeyPort (e.g. S2S receivers)
 *   "public"  — explicitly unauthenticated (openapi.json); auditable because
 *               it must be declared in the route definition
 *
 * `streaming: "sse"` is a governed route kind: the handler receives an
 * SseWriter and owns the response; the router skips JSON serialization.
 *
 * Everything not produced by this factory (or makeEntityRouter) is dead
 * code: `createMicroservice` mounts only factory-produced route handlers.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { extJsonParse, extJsonStringify } from "../json/ext-json.js";
import { verifyHttpRequest } from "../auth/verify-http.js";
import { verifyApiKey } from "../auth/verify-api-key.js";
import { HttpHeaderProvider } from "../auth/header-provider.js";
import { getAuthConfig } from "../auth/auth-config-cache.js";
import { enforceHttpRbac } from "../auth/rbac-enforce.js";
import { AuthError, type AuthPorts } from "../auth/verify.js";
import { RbacDeniedError } from "../auth/rbac-enforce.js";
import { runWithSession, type Session } from "../auth/session-context.js";
import { runWithPinChain } from "../service/pin-context.js";
import { INSTANCE_PIN_HEADER } from "../service/instance-identity.js";
import type { ActionColor, ActionVariant } from "@primebrick/core";
import type { AuthUser } from "../auth/types.js";
import type { ApiKeyPort } from "../auth/ports/api-key-port.js";
import { createSseWriter } from "../sse/sse-writer.js";
import type { SseWriter } from "../sse/types.js";
import {
  assertMfaStepUp,
  consumeMfaActionAuthorization,
  MfaConsumeUnavailableError,
  MfaStepUpRequiredError,
  type MfaConsumeFn,
  type MfaStepUpSpec,
} from "../auth/mfa-step-up.js";
import {
  deriveTrafficIpKey,
  makeRedisTrafficPort,
  readTrafficProxyConfig,
  TrafficConfigError,
  type TrafficClass,
  type TrafficConsumeInput,
  type TrafficPort,
} from "./traffic/rate-limit.js";
import { logger } from "../lifecycle/logger.js";
import { stashRequestBodyCapture } from "../telemetry/payload-capture.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type RpcAuthKind = "user" | "api_key" | "public";
export type RpcMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

/**
 * Extraction context handed to the traffic `user_key` extractor.
 * The extractor is a pure function of the request envelope — body AND
 * headers, cookies, query and path params — so credential keying can use
 * whatever channel the credential actually travels in (JSON body for
 * login, cookie for session-bound flows, header for API keys, query for
 * GET links). Returning null/undefined means "no account identity
 * extractable" — the request is counted IP-only (SDK-sanctioned fallback).
 */
export interface TrafficKeyContext {
  /** Parsed ext-json body (undefined when absent or malformed). */
  body: unknown;
  /** Raw request headers (node lowercase form). */
  headers: import("node:http").IncomingHttpHeaders;
  /** Parsed Cookie header — name → decoded value. */
  cookies: Record<string, string>;
  /** URL query parameters. */
  query: URLSearchParams;
  /** Path params extracted from `:name` segments. */
  params: Record<string, string>;
}

/** Minimal cookie-header parser — split on ';', first '=' separates, values decoded best-effort. */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

/** RFC 6749/7591 business error — thrown by handlers on error_format:"oauth"
 *  routes, serialized as {error, error_description} with the given status. */
export class OAuthError extends Error {
  constructor(
    public readonly oauth_error: string,
    description: string,
    public readonly status: number = 400,
  ) {
    super(description);
    this.name = "OAuthError";
  }
}

export interface RpcRouteTraffic {
  /** Traffic-enforcement class. Default derives from `auth`: public → auth-public,
   *  user → authed, api_key → internal. */
  class?: TrafficClass;
  /** Extracts the credential identifier from the request envelope (body,
   *  headers, cookies, query, path params).
   *  Legal on pre-auth classes only (`auth-public`, `webhook`) — post-auth
   *  classes key on the proven session identity, never on extractor output.
   *  Required on credential-bearing body-capable pre-auth routes unless
   *  `ip_only` is explicit. */
  user_key?: (ctx: TrafficKeyContext) => string | null | undefined;
  /** Visible declaration that this pre-auth route is intentionally keyed only by IP. */
  ip_only?: boolean;
  /** Route-override selector (`[a-z0-9_]+`) — the route consumes an ADDITIONAL
   *  pattern-keyed budget configured by `security_rate_limit_route_<key>_*`
   *  rows, on top of the always-consumed class budget. Missing rows degrade
   *  to class-budget-only with a visible security event. */
  limit_key?: string;
  /** Success-reward suppression. Default true: a 2xx with an extracted user_key
   *  resets the account bucket (forgives typos before the final success).
   *  Set false on routes that embed the outcome in the BODY — anti-enumeration
   *  designs answering 200 {"verified":false} — where status-based reward would
   *  forgive every failed brute-force attempt and erase the budget.
   *  Reward exists only on `auth-public` — post-auth classes never refund:
   *  every legitimate request is a 2xx, a reward would erase the budget. */
  success_reward?: boolean;
  /** Required auditable reason when `class` is `exempt`. */
  exempt_reason?: string;
}

export interface RpcRouteContext<
  TBody = unknown,
  TParams extends Record<string, string> = Record<string, string>,
> {
  /** Resolved caller — undefined only for `auth: "public"` routes. */
  user?: AuthUser;
  /** Path params extracted from `:name` segments. */
  params: TParams;
  query: URLSearchParams;
  /** Parsed+validated body (output of the route's `body` validator). */
  body: TBody;
  req: IncomingMessage;
  res: ServerResponse;
  /** Present only when `streaming: "sse"` — handler owns the response. */
  sse?: SseWriter;
}

export interface RpcRoute<
  TBody = unknown,
  TParams extends Record<string, string> = Record<string, string>,
> {
  method: RpcMethod;
  /** Absolute path, `:param` segments supported (e.g. "/api/v1/ai/conversations/:uuid"). */
  path: string;
  /**
   * RBAC permissions — MANDATORY for `auth: "user"`/`"api_key"` routes.
   * Only `auth: "public"` routes may omit it.
   */
  permissions?: readonly string[];
  rbacMode?: "any" | "all";
  /** Auth kind. Default "user" (gateway-resolved). */
  auth?: RpcAuthKind;
  /** Traffic-rate-limit declaration. The class derives from `auth` when omitted;
   *  Phase-1 enforcement is active for `auth-public` only. */
  traffic?: RpcRouteTraffic;
  /**
   * Body validator — receives the raw parsed JSON (or the raw text when
   * `rawBody` is set) and returns the parsed body. Throw anything to
   * produce a 400 VALIDATION_ERROR (use zod's `.parse`, or a manual
   * shape check).
   */
  body?: (raw: unknown) => TBody;
  /**
   * Read the body as raw text instead of parsing JSON — for pass-through
   * routes (e.g. webhook ingress) that must forward the payload verbatim.
   */
  rawBody?: boolean;
  /** "form" = the body may arrive as application/x-www-form-urlencoded (RFC 6749
   *  token endpoint) — parsed into a plain object before the validator runs.
   *  JSON bodies remain accepted (ratified tolerance for existing clients).
   *  "binary" = the body is raw bytes (e.g. object-storage ticket upload) —
   *  buffered byte-exact into a Buffer and handed to the validator untouched;
   *  never decoded as text. Buffered by construction (the internal signing
   *  contract hashes whole bodies) — size policy belongs to the validator. */
  body_format?: "form" | "binary";
  /** "oauth" = errors on this route use RFC 6749/7591 shapes ({error, error_description})
   *  instead of RFC 7807 — OAuth clients cannot parse problem+json. */
  error_format?: "oauth";
  /** "sse" = governed streaming route: handler gets `ctx.sse`, owns res. */
  streaming?: "sse";
  /**
   * MFA step-up — only legal on `auth: "user"` routes. The client must send
   * a single-use action authorization token in `x-mfa-action-authorization`
   * (minted by BE step-up endpoints); the router delegates the consume to
   * the BE via `auth.mfa.consume`. Missing/invalid → 403 with
   * `extra.mfa_step_up_required` so the FE shows the step-up dialog.
   */
  mfa?: MfaStepUpSpec;
  /**
   * OpenAPI metadata — consumed by `rpcSpec()`/`buildOpenApiSpec()` to emit
   * this route in the service's auto-generated `/api/v1/openapi.json`.
   * Routes without it are still documented (path+method+security derived),
   * but `summary`/`description`/schemas make them first-class.
   */
  openapi?: import("./openapi.js").RpcRouteOpenApi;
  /**
   * Entity-op binding — declares this route as a custom entity action.
   * `makeServiceRoutes` emits `op` into `<entity>`'s `meta.actions` with
   * this route's `method`/`path` as the declared endpoint, so consumers
   * dispatch writes on the endpoint contract (row/bulk custom CTAs).
   * The route itself stays a normal RPC route — wire is always
   * `/api/v1/actions/…`-style, never entity CRUD paths.
   *
   * `crud_action` — DECLARED CRUD OVERRIDE: this route REPLACES the
   * standard op (`"delete"`, `"restore"`, …) in `meta.actions` — the
   * standard action entry keeps its CTA position/gating but dispatches to
   * this endpoint, inheriting `cta` chrome (translation_key→label_key,
   * icon, color). No custom action is synthesized. The companion
   * entity-route for that op MUST be disabled explicitly in the entity
   * router config — overrides are deliberate, never implicit.
   *
   * `result_sheet` — DISPLAY-ONCE RESULT CHANNEL (recovery-codes
   * pattern): the op's success response is a one-time reveal (credential
   * secrets, KMS passphrases). Names a remote sheet declared in the
   * module's `nav.sheets[]` (`<module>.<name>`). After a successful
   * dispatch the host opens that sheet passing the response verbatim as
   * sheet props — the reveal never renders anywhere else. The
   * declaration rides `meta.actions` (`result_sheet` on the op's entry),
   * so every surface — form create flow, row/bulk custom CTAs — consumes
   * the same contract with zero per-page wiring.
   */
  entity_op?: { entity: string; op: string; cta?: EntityOpCta; crud_action?: string; result_sheet?: string };
  /** The ONE service call — business logic lives behind it, not here. */
  handler: (ctx: RpcRouteContext<TBody, TParams>) => Promise<unknown>;
}

/**
 * CTA chrome authored on the route — `makeServiceRoutes` derives the
 * `meta.table.row_custom_actions`/`bulk_custom_actions` entry from it.
 * Everything not declared is inferred:
 *   - `placement`   → `op` ending in `_all` ⇒ `bulk`, else `row`
 *   - `row_key`     → the entity meta's `uid`
 *   - `translation_key` → `<entities_ns>.actions.<op>`
 *   - `required_permission` → this route's `permissions`
 *   - `require_step_up`     → `true` when the route declares `mfa`
 *   - `requires_selection`  → `false` for `*_all` bulk ops
 */
export interface EntityOpCta {
  /** `row` = per-record menu CTA; `bulk` = selection toolbar CTA;
   *  `entity` = entity-level CTA in the FIRST table toolbar beside the
   *  create CTA — selection-independent by construction (e.g. `new_folder`
   *  on a file explorer). Synthesizes into `meta.table.entity_custom_actions`.
   *  Default: `*_all` ops are `bulk`, everything else `row`. */
  placement?: "row" | "bulk" | "entity";
  /** Row→body binding — the op's request body receives
   *  `{[row_key]: row[row_key]}`. Default: entity meta `uid` (usually
   *  `uuid`). Declare when the op binds a different field (e.g.
   *  `schedule_subject`). */
  row_key?: string;
  /** Lucide icon name — absent renders an icon-less CTA. */
  icon?: string;
  /** Semantic color for icon + label together — closed `ActionColor`
   *  vocabulary, never a free-form CSS class. */
  color?: ActionColor;
  /** CTA shape — `default` (filled severity) or `outline` (gradient
   *  ghost). CTA-only axis, never reaches the dialog. `outline` requires
   *  an explicit non-neutral `color` — `validateActionChrome` rejects
   *  the ambiguous pair at construction. */
  variant?: ActionVariant;
  /** i18n key for the CTA label — default `<entities_ns>.actions.<op>`. */
  translation_key?: string;
  /** i18n key for a pre-dispatch confirmation dialog. */
  confirm_key?: string;
  /** i18n key for the in-flight confirm-button label (standard-op dialogs
   *  merged via `crud_action`; default `app.common.{deleting,restoring}`). */
  busy_key?: string;
  /** Per-row visibility gate — show the CTA only when `row[field]` is in
   *  `values` (e.g. `resume` only on `paused` rows, `enable` only when
   *  `enabled === false`). */
  visible_on?: { field: string; values: (string | number | boolean | null)[] };
  /** Per-row disabled gate (D3 ratificata 2027-01-01) — the CTA stays
   *  visible but renders inert when `row[field]` is in `values`: the user
   *  must SEE the action exists and is off — hiding it would erase the very
   *  affordance whose explanation (the security sheet) the design demands. */
  disabled_on?: { field: string; values: (string | number | boolean | null)[] };
  /** Declare when the op is irreversible (oblio-class: what it destroys can
   *  never be recovered) — the ONE confirm dialog renders the irreversible
   *  warning chrome. Default: purge-family ops only. */
  irreversible?: boolean;
  /** Bulk ops only — require a selection and post `selected_uuids`.
   *  Default `false` for `*_all` global ops. */
  requires_selection?: boolean;
  /** Require an MFA step-up before dispatch — default `true` when the
   *  route declares `mfa`. */
  require_step_up?: boolean;
  /** Disable the CTA on soft-deleted rows. */
  disabled_when_deleted?: boolean;
}

export interface RpcRouterDeps {
  /**
   * Required only if any route uses `auth: "api_key"`. Either the port
   * itself or a lazy getter resolved at request time (for ports wired
   * after router construction, e.g. `authDependencySetters`).
   */
  apiKeyPort?: ApiKeyPort | (() => ApiKeyPort | null | undefined);
  /**
   * Required only when the service itself IS the authenticating edge (the
   * BE — STANDALONE deployment shape). When wired, `auth: "user"` routes
   * verify the caller directly: bearer header or `access_token` cookie,
   * JWT through OIDC discovery, user resolution through these ports.
   * Microservices NEVER wire this — they stay gateway-resolved by design,
   * deserializing the edge-provenanced AuthUser headers. Either the ports
   * or a lazy getter resolved at request time (ports are typically wired
   * after router construction, e.g. in the BE boot tasks).
   */
  authPorts?: AuthPorts | (() => AuthPorts | null | undefined);
  /**
   * Override for the traffic-rate-limit port — defaults to the Redis-backed
   * governed implementation. Either the port or a lazy getter resolved at
   * request time. Injectable for tests and for bespoke deployment wiring.
   */
  trafficPort?: TrafficPort | (() => TrafficPort | null | undefined);
  /**
   * Override for the MFA action-authorization consume — defaults to the
   * governed `auth.mfa.consume` correlation call to the BE. Injectable for
   * tests only.
   */
  mfaConsume?: MfaConsumeFn;
}

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) => Promise<boolean>;

// ─── Factory brand (runtime enforcement) ────────────────────────────────────
// `Symbol.for` (global registry) so the brand survives multiple SDK copies
// in the same process (e.g. tsx + bundled dist).

const ROUTE_HANDLER_BRAND: unique symbol = Symbol.for(
  "primebrick.sdk.factory-route-handler",
);

export function brandRouteHandler(h: RouteHandler): RouteHandler {
  (h as unknown as Record<symbol, unknown>)[ROUTE_HANDLER_BRAND] = true;
  return h;
}

/**
 * True when `h` was produced by an approved factory — `makeRpcRouter`,
 * `composeRouteHandlers`, or `makeOpenApiHandler`. `createMicroservice`
 * refuses to mount anything else at startup.
 */
export function isFactoryRouteHandler(h: unknown): h is RouteHandler {
  return (
    typeof h === "function" &&
    (h as unknown as Record<symbol, unknown>)[ROUTE_HANDLER_BRAND] === true
  );
}

// ─── Internals ──────────────────────────────────────────────────────────────

interface CompiledRoute {
  route: RpcRoute;
  regex: RegExp;
  paramNames: string[];
}

function compilePath(path: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const segs = path.split("/");
  // Trailing wildcard `:name*` — captures zero or more remaining
  // segments (optional). Only legal as the last segment.
  let suffix = "";
  let wildcardName: string | null = null;
  const last = segs[segs.length - 1];
  if (last.startsWith(":") && last.endsWith("*")) {
    if (segs.some((s, i) => i < segs.length - 1 && s.endsWith("*"))) {
      throw new Error(`compilePath: wildcard ":param*" is only allowed as the last segment (${path})`);
    }
    wildcardName = last.slice(1, -1);
    segs.pop();
    suffix = "(?:/(.*))?";
  }
  const pattern = segs
    .map((seg) => {
      if (seg.startsWith(":")) {
        paramNames.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  // The wildcard capture is the LAST group — push its name after the
  // positional params so indices line up with the regex groups.
  if (wildcardName) paramNames.push(wildcardName);
  return { regex: new RegExp(`^${pattern}${suffix}$`), paramNames };
}

async function readTextBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf-8");
  // Journal capture funnel — the capture never taps the stream; it stashes
  // the exact copy this reader already materialized (see payload-capture).
  stashRequestBodyCapture(req, text);
  return text;
}

async function readBinaryBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const text = await readTextBody(req);
  if (!text) return undefined;
  try {
    return extJsonParse(text);
  } catch {
    throw new ValidationError("Request body is not valid JSON");
  }
}

export class ValidationError extends Error {
  /** Stable machine code surfaced in the RFC 7807 body — FE error handling
   *  keys off it (e.g. "VERSION_REQUIRED"), never off the message. */
  readonly internal_code: string;
  /** Structured payload surfaced as RFC 7807 `extra` — a NATIVE object (the
   *  FE error viewer renders `extra.issues` as a table). Never serialized:
   *  `detail`/`message` carry the human-readable summary only. */
  readonly extra?: Record<string, unknown>;
  constructor(message: string, internal_code = "VALIDATION_ERROR", extra?: Record<string, unknown>) {
    super(message);
    this.name = "ValidationError";
    this.internal_code = internal_code;
    this.extra = extra;
  }
}

/** Wrap a validator throw into a `ValidationError`. Schema validators (zod
 *  & friends) dump their issue list into `err.message` as a JSON string —
 *  unusable as RFC 7807 `detail` (it renders as raw JSON in the toast and
 *  hides `extra.issues` from the error viewer). When the throw carries an
 *  `issues[]` array — zod's `ZodError` shape, detected structurally so the
 *  SDK stays validator-agnostic — issues become `{path, code, message}`
 *  rows in `extra.issues`, and `detail` is the joined human summary. */
export function toValidationError(e: unknown): ValidationError {
  if (e instanceof ValidationError) return e;
  const issues = (e as { issues?: unknown } | null)?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    const norm = issues.map((i) => {
      const iss = i as { path?: Array<string | number>; code?: string; message?: string };
      return {
        path: Array.isArray(iss.path) ? iss.path.join(".") : "",
        code: typeof iss.code === "string" ? iss.code : "invalid",
        message: typeof iss.message === "string" ? iss.message : "invalid value",
      };
    });
    const detail = norm.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");
    return new ValidationError(detail, "VALIDATION_ERROR", { issues: norm });
  }
  return new ValidationError(e instanceof Error ? e.message : String(e));
}

function sendRfcError(
  res: ServerResponse,
  status: number,
  title: string,
  detail: string,
  options?: { internal_code?: string; instance?: string; severity?: string; extra?: Record<string, unknown> },
): void {
  const body = {
    type: `https://primebrick.io/errors/${options?.internal_code ?? "error"}`,
    title,
    status,
    detail,
    instance: options?.instance,
    internal_code: options?.internal_code,
    severity: options?.severity ?? (status >= 500 ? "HIGH" : "MEDIUM"),
    extra: options?.extra,
  };
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(extJsonStringify(body));
}

function deriveTrafficClass(route: RpcRoute): TrafficClass {
  if (route.traffic?.class) return route.traffic.class;
  const auth = route.auth ?? "user";
  if (auth === "public") return "auth-public";
  if (auth === "api_key") return "internal";
  return "authed";
}

function validateTrafficDeclaration(route: RpcRoute): void {
  const trafficClass = deriveTrafficClass(route);
  const traffic = route.traffic;
  if (!["auth-public", "authed", "internal", "webhook", "exempt"].includes(trafficClass)) {
    throw new Error(`makeRpcRouter: route ${route.method} ${route.path} declares unknown traffic class "${String(trafficClass)}".`);
  }
  if (trafficClass === "exempt") {
    if (!traffic?.exempt_reason) {
      throw new Error(`makeRpcRouter: route ${route.method} ${route.path} declares traffic class "exempt" without exempt_reason.`);
    }
    if (traffic.user_key || traffic.ip_only || traffic.limit_key) {
      throw new Error(`makeRpcRouter: route ${route.method} ${route.path} declares exempt traffic with user_key/ip_only/limit_key — invalid combination.`);
    }
    return;
  }
  if (traffic?.exempt_reason) {
    throw new Error(`makeRpcRouter: route ${route.method} ${route.path} declares exempt_reason but traffic class is "${trafficClass}".`);
  }
  if (traffic?.limit_key !== undefined && !/^[a-z0-9][a-z0-9_]*$/.test(traffic.limit_key)) {
    throw new Error(`makeRpcRouter: route ${route.method} ${route.path} declares limit_key "${traffic.limit_key}" — must match [a-z0-9][a-z0-9_]*.`);
  }
  if (trafficClass === "auth-public" || trafficClass === "webhook") {
    const bodyCapable = route.method === "POST" || route.method === "PUT" || route.method === "PATCH" || route.method === "DELETE";
    if (!traffic?.user_key && traffic?.ip_only !== true && bodyCapable) {
      throw new Error(
        `makeRpcRouter: route ${route.method} ${route.path} is ${trafficClass} and body-capable; it must declare ` +
          `traffic.user_key for credential keying or traffic.ip_only explicitly.`,
      );
    }
    if (traffic?.user_key && traffic.ip_only) {
      throw new Error(`makeRpcRouter: route ${route.method} ${route.path} declares both traffic.user_key and traffic.ip_only — invalid combination.`);
    }
    return;
  }
  if (traffic?.user_key || traffic?.ip_only) {
    throw new Error(`makeRpcRouter: route ${route.method} ${route.path} declares user_key/ip_only outside pre-auth classes (auth-public, webhook) — invalid combination.`);
  }
}

async function readBodyAndRearm(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
  const bodyCopy = Buffer.concat(chunks);
  (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    if (bodyCopy.length > 0) yield Buffer.from(bodyCopy);
  };
  return bodyCopy.toString("utf-8");
}

const userKeyExtractorErrorsLogged = new Set<string>();
const trafficConsumeFailureLogged = new Set<string>();

function trafficFailureSecurityEvent(error: unknown): string {
  return error instanceof TrafficConfigError ? "rate_limit_config_unavailable" : "rate_limit_store_unavailable";
}

/** Fail-open degradation is visible but bounded: one log line per
 *  (class, event, route) per process — a missing row must never turn
 *  the traffic itself into a log flood. */
function logTrafficConsumeFailure(error: unknown, trafficClass: TrafficClass, routePattern: string): void {
  const securityEvent = trafficFailureSecurityEvent(error);
  const dedupeKey = `${trafficClass}:${securityEvent}:${routePattern}`;
  if (trafficConsumeFailureLogged.has(dedupeKey)) return;
  trafficConsumeFailureLogged.add(dedupeKey);
  logger.warn("traffic rate-limit check failed; request allowed fail-open", {
    security_event: securityEvent,
    traffic_class: trafficClass,
    route_pattern: routePattern,
  });
}

// ─── Factory ────────────────────────────────────────────────────────────────

/**
 * Build a routeHandler for `createHttpServer`/`createMicroservice` from a
 * list of governed route declarations. Returns `true` when a route handled
 * the request, `false` when no path matched (chaining, same contract as the
 * legacy composite handlers).
 *
 * Fails fast at construction time on invalid declarations — an endpoint
 * without permissions that isn't explicitly `auth: "public"` never exists.
 */
export function makeRpcRouter(routes: RpcRoute[], deps: RpcRouterDeps = {}): RouteHandler {
  const compiled: CompiledRoute[] = routes.map((route) => {
    const auth = route.auth ?? "user";
    if (auth !== "public" && (!route.permissions || route.permissions.length === 0)) {
      throw new Error(
        `makeRpcRouter: route ${route.method} ${route.path} has no permissions. ` +
          `Every non-public endpoint MUST declare RBAC permissions — ` +
          `use auth: "public" only for genuinely unauthenticated routes.`,
      );
    }
    if (route.mfa && auth !== "user") {
      throw new Error(
        `makeRpcRouter: route ${route.method} ${route.path} declares mfa ` +
          `but auth is "${auth}". MFA step-up is bound to an authenticated ` +
          `user and is only legal on auth: "user" routes.`,
      );
    }
    if (auth === "api_key" && !deps.apiKeyPort) {
      throw new Error(
        `makeRpcRouter: route ${route.method} ${route.path} uses auth "api_key" ` +
          `but no apiKeyPort was provided in router deps.`,
      );
    }
    validateTrafficDeclaration(route);
    return { route, ...compilePath(route.path) };
  });

  const resolveApiKeyPort = (): ApiKeyPort | null | undefined =>
    typeof deps.apiKeyPort === "function" ? deps.apiKeyPort() : deps.apiKeyPort;
  const resolveAuthPorts = (): AuthPorts | null | undefined =>
    typeof deps.authPorts === "function" ? deps.authPorts() : deps.authPorts;
  const defaultTrafficPort = makeRedisTrafficPort();
  const resolveTrafficPort = (): TrafficPort => {
    const injected = typeof deps.trafficPort === "function" ? deps.trafficPort() : deps.trafficPort;
    return injected ?? defaultTrafficPort;
  };

  return brandRouteHandler(async (req, res, url) => {
    const path = url.pathname;
    // Method is part of the match — a path shared by GET/PUT/DELETE must
    // resolve the route for THIS method. Only when no route matches
    // method+path but some route matches the path do we answer 405.
    const match = compiled.find((c) => c.regex.test(path) && c.route.method === req.method);
    if (!match) {
      if (!compiled.some((c) => c.regex.test(path))) return false;
      sendRfcError(res, 405, "Method Not Allowed", `${req.method} not allowed on ${path}`, {
        internal_code: "METHOD_NOT_ALLOWED",
        instance: path,
        severity: "LOW",
      });
      return true;
    }

    const { route, regex, paramNames } = match;
    const auth = route.auth ?? "user";
    const trafficClass = deriveTrafficClass(route);
    const routePattern = `${route.method} ${route.path}`;
    let trafficInput: TrafficConsumeInput | null = null;

    const sendRateLimited = (retryAfterSec: number): void => {
      res.setHeader("Retry-After", String(retryAfterSec));
      sendRfcError(res, 429, "Too Many Requests", "Rate limit exceeded", {
        internal_code: "rate_limited",
        instance: path,
        severity: "MEDIUM",
      });
    };

    const rewardTrafficOnSuccess = async (): Promise<void> => {
      // Reward is an auth-public-only mechanism: it forgives credential typos
      // before the final success. Post-auth classes never refund — every
      // legitimate request is a 2xx, a refund would erase the budget itself.
      if (trafficClass !== "auth-public") return;
      if (route.traffic?.success_reward === false) return;
      if (!trafficInput?.user_key || res.statusCode < 200 || res.statusCode >= 300 || !res.writableEnded) return;
      try {
        await resolveTrafficPort().reward(trafficInput);
      } catch (error) {
        logger.warn("traffic rate-limit reward failed; continuing fail-open", {
          security_event: trafficFailureSecurityEvent(error),
          traffic_class: trafficClass,
          route_pattern: routePattern,
        });
      }
    };

    try {

      if (trafficClass === "auth-public" || trafficClass === "webhook") {
        try {
          let user_key: string | null = null;
          if (route.traffic?.user_key) {
            const rawBody = await readBodyAndRearm(req);
            let parsedBody: unknown;
            if (rawBody) {
              try {
                parsedBody = extJsonParse(rawBody);
              } catch {
                parsedBody = undefined;
              }
              // body_format:"form" keying visibility — the canonical OAuth
              // shape is urlencoded, never JSON. Without this fallback the
              // extractor would see `undefined` for exactly the traffic RFC
              // 6749 mandates, silently degrading client_id keying to ip-only.
              // Mirrors the validation-stage condition byte-for-byte.
              if (
                parsedBody === undefined &&
                route.body_format === "form" &&
                !(req.headers["content-type"] ?? "").includes("json")
              ) {
                const params = new URLSearchParams(rawBody);
                const obj: Record<string, string> = {};
                for (const [k, v] of params) obj[k] = v;
                parsedBody = obj;
              }
            }
            try {
              const m = regex.exec(path);
              const extractorParams: Record<string, string> = m
                ? Object.fromEntries(paramNames.map((n, i) => [n, m[i + 1]!]))
                : {};
              user_key =
                route.traffic.user_key({
                  body: parsedBody,
                  headers: req.headers,
                  cookies: parseCookieHeader(req.headers.cookie),
                  query: url.searchParams,
                  params: extractorParams,
                }) ?? null;
            } catch (error) {
              const extractorKey = `${route.method} ${route.path}`;
              if (!userKeyExtractorErrorsLogged.has(extractorKey)) {
                userKeyExtractorErrorsLogged.add(extractorKey);
                logger.warn("traffic user_key extractor failed; falling back to IP-only counting", {
                  security_event: "rate_limit_user_key_extractor_error",
                  traffic_class: trafficClass,
                  route_pattern: extractorKey,
                  error_name: error instanceof Error ? error.name : "unknown",
                });
              }
            }
          }
          const proxyConfig = readTrafficProxyConfig();
          const ipKey = deriveTrafficIpKey(req, proxyConfig);
          trafficInput = {
            traffic_class: trafficClass,
            route_pattern: routePattern,
            ip_key: ipKey.ip_key,
            user_key,
            limit_key: route.traffic?.limit_key,
          };
          const verdict = await resolveTrafficPort().consume(trafficInput);
          if (!verdict.allowed) {
            sendRateLimited(verdict.retry_after_sec);
            return true;
          }
        } catch (error) {
          logTrafficConsumeFailure(error, trafficClass, routePattern);
        }
      }

      // ── Mandatory middleware chain ──
      let user: AuthUser | undefined;
      if (auth === "user") {
        // Edge-aware verification: when the deployment wired authPorts the
        // service IS the authenticating edge (BE, STANDALONE shape) and the
        // caller's own credential — bearer or access_token cookie — is
        // verified directly. Without ports the service is internal and the
        // gateway-resolved header deserialization applies unchanged.
        user = await verifyHttpRequest(req, getAuthConfig(), resolveAuthPorts() ?? undefined);
      } else if (auth === "public" && typeof req.headers["x-user-id"] === "string") {
        // Optional-auth on capability routes (bytepath tickets): anonymous is
        // legal, but when the edge DID authenticate a caller the signed,
        // edge-provenanced user is honest input — tenant recording (GAP-1)
        // must not depend on the capability being exercised anonymously.
        // Verification failure rejects exactly like auth: "user" — a caller
        // presenting forged edge headers is never silently downgraded.
        user = await verifyHttpRequest(req, getAuthConfig());
      } else if (auth === "api_key") {
        const port = resolveApiKeyPort();
        if (!port) {
          sendRfcError(res, 500, "Auth Not Initialized", "Auth dependencies not initialized", {
            internal_code: "AUTH_NOT_INITIALIZED",
            instance: path,
          });
          return true;
        }
        user = await verifyApiKey(new HttpHeaderProvider(req), port);
      }

      // ── Surface-2 post-auth traffic enforcement ──
      // Post-auth classes key on the PROVEN session identity — never on
      // extractor output — so consumption must happen after auth resolution.
      // It runs before RBAC on purpose: a compromised principal hammering
      // endpoints it cannot even read is exactly the volume this budget
      // exists to cap. System keys never consume: they ARE the platform.
      if ((trafficClass === "authed" || trafficClass === "internal") && user && !(trafficClass === "internal" && user.isSystem)) {
        try {
          trafficInput = {
            traffic_class: trafficClass,
            route_pattern: routePattern,
            ip_key: req.socket.remoteAddress ?? "unknown",
            user_key: user.id,
            limit_key: route.traffic?.limit_key,
          };
          const verdict = await resolveTrafficPort().consume(trafficInput);
          if (!verdict.allowed) {
            sendRateLimited(verdict.retry_after_sec);
            return true;
          }
        } catch (error) {
          logTrafficConsumeFailure(error, trafficClass, routePattern);
        }
      }

      // Mirror the authenticated user into AsyncLocalStorage so services /
      // DAL writes can call `requireActor()` for audit stamping — the same
      // contract the BE's auth.middleware establishes. `public` routes run
      // without a session by design: requireActor() correctly throws there.
      // Pin-chain capture (S7, D7.4): the gateway routes pins exact-match,
      // so a pin that reaches this brick IS this brick's identity — the
      // value carries no information, the PRESENCE is the whole signal:
      // every outbound publish inside this request continues the affinity.
      const pinned = typeof req.headers[INSTANCE_PIN_HEADER] === "string";
      const run = async () => (pinned ? runWithPinChain(dispatch) : dispatch());
      if (user) {
        const session: Session = {
          actor: user.id,
          roles: user.roles,
          idpCode: user.idp_code,
          idpOrg: user.idp_org,
          idpUsername: user.idp_username,
          permissions: user.permissions,
          clientSessionId:
            typeof req.headers["x-client-session"] === "string"
              ? (req.headers["x-client-session"] as string)
              : undefined,
        };
        return await runWithSession(session, run);
      }
      return await run();

      async function dispatch(): Promise<boolean> {
      if (route.permissions?.length) {
        enforceHttpRbac(user!, route.permissions, route.rbacMode);
      }

      if (route.streaming === "sse") {
        // Accept guard (ai-module-vertical-stream D2): a streaming route is
        // streaming BY CONSTRUCTION — a client whose Accept carries no
        // explicit `text/event-stream` token cannot consume the answer
        // honestly, so the request is refused before any work starts. `*/*`
        // does NOT qualify: honesty means knowing what you are asking for.
        const accept = String(req.headers["accept"] ?? "");
        const acceptsSse = accept.split(",").map((t) => t.trim().split(";")[0]).includes("text/event-stream");
        if (!acceptsSse) {
          sendRfcError(res, 406, "Not Acceptable", "This route streams Server-Sent Events — send 'Accept: text/event-stream'.", {
            internal_code: "SSE_ACCEPT_REQUIRED",
            instance: path,
          });
          return true;
        }
      }

      if (route.mfa) {
        const consume = deps.mfaConsume ?? consumeMfaActionAuthorization;
        try {
          await assertMfaStepUp(req, route.mfa, user, consume);
        } catch (e) {
          if (e instanceof MfaStepUpRequiredError) {
            sendRfcError(res, 403, "Forbidden", "MFA step-up verification required", {
              internal_code: e.internal_code,
              instance: path,
              extra: {
                mfa_step_up_required: true,
                action: e.action,
                target_resource: e.target_resource,
              },
            });
            return true;
          }
          if (e instanceof MfaConsumeUnavailableError) {
            sendRfcError(res, 503, "Service Unavailable", e.message, {
              internal_code: "MFA_CONSUME_UNAVAILABLE",
              instance: path,
            });
            return true;
          }
          throw e;
        }
      }

      let body: unknown;
      if (route.body || route.rawBody) {
        try {
          let raw: unknown;
        if (route.body_format === "binary") {
          raw = await readBinaryBody(req);
        } else if (route.rawBody) {
          raw = await readTextBody(req);
        } else if (route.body_format === "form" && !(req.headers["content-type"] ?? "").includes("json")) {
          const text = await readTextBody(req);
          const params = new URLSearchParams(text);
          const obj: Record<string, string> = {};
          for (const [k, v] of params) obj[k] = v;
          raw = obj;
        } else {
          raw = await readJsonBody(req);
        }
          body = route.body ? route.body(raw) : raw;
        } catch (e) {
          throw toValidationError(e);
        }
      }

      const m = path.match(regex)!;
      const params = Object.fromEntries(paramNames.map((n, i) => [n, m[i + 1]!]));

      const ctx: RpcRouteContext = {
        user,
        params,
        query: url.searchParams,
        body,
        req,
        res,
      };
      if (route.streaming === "sse") {
        // Lazy writer: writeHead(200, SSE_HEADERS) fires on the FIRST send/
        // close, not at construction — so the handler can still setHeader
        // (e.g. X-Conversation-UUID) after middleware ran but before the
        // first event goes out.
        let inner: SseWriter | null = null;
        const writer = () => (inner ??= createSseWriter(res));
        ctx.sse = {
          send: (event) => writer().send(event),
          comment: (text) => writer().comment(text),
          close: () => writer().close(),
          get closed() {
            return inner?.closed ?? false;
          },
        };
      }

      const result = await route.handler(ctx as never);

      const control = result as { _control?: string; url?: string; status?: number; body?: unknown } | null;
      if (!res.writableEnded && control && control._control === "redirect" && typeof control.url === "string") {
        res.writeHead(control.status ?? 302, { Location: control.url });
        res.end();
      } else if (!res.writableEnded && control && control._control === "response") {
        res.writeHead(control.status ?? 200, { "Content-Type": "application/json" });
        res.end(extJsonStringify(control.body ?? null));
      } else if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(extJsonStringify(result ?? null));
      }
      await rewardTrafficOnSuccess();
      return true;
      }
    } catch (err) {
      if (res.headersSent) throw err; // let the server destroy the socket

      if (err instanceof OAuthError) {
        res.writeHead(err.status, { "Content-Type": "application/json" });
        res.end(extJsonStringify({ error: err.oauth_error, error_description: err.message }));
      } else if (err instanceof ValidationError && route.error_format === "oauth") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(extJsonStringify({ error: "invalid_request", error_description: err.message }));
      } else if (err instanceof AuthError) {
        sendRfcError(res, 401, "Unauthorized", err.message, {
          internal_code: err.internal_code,
          instance: path,
        });
      } else if (err instanceof RbacDeniedError) {
        sendRfcError(res, 403, "Forbidden", "Insufficient permissions", {
          internal_code: "RBAC_PERMISSION_DENIED",
          instance: path,
        });
      } else if (err instanceof ValidationError) {
        sendRfcError(res, 400, "Validation Error", err.message, {
          internal_code: err.internal_code,
          instance: path,
          severity: "HIGH",
          extra: err.extra,
        });
      } else {
        throw err; // DAL errors etc. → http-server's mapDalError/RFC7807
      }
      return true;
    }
  });
}

/**
 * Compose multiple factory-produced routers — same chaining contract.
 * Throws at construction time if any handler is not factory-produced:
 * composition is an extension of the closed set, not a smuggling hatch.
 */
export function composeRouteHandlers(...handlers: RouteHandler[]): RouteHandler {
  for (const h of handlers) {
    if (!isFactoryRouteHandler(h)) {
      throw new Error(
        "composeRouteHandlers: every handler must be produced by an approved " +
          "factory (makeRpcRouter / makeOpenApiHandler / composeRouteHandlers). " +
          "Arbitrary route functions are rejected — migrate the route to an " +
          "RpcRoute declaration.",
      );
    }
  }
  return brandRouteHandler(async (req, res, url) => {
    for (const h of handlers) {
      if (await h(req, res, url)) return true;
    }
    return false;
  });
}
