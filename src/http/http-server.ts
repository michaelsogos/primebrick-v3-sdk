import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { logger } from "../lifecycle/logger.js";
import { logServiceStartup } from "../lifecycle/startup-logger.js";
import { verifyEdgeRequest } from "../auth/edge-verification.js";
import { SIGNING_HEADERS } from "../auth/http-signing.js";
import { AuthError } from "../auth/verify.js";
import { context, trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { HealthCheck } from "./health-check.js";
import { getInstanceId } from "../service/instance-identity.js";
import { extJsonStringify } from "../json/ext-json.js";
import { extractTraceContext } from "../telemetry/otel.js";
import { preparePayloadForCapture, makeBoundedCollector, payloadCaptureEnabled, readRequestBodyCapture } from "../telemetry/payload-capture.js";
import { mapDalError } from "../errors/dal-error-mapper.js";

export interface HttpServerOptions {
  port: number;
  healthCheck?: HealthCheck;
  serviceName?: string;
  /** Service version (from package.json) — included in /health response. */
  serviceVersion?: string;
  /** Base URL the service is listening on — included in /health response. */
  serviceUrl?: string;
  /** Custom route handler — receives req/res, returns true if handled. */
  routeHandler?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
  /**
   * URL paths exempt from the internal provenance gate — for services that
   * expose a genuinely public surface (e.g. the webhook ingress, whose
   * callers are external providers that cannot carry our identity headers).
   * `/health` is always public and does not need listing.
   */
  identityExemptPaths?: RegExp[];
  /**
   * Internal provenance enforcement (arch-internal-trust-and-transports):
   *   "enforce"           — every non-exempt request MUST carry a valid
   *                         proof-of-possession signature (US servers: internal-only);
   *   "verify-if-present" — signed/identity-claiming traffic must verify, cleartext
   *                         x-user-* is rejected as an injection attempt, plain
   *                         public traffic passes to its own auth chain (BE edge);
   *   "off"               — no verification (library default; tests).
   */
  internalProvenance?: "enforce" | "verify-if-present" | "off";
}

/**
 * RFC 7807 Problem Details response for microservice errors.
 * Every US HTTP response uses this format — same structure as the BE error handler.
 */
function sendRfcError(
  res: ServerResponse,
  status: number,
  title: string,
  detail: string,
  options?: { type?: string; internal_code?: string; instance?: string; severity?: string; extra?: Record<string, unknown> },
): void {
  const body = {
    type: options?.type ?? `https://primebrick.io/errors/${options?.internal_code ?? "error"}`,
    title,
    status,
    detail,
    instance: options?.instance,
    internal_code: options?.internal_code,
    severity: options?.severity,
    extra: options?.extra,
  };
  const json = extJsonStringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(json);
}

/**
 * Minimal HTTP server with health endpoint. Uses native http module (no Express).
 * All errors (unhandled routes, route handler crashes, auth errors) are returned
 * as RFC 7807 Problem Details JSON — same format as the BE error handler.
 */
/**
 * One bind-host policy for the whole stack. `server.listen(port)` with no
 * host binds the `::` wildcard on Windows/Bun — an IPv6 socket that also
 * accepts IPv4-mapped traffic, shows up as `[::]` in netstat, and exposes
 * the port on every interface. Explicit host keeps the bind honest:
 *
 * - `0.0.0.0` under `NODE_ENV=production` (containers/LB need a reachable
 *   socket — IPv4 wildcard, never an implicit IPv6 one);
 * - `127.0.0.1` otherwise (dev services never leave the loopback).
 *
 * There is no opt-in beyond the deployment-shape env: no config row, no
 * option field — an IPv6 or interface-specific bind is simply not a
 * supported deployment shape. The single override is `BIND_HOST` — the
 * polyglot-platform deployment-shape variable (python dev containers carry
 * it by doctrine): a dev container needs the production socket shape
 * (wildcard, or the published port is unreachable-by-construction) WITHOUT
 * the production trust/cookie posture that NODE_ENV couples in. Host dev
 * never sets it and keeps the loopback bind.
 */
export function resolveHttpBindHost(): string {
  if (process.env.BIND_HOST) return process.env.BIND_HOST;
  return process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";
}

export async function createHttpServer(options: HttpServerOptions): Promise<Server> {
  const tracer = trace.getTracer("@primebrick/sdk", options.serviceVersion ?? "unknown");
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || "", `http://${req.headers.host}`);

    // OpenTelemetry server span — uniform across Node and Bun (auto-
    // instrumentation of node:http is unreliable on Bun, so we do it
    // manually here; instrumentation-http is disabled on Node to avoid
    // double spans). Noop when telemetry is disabled.
    const parentCtx = extractTraceContext(req.headers);
    const span = tracer.startSpan(
      `${req.method} ${url.pathname}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          "http.request.method": req.method ?? "UNKNOWN",
          "url.path": url.pathname,
          "url.query": url.search || undefined,
          "service.name": options.serviceName ?? "microservice",
        },
      },
      parentCtx,
    );
    // Journal payload capture — the user requirement is the full chain
    // readable as a journal: what went in, what came out. Both directions
    // are collected through bounded collectors (memory capped structurally)
    // and redacted+capped again at capture time inside the process — secret
    // values never reach the exporter wire. Non-JSON bodies are not the
    // platform wire shape (ext-json everywhere) and pass through capped only.
    // Request capture is NOT a stream tap — a `data` listener here switches
    // the stream to flowing mode and chunks emitted before the route reader
    // attaches are lost forever (measured 2026-12-31: MCP register 500s).
    // The body is captured inside the reading funnels instead (see
    // payload-capture.ts) and read back here from the capture slot.
    const resBodyCollector = makeBoundedCollector();
    if (payloadCaptureEnabled()) {
      const originalWrite = res.write.bind(res) as (chunk: unknown, ...args: never[]) => boolean;
      const originalEnd = res.end.bind(res) as (chunk: unknown, ...args: never[]) => ServerResponse;
      res.write = ((chunk: unknown, ...rest: never[]) => {
        resBodyCollector.push(chunk);
        return originalWrite(chunk, ...rest);
      }) as typeof res.write;
      res.end = ((chunk: unknown, ...rest: never[]) => {
        if (chunk) resBodyCollector.push(chunk);
        return originalEnd(chunk, ...rest);
      }) as typeof res.end;
    }
    res.on("finish", () => {
      span.setAttribute("http.response.status_code", res.statusCode);
      if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      const stashedReq = readRequestBodyCapture(req);
      const capturedReq = stashedReq !== undefined ? preparePayloadForCapture(stashedReq, false) : undefined;
      if (capturedReq !== undefined) span.setAttribute("http.request.body", capturedReq);
      const capturedRes = preparePayloadForCapture(resBodyCollector.text(), resBodyCollector.overflowed());
      if (capturedRes !== undefined) span.setAttribute("http.response.body", capturedRes);
      span.end();
    });

    await context.with(trace.setSpan(parentCtx, span), async () => {
      try {
      // Health check endpoint (public, no auth)
      if (url.pathname === "/health" && req.method === "GET") {
        if (options.healthCheck) {
          const payload = await options.healthCheck.toResponse(
            options.serviceName ?? "microservice",
            options.serviceVersion ?? "unknown",
            options.serviceUrl,
          );
          res.writeHead(payload.ok ? 200 : 503, { "Content-Type": "application/json" });
          res.end(extJsonStringify({ ...payload, instance_id: getInstanceId() }));
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(extJsonStringify({
            ok: true,
            service: options.serviceName ?? "microservice",
            version: options.serviceVersion ?? "unknown",
            url: options.serviceUrl,
            instance_id: getInstanceId(),
            checks: {},
          }));
        }
        return;
      }

      // Internal provenance verification (arch-internal-trust-and-transports):
      // proof-of-possession signature on internal hops. The verified body is
      // buffered once and re-armed for downstream routers; unsealed identity
      // headers are merged back into req.headers by verifyEdgeRequest after
      // stripping any cleartext injection attempt.
      const provenanceMode = options.internalProvenance ?? "off";
      if (
        provenanceMode !== "off" &&
        !options.identityExemptPaths?.some((re) => re.test(url.pathname))
      ) {
        const hasSignature = typeof req.headers[SIGNING_HEADERS.service] === "string";
        const hasCleartextIdentity = Object.keys(req.headers).some((h) => h.startsWith("x-user-"));
        if (!hasSignature) {
          // unsigned traffic: enforce mode rejects everything; either mode
          // rejects cleartext identity — it is an injection attempt by
          // construction (legitimate internal callers always seal).
          if (provenanceMode === "enforce" || hasCleartextIdentity) {
            sendRfcError(res, 401, "Unauthorized", "Internal request missing proof-of-possession signature", {
              internal_code: "AUTH_SIGNATURE_MISSING",
              instance: url.pathname,
              severity: "HIGH",
            });
            return;
          }
        } else {
          try {
            const verified = await verifyEdgeRequest(req, url);
            // re-arm body iteration — downstream routers consume
            // `for await (const chunk of req)`; the original stream is drained.
            const bodyCopy = Buffer.from(verified.body);
            (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
              if (bodyCopy.length > 0) yield bodyCopy;
            };
          } catch (err) {
            const code = err instanceof AuthError ? err.internal_code : "AUTH_SIGNATURE_INVALID";
            sendRfcError(res, 401, "Unauthorized", "Internal request signature verification failed", {
              internal_code: code,
              instance: url.pathname,
              severity: "HIGH",
            });
            return;
          }
        }
      }

      // The client-identity gate (shield registry) is gone — internal
      // provenance verification above is strictly stronger: proof-of-possession
      // of vault-derived keys, never a transmitted secret. The shield registry
      // is gone entirely — publisher attribution on NATS is the sealed envelope.

      // Custom routes
      if (options.routeHandler) {
        const handled = await options.routeHandler(req, res, url);
        if (handled) return;
      }

      // No route matched — RFC 7807 404
      sendRfcError(res, 404, "Not Found", `No route matched ${req.method} ${url.pathname}`, {
        internal_code: "ROUTE_NOT_FOUND",
        instance: url.pathname,
        severity: "LOW",
      });
    } catch (err) {
      // If headers already sent (route handler started writing then threw),
      // we can't send a proper RFC response — just destroy the socket.
      if (res.headersSent) {
        logger.error(`Error after headers sent`, { tags: ["core"], error: err });
        res.destroy();
        return;
      }

      // DAL errors (ERR01–ERR07, 57014, NOT_FOUND…) → typed RFC 7807 via the
      // shared mapper — same mapping as the BE errorHandler.
      const mapped = mapDalError(err, url.pathname);
      if (mapped) {
        res.writeHead(mapped.status, { "Content-Type": "application/json" });
        res.end(extJsonStringify(mapped.body));
        return;
      }

      // Auth errors and RBAC errors carry internal_code — extract it
      const isAuthError = err instanceof Error && "internal_code" in err;
      const internalCode = isAuthError
        ? (err as { internal_code: string }).internal_code
        : "INTERNAL_ERROR";
      const status = isAuthError
        ? (err as { status?: number }).status ?? 401
        : 500;

      // OTel semconv exception capture — the exception becomes a span event
      // with exception.type/message/stacktrace attributes, so the failure is
      // visible inside the trace itself (OpenObserve renders span events) and
      // downstream OTLP consumers can lift it without any vendor coupling.
      const activeSpan = trace.getSpan(context.active());
      if (activeSpan) {
        if (err instanceof Error) activeSpan.recordException(err);
        else activeSpan.recordException(new Error(String(err)));
        activeSpan.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      logger.error("Unhandled error", {
        tags: ["core"],
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        name: err instanceof Error ? err.name : undefined,
        internal_code: internalCode,
        path: url.pathname,
        method: req.method,
        error: err,
      });

      // RFC 7807-shaped errors (the ApiError contract — duck-typed because
      // the class lives in consumer services, never importable here): the
      // error IS the problem document. Its authored title/detail/severity/
      // extra are the user-facing contract — the catch-all maps them through
      // instead of degrading the title to the technical class name. The type
      // stays canonically regenerated from internal_code: one uniform
      // identity rule, zero wire drift from the shape clients already see.
      const rfc = err as { title?: unknown; detail?: unknown; severity?: unknown; extra?: unknown };
      sendRfcError(
        res,
        status,
        typeof rfc.title === "string" && rfc.title.length > 0
          ? rfc.title
          : err instanceof Error
            ? err.name
            : "Internal Server Error",
        typeof rfc.detail === "string" && rfc.detail.length > 0
          ? rfc.detail
          : err instanceof Error
            ? err.message
            : "An unexpected error occurred",
        {
          internal_code: internalCode,
          instance: url.pathname,
          severity: typeof rfc.severity === "string" ? rfc.severity : status >= 500 ? "HIGH" : "MEDIUM",
          extra: rfc.extra && typeof rfc.extra === "object" ? (rfc.extra as Record<string, unknown>) : undefined,
        },
      );
      }
    });
  });

  const hostname = resolveHttpBindHost();
  // Resolve only once the socket is actually bound — callers (and tests)
  // legitimately read server.address()/hit /health right after await.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, hostname, () => {
      logServiceStartup(options.serviceUrl ?? `http://${hostname}:${options.port}`);
      resolve();
    });
  });

  return server;
}
