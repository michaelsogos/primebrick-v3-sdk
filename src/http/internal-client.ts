/**
 * Internal HTTP client — the ONLY legal way to call another Primebrick
 * service over HTTP (BE→US, US→US).
 *
 * `internalFetch` is a thin wrapper over `fetch` that force-injects the
 * caller's service-identity header (the User-Agent stamp — observability identity; trust itself is proof-of-possession, applied below)
 * provided by `configureInternalClient`. Identity headers are applied AFTER
 * the caller's own headers so they can never be overridden or spoofed.
 *
 * Fail-closed: if no provider was configured at boot, every call throws —
 * a raw `fetch()` to a microservice would be rejected by the identity gate
 * anyway, so bypassing this client is pointless. This is what makes the
 * "forgot the identity headers" class of bug impossible.
 *
 * External calls (Casdoor, Brevo, LLM providers, …) MUST keep using plain
 * `fetch` — they are not governed by the client registry.
 */

import { context, propagation, trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { signInternalRequest, isSensitiveInternalHeader } from "../auth/http-signing.js";
import { currentServiceCode } from "../service/service-identity.js";
import { getLoadedAuthConfig } from "../auth/auth-config-cache.js";
import { preparePayloadForCapture, captureFetchRequestBody, captureFetchResponseBody, payloadCaptureEnabled } from "../telemetry/payload-capture.js";

const internalHttpTracer = trace.getTracer("@primebrick/sdk");

export type InternalIdentityProvider = () => Record<string, string>;

let provider: InternalIdentityProvider | null = null;

/**
 * Register the identity provider once at boot:
 * - microservices: wired automatically by `createMicroservice`
 * - the BE: `configureInternalClient(backendIdentityHeaders)` after
 *   `initBackendIdentity()`.
 */
export function configureInternalClient(p: InternalIdentityProvider): void {
  provider = p;
}

/** Test hook — clears the configured provider. */
export function resetInternalClient(): void {
  provider = null;
}

/**
 * The configured identity headers, or null when unconfigured. Used by the
 * NATS layer to stamp the same identity onto published messages — one
 * provider feeds both transports.
 */
export function internalIdentityHeaders(): Record<string, string> | null {
  return provider ? provider() : null;
}

/** `fetch` with the caller's service-identity headers force-injected. */
export async function internalFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  if (!provider) {
    throw new Error(
      "internalFetch: internal HTTP client not configured — " +
        "createMicroservice()/BE boot must call configureInternalClient() first",
    );
  }
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(provider())) {
    headers.set(name, value); // identity always wins over caller-supplied headers
  }

  // Internal provenance (arch-internal-trust-and-transports §12): sensitive
  // headers travel ONLY inside the sealed blob; the request carries a
  // proof-of-possession signature, never a secret. Fail-closed by construction:
  // no key material → throw BEFORE anything reaches the wire.
  const sensitive: Record<string, string> = {};
  for (const [name, value] of [...headers.entries()]) {
    if (isSensitiveInternalHeader(name)) {
      sensitive[name] = value;
      headers.delete(name);
    }
  }

  const u = new URL(url.toString(), "http://internal");
  const path = u.pathname + u.search;
  const method = (init.method ?? "GET").toUpperCase();
  let bodyBytes: string | Buffer | undefined;
  if (typeof init.body === "string") bodyBytes = init.body;
  else if (Buffer.isBuffer(init.body)) bodyBytes = init.body;
  else if (init.body instanceof Uint8Array) bodyBytes = Buffer.from(init.body);
  else if (init.body != null) {
    throw new Error(
      "internalFetch: unsupported body type for signing — internal calls must pass string/Buffer bodies (streams cannot be hashed without consuming them)",
    );
  }

  const signed = await signInternalRequest({
    service: currentServiceCode(),
    method,
    path,
    body: bodyBytes,
    sensitiveHeaders: sensitive,
  });
  for (const [name, value] of Object.entries(signed)) {
    headers.set(name, value);
  }

  // HTTP CLIENT span + W3C injection — the distributed-tracing seam of
  // every internal hop. The CLIENT span is the semconv-correct edge between
  // caller and callee: the injected context is THE CLIENT SPAN's own, so the
  // downstream SERVER span (createHttpServer extraction) parents underneath
  // it and the gateway → brick cascade renders as one trace with proper
  // client/server pairing (measured break 2026-12-31: no injection existed
  // at all — brick spans were orphan roots). Injected AFTER signing on
  // purpose: trace context is transport metadata, never signed payload.
  // Noop cost when telemetry is off — the propagator writes nothing.
  const target = new URL(url.toString(), "http://internal");
  const span = internalHttpTracer.startSpan(`${method} ${target.pathname}`, {
    kind: SpanKind.CLIENT,
    attributes: {
      "http.request.method": method,
      "url.full": url.toString(),
      "server.address": target.hostname,
      "url.path": target.pathname,
    },
  });
  try {
    return await context.with(trace.setSpan(context.active(), span), async () => {
      const traceCarrier: Record<string, string> = {};
      propagation.inject(context.active(), traceCarrier);
      for (const [name, value] of Object.entries(traceCarrier)) {
        headers.set(name, value);
      }
      if (payloadCaptureEnabled()) {
        const reqCaptured = preparePayloadForCapture(captureFetchRequestBody(init?.body));
        if (reqCaptured !== undefined) span.setAttribute("http.request.body", reqCaptured);
      }
      const response = await fetch(url, { ...init, headers });
      span.setAttribute("http.response.status_code", response.status);
      if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      if (payloadCaptureEnabled()) {
        // the body read is part of the operation — awaiting it inside the
        // span is honest TTF measurement, never an artificial delay: the
        // capture reads the tee-branch with a hard byte budget, so the cost
        // is the cap, never the real payload size.
        const resRaw = await captureFetchResponseBody(response);
        const resCaptured = resRaw ? preparePayloadForCapture(resRaw.text, resRaw.overflowed) : undefined;
        if (resCaptured !== undefined) span.setAttribute("http.response.body", resCaptured);
      }
      return response;
    });
  } catch (error) {
    span.recordException(error as Error);
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
