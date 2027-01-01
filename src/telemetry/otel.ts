/**
 * OpenTelemetry init/restart with hot-swap support.
 *
 * Key constraint: `@opentelemetry/api` globals (tracer provider, context
 * manager, propagator) can be registered ONLY ONCE. Hot-swap is implemented
 * with an SDK-owned facade (`HotSwapTracerProvider`): consumers capture
 * facade tracers once, the facade re-resolves the CURRENT pipeline on every
 * startSpan — so pipeline rebuilds apply fleet-wide without process restarts
 * and without orphaned tracers. (The otel-api ProxyTracerProvider pattern
 * provably cannot do this — see the facade comment below for the measured
 * anatomy.)
 *
 * - Context manager (AsyncLocalStorage) + W3C propagator are ALWAYS
 *   registered, even when telemetry is disabled: log correlation and
 *   `traceparent` propagation on NATS/HTTP must keep working.
 * - `telemetry_enabled=false` → no pipeline; facade resolves to noop tracers,
 *   zero exporter overhead.
 * - Auto-instrumentations are registered once, Node only (Bun's module
 *   system doesn't reliably support require-patching; Bun.serve/node:http
 *   are covered by our manual server span in `createHttpServer`).
 *
 * Config comes from `SharedConfig.telemetry` (BE-owned `config_entries`
 * rows, distributed via NATS `config.get` + `config.changed` broadcast).
 */

import {
  context,
  propagation,
  trace,
  ProxyTracerProvider,
  type Context,
  type Span,
  type SpanOptions,
  type Tracer,
  type TracerOptions,
  type TracerProvider,
  type SpanKind,
  type SpanAttributes,
  type Link,
  SamplingDecision,
} from "@opentelemetry/api";
import { configurePayloadCapture } from "./payload-capture.js";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator, CompositePropagator, W3CBaggagePropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION, ATTR_SERVICE_INSTANCE_ID } from "@opentelemetry/semantic-conventions";
import { BasicTracerProvider, BatchSpanProcessor, type Sampler, type SamplingResult } from "@opentelemetry/sdk-trace-base";
import {
  AlwaysOnSampler,
  AlwaysOffSampler,
  TraceIdRatioBasedSampler,
  ParentBasedSampler,
} from "@opentelemetry/sdk-trace-base";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { LoggerProvider, BatchLogRecordProcessor, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import type { MsgHdrs } from "@nats-io/transport-node";
import { logger, setOtelLogSink, type LogLevel } from "../lifecycle/logger.js";
import { getInstanceId } from "../service/instance-identity.js";

// ─── Config shape (stored in BE config_entries, shared via SharedConfig) ────

export interface TelemetryConfig {
  /** Master switch. false → no exporters, zero span overhead. */
  enabled: boolean;
  /** OTLP collector base URL, e.g. "http://collector:4318". */
  otlp_endpoint?: string;
  /** Extra headers for the collector (API keys etc.). */
  otlp_headers?: Record<string, string>;
  /** Sampler: always_on | always_off | traceidratio (default always_on). */
  sampler?: "always_on" | "always_off" | "traceidratio";
  /** Ratio for traceidratio sampler (0..1). */
  sampler_arg?: number;
  /** Journal payload capture on spans — default ON. */
  capture_payloads?: boolean;
  /** Capture byte cap per payload — default 4096. */
  capture_payload_cap_bytes?: number;
}

// ─── One-time global registration ───────────────────────────────────────────
//
// Hot-swap tracer facade — the correct primitive that otel-api 1.9.1's
// ProxyTracerProvider can never be (measured 2026-12-31, bytes verified in
// the running containers): ProxyTracer caches its delegate FOREVER at first
// resolution, ProxyTracerProvider.getTracer returns concrete delegate
// tracers whenever a delegate is set, and setDelegate never propagates to
// already-resolved tracers. Long-lived consumers (module-level natsTracer,
// createHttpServer's captured tracer) therefore stay bound to the boot-time
// pipeline — and restartTelemetry's shutdown of the retired provider orphans
// them within minutes. Measured fleet-wide effect: bricks emitted spans only
// in the boot→first-restart window; zero brick spans in 2h of steady state.
//
// The facade implements the standard Tracer interface and re-resolves the
// CURRENT pipeline on every startSpan — consumers cache the facade forever,
// the pipeline behind it can be rebuilt and shut down at any cadence.
// In-flight spans still end on the provider that created them (correct OTel
// semantics); only spans created in the sub-second window of a provider swap
// can retire with the old pipeline — by design.

let currentTracerProvider: BasicTracerProvider | null = null;
let currentLoggerProvider: LoggerProvider | null = null;
let currentFindingLoggerProvider: LoggerProvider | null = null;
let restartChain: Promise<void> = Promise.resolve();
let currentConfig: TelemetryConfig = { enabled: false };

// A ProxyTracerProvider whose delegate is NEVER set: its tracers permanently
// resolve to the api's internal noop — the correct disabled fallback without
// recursion into the facade (which IS the global provider).
const fallbackNoopTracer = new ProxyTracerProvider().getTracer("primebrick-sdk");

class HotSwapTracer {
  constructor(
    private readonly tracerName: string,
    private readonly tracerVersion?: string,
    private readonly tracerOptions?: TracerOptions,
  ) {}

  private resolve(): Tracer {
    // Fallback when no pipeline exists: a genuine NoopTracer — NEVER the
    // global provider, which IS this facade (resolution would recurse).
    const provider = currentTracerProvider;
    if (provider) return provider.getTracer(this.tracerName, this.tracerVersion, this.tracerOptions);
    return fallbackNoopTracer;
  }

  startSpan(name: string, options?: SpanOptions, ctx?: Context): Span {
    return this.resolve().startSpan(name, options, ctx);
  }

  startActiveSpan(...args: unknown[]): unknown {
    const tracer = this.resolve();
    return Reflect.apply(tracer.startActiveSpan, tracer, args as never);
  }
}

class HotSwapTracerProvider implements TracerProvider {
  private readonly cache = new Map<string, Tracer>();

  getTracer(name: string, version?: string, options?: TracerOptions): Tracer {
    const key = `${name}\x00${version ?? ""}`;
    let tracer = this.cache.get(key);
    if (!tracer) {
      tracer = new HotSwapTracer(name, version, options) as unknown as Tracer;
      this.cache.set(key, tracer);
    }
    return tracer;
  }
}

let globalsRegistered = false;
let instrumentationsRegistered = false;

function registerGlobalsOnce(): void {
  if (globalsRegistered) return;
  globalsRegistered = true;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  );
  trace.setGlobalTracerProvider(new HotSwapTracerProvider());
}

/**
 * Machinery-noise suppression — heartbeat traces are the loudest measured
 * noise in the journal (one 12-span trace per service per beat, drowning
 * real traffic in any quiet window: the user's own words, "la piu' inutile
 * di tutti"). Liveness already lives in the service registry rows — the
 * traces carry zero information. The sampler drops the heartbeat span
 * family by name; because the sampling decision propagates through the
 * traceparent sampled-flag (W3C), every downstream consumer/publisher in
 * the cascade inherits non-recording and the whole heartbeat chain dies at
 * zero export cost — no orphan fragments, no collector filtering needed.
 */
const NOISE_SPAN_PREFIXES = ["nats.publish service.heartbeat", "nats.consume service.heartbeat"];
class NoiseSuppressingSampler implements Sampler {
  constructor(private readonly inner: Sampler) {}
  shouldSample(context: Context, traceId: string, spanName: string, spanKind: SpanKind, attributes: SpanAttributes, links: Link[]): SamplingResult {
    if (NOISE_SPAN_PREFIXES.some((prefix) => spanName.startsWith(prefix))) {
      return { decision: SamplingDecision.NOT_RECORD };
    }
    return this.inner.shouldSample(context, traceId, spanName, spanKind, attributes, links);
  }
  toString(): string {
    return `NoiseSuppressing(${this.inner.toString()})`;
  }
}
function buildSampler(cfg: TelemetryConfig): Sampler {
  const ratio = cfg.sampler_arg ?? 1;
  const inner = ((): Sampler => {
    switch (cfg.sampler) {
      case "always_off":
        return new ParentBasedSampler({ root: new AlwaysOffSampler() });
      case "traceidratio":
        return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
      default:
        return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    }
  })();
  return new NoiseSuppressingSampler(inner);
}

function buildPipeline(cfg: TelemetryConfig, serviceName: string, serviceVersion: string): {
  tracer: BasicTracerProvider;
  logs: LoggerProvider;
  findingLogs: LoggerProvider;
} {
  // service.instance.id + host.name — the OTel semconv identity pair that
  // makes replicas distinguishable downstream (traces/logs/metrics alike).
  // getInstanceId() is the platform instance identity (instance-identity.ts):
  // env-derived, synchronous, cached — available from the first instant of
  // the process, identical to the identity the instance-pin architecture
  // routes on. In containers HOSTNAME is the container identity by docker
  // construction; bare hosts get a random-suffixed stable token.
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: serviceName,
    [ATTR_SERVICE_VERSION]: serviceVersion,
    [ATTR_SERVICE_INSTANCE_ID]: getInstanceId(),
    "host.name": process.env.HOSTNAME ?? process.env.COMPUTERNAME ?? "",
  });

  const base = cfg.otlp_endpoint?.replace(/\/+$/, "");
  const headers = cfg.otlp_headers;

  const tracer = new BasicTracerProvider({
    resource,
    sampler: buildSampler(cfg),
    spanProcessors: base
      ? [
          new BatchSpanProcessor(
            new OTLPTraceExporter({ url: `${base}/v1/traces`, headers }),
          ),
        ]
      : [],
  });

  const logs = new LoggerProvider({
    resource,
    processors: base
      ? [
          new BatchLogRecordProcessor({
            exporter: new OTLPLogExporter({ url: `${base}/v1/logs`, headers }),
          }),
        ]
      : [],
  });

  // Security findings travel on a DEDICATED non-batched pipeline: every
  // finding is one OTLP export request of exactly one record. Downstream the
  // collector relay file is line-based — one line per export request — and
  // the SIEM decodes one event per line, so a finding must never share its
  // line with operational records (multi-record lines decode ambiguously).
  const findingLogs = new LoggerProvider({
    resource,
    processors: base
      ? [
          new SimpleLogRecordProcessor({
            exporter: new OTLPLogExporter({ url: `${base}/v1/logs`, headers }),
          }),
        ]
      : [],
  });

  return { tracer, logs, findingLogs };
}

async function registerInstrumentationsOnce(): Promise<void> {
  if (instrumentationsRegistered) return;
  instrumentationsRegistered = true;
  // Auto-instrumentations are Node-only — Bun's module patching is unreliable.
  if (typeof (globalThis as Record<string, unknown>).Bun !== "undefined") return;
  try {
    const { registerInstrumentations } = await import("@opentelemetry/instrumentation");
    const { getNodeAutoInstrumentations } = await import("@opentelemetry/auto-instrumentations-node");
    registerInstrumentations({
      instrumentations: [
        getNodeAutoInstrumentations({
          // Disabled: our own server span in createHttpServer covers inbound
          // HTTP uniformly on Node AND Bun (avoids double spans).
          "@opentelemetry/instrumentation-http": { enabled: false },
        }),
      ],
    });
  } catch (err) {
    logger.warn("auto-instrumentations unavailable — continuing without them", { tags: ["telemetry"],
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Initialize telemetry. Registers globals once, builds the pipeline if
 * enabled, registers Node auto-instrumentations. Safe to call once per
 * process — subsequent config changes go through `restartTelemetry`.
 */
export async function initTelemetry(
  cfg: TelemetryConfig,
  serviceName: string,
  serviceVersion: string,
): Promise<void> {
  registerGlobalsOnce();
  await registerInstrumentationsOnce();
  currentConfig = cfg;
  configurePayloadCapture({
    enabled: cfg.capture_payloads ?? true,
    cap_bytes: cfg.capture_payload_cap_bytes,
  });
  if (!cfg.enabled) return;
  try {
    const pipeline = buildPipeline(cfg, serviceName, serviceVersion);
    currentTracerProvider = pipeline.tracer;
    currentLoggerProvider = pipeline.logs;
    currentFindingLoggerProvider = pipeline.findingLogs;
    setOtelLogSink(otelLogSink);
    logger.info("OTel pipeline started", { tags: ["telemetry"], endpoint: cfg.otlp_endpoint ?? "none" });
  } catch (err) {
    logger.error("failed to start OTel pipeline — telemetry disabled", { tags: ["telemetry"],
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Rebuild the telemetry pipeline with new config — no process restart.
 * Serialized through a promise queue: concurrent restarts collapse into
 * sequential apply. Old processors shut down (flushing pending batches to
 * the OLD endpoint) before the delegate swap.
 */
export function restartTelemetry(
  cfg: TelemetryConfig,
  serviceName: string,
  serviceVersion: string,
): Promise<void> {
  restartChain = restartChain.then(async () => {
    registerGlobalsOnce();
    currentConfig = cfg;
  configurePayloadCapture({
    enabled: cfg.capture_payloads ?? true,
    cap_bytes: cfg.capture_payload_cap_bytes,
  });
    const oldTracer = currentTracerProvider;
    const oldLogs = currentLoggerProvider;
    try {
      const oldFindingLogs = currentFindingLoggerProvider;
      if (cfg.enabled) {
        const pipeline = buildPipeline(cfg, serviceName, serviceVersion);
        // The facade resolves currentTracerProvider at every startSpan —
        // assignment IS the swap; no delegate propagation exists or is needed.
        currentTracerProvider = pipeline.tracer;
        currentLoggerProvider = pipeline.logs;
        currentFindingLoggerProvider = pipeline.findingLogs;
      } else {
        currentTracerProvider = null;
        currentLoggerProvider = null;
        currentFindingLoggerProvider = null;
        setOtelLogSink(null);
      }
      await Promise.allSettled([oldTracer?.shutdown(), oldLogs?.shutdown(), oldFindingLogs?.shutdown()]);
      logger.info("OTel pipeline restarted", { tags: ["telemetry"],
        enabled: cfg.enabled,
        endpoint: cfg.otlp_endpoint ?? "none",
      });
    } catch (err) {
      logger.error("restart failed — keeping previous pipeline", { tags: ["telemetry"],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
  return restartChain;
}

export function getTelemetryConfig(): TelemetryConfig {
  return currentConfig;
}

/** Flush pending batches + shutdown current providers (graceful shutdown). */
export async function shutdownTelemetry(): Promise<void> {
  await Promise.allSettled([
    currentTracerProvider?.shutdown(),
    currentLoggerProvider?.shutdown(),
    currentFindingLoggerProvider?.shutdown(),
  ]);
  currentTracerProvider = null;
  currentLoggerProvider = null;
  currentFindingLoggerProvider = null;
}

// ─── OTel Logs bridge (SIEM) ────────────────────────────────────────────────

const SEVERITY: Record<LogLevel, "DEBUG" | "INFO" | "WARN" | "ERROR"> = {
  debug: "DEBUG",
  info: "INFO",
  done: "INFO",
  warn: "WARN",
  error: "ERROR",
};
// OTel severity numbers (spec table): DEBUG=5, INFO=9, WARN=13, ERROR=17.
// severityText alone is decorative — downstream filtering/routing in every
// OTel consumer (collector filter processors included) works on the NUMBER.
const SEVERITY_NUMBER: Record<LogLevel, number> = {
  debug: 5,
  info: 9,
  done: 9,
  warn: 13,
  error: 17,
};

/**
 * Expand a logged Error into OTel semconv exception attributes — the log
 * record then carries exception.type/exception.message/exception.stacktrace
 * as first-class queryable fields (the standard shape every OTLP consumer
 * understands, never a vendor dialect). The raw error key is dropped: an
 * Error object is not a valid OTLP attribute value and would serialize to
 * garbage. Non-error meta passes through untouched.
 */
function withExceptionAttributes(meta?: Record<string, unknown>): Record<string, unknown> {
  if (!meta) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value instanceof Error) {
      out["exception.type"] = value.name;
      out["exception.message"] = value.message;
      if (value.stack) out["exception.stacktrace"] = value.stack;
    } else {
      out[key] = value;
    }
  }
  return out as Record<string, unknown>;
}
/** Sink registered on the async logger — forwards records to OTel Logs. */
function otelLogSink(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
  const provider = currentLoggerProvider;
  if (!provider) return;
  provider.getLogger("primebrick").emit({
    severityText: SEVERITY[level],
    severityNumber: SEVERITY_NUMBER[level],
    body: msg,
    attributes: withExceptionAttributes(meta) as Record<string, never>,
    context: context.active(),
  });
}

// ─── Propagation helpers ────────────────────────────────────────────────────

/** TextMapCarrier over NATS MsgHdrs (Map<string, string[]> wrapper). */
export const natsCarrier = {
  get(carrier: MsgHdrs, key: string): string | undefined {
    return carrier.get(key) ?? undefined;
  },
  set(carrier: MsgHdrs, key: string, value: string): void {
    carrier.set(key, value);
  },
  keys(carrier: MsgHdrs): string[] {
    const out: string[] = [];
    for (const [k] of carrier) out.push(k);
    return out;
  },
};

// ─── Security finding emission (SIEM artifacts — TASK 6) ────────────────────

/** Internal anomaly severity scale — the closed vocabulary of the security
 *  taxonomy (bedivere security_anomalies). Duplicated here as a type-only
 *  mirror: the SDK stays domain-free, the values are the wire contract. */
export type SecurityFindingSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

/** OTel severityNumber mapping (spec scale 1-24: INFO 9-12, WARN 13-16,
 *  ERROR 17-20, FATAL 21-24) — coarse but standard, never invented. */
const FINDING_SEVERITY_NUMBER: Record<SecurityFindingSeverity, number> = {
  LOW: 9,
  MEDIUM: 13,
  HIGH: 17,
  CRITICAL: 21,
};
const FINDING_SEVERITY_TEXT: Record<SecurityFindingSeverity, string> = {
  LOW: "INFO",
  MEDIUM: "WARN",
  HIGH: "ERROR",
  CRITICAL: "FATAL",
};

let warnedInactiveFindingPipeline = false;

/**
 * Emit a security finding artifact into the OTLP logs pipeline — the SIEM
 * emission primitive (arch-security-detection-alerting-breach-response TASK
 * 6, R-D6/R-D9: emission standard-first, the boundary is the consumer's).
 *
 * The body is the pre-serialized OCSF Detection Finding JSON — it travels as
 * the log record `body.stringValue`, the exact wire shape the downstream
 * decoding chain consumes. Emission is DIRECT into the logger provider: it
 * bypasses the operational logger on purpose — findings are machine
 * artifacts for the SIEM plane, never console noise.
 *
 * Never throws, never blocks the detection path: with no active pipeline
 * (telemetry disabled or no endpoint configured) the emit is a no-op and the
 * degradation is visible exactly once per process — same doctrine as the
 * mass-export threshold. The artifact stays internal-only in that case: the
 * deployer who configures the OTLP endpoint receives the artifacts with zero
 * re-instrumentation, as ratified.
 */
export function emitSecurityFinding(ocsfJsonBody: string, severity: SecurityFindingSeverity): void {
  const provider = currentFindingLoggerProvider;
  if (!provider) {
    if (!warnedInactiveFindingPipeline) {
      warnedInactiveFindingPipeline = true;
      logger.warn(
        "security finding emission inactive — OTel logs pipeline not configured (telemetry disabled or endpoint missing); artifacts stay internal-only",
        { security_event: "security_finding_emission_inactive" },
      );
    }
    return;
  }
  try {
    provider.getLogger("primebrick.security").emit({
      severityNumber: FINDING_SEVERITY_NUMBER[severity],
      severityText: FINDING_SEVERITY_TEXT[severity],
      body: ocsfJsonBody,
      context: context.active(),
    });
  } catch (err) {
    logger.warn("security finding emission failed — artifact stays internal-only", {
      security_event: "security_finding_emission_failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** TextMapCarrier over plain Record<string,string> (e.g. fetch headers). */
export const recordCarrier = {
  get(carrier: Record<string, string>, key: string): string | undefined {
    return carrier[key];
  },
  set(carrier: Record<string, string>, key: string, value: string): void {
    carrier[key] = value;
  },
  keys(carrier: Record<string, string>): string[] {
    return Object.keys(carrier);
  },
};

/** Inject W3C traceparent/tracestate into a plain header record. */
export function injectTraceHeaders(hdrs: Record<string, string> = {}): Record<string, string> {
  propagation.inject(context.active(), hdrs, recordCarrier);
  return hdrs;
}

/** Extract parent context from a plain header record (HTTP inbound). */
export function extractTraceContext(hdrs: Record<string, string | string[] | undefined>): Context {
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(hdrs)) {
    if (typeof v === "string") flat[k] = v;
    else if (Array.isArray(v) && v[0]) flat[k] = v[0];
  }
  return propagation.extract(context.active(), flat, recordCarrier);
}

/** Extract parent context from NATS message headers. */
export function extractNatsContext(hdrs: MsgHdrs | undefined): Context {
  if (!hdrs) return context.active();
  return propagation.extract(context.active(), hdrs, natsCarrier);
}

/**
 * `fetch` with automatic W3C traceparent injection — for service-to-service
 * HTTP calls under runtimes where undici instrumentation is unavailable
 * (Bun). On Node, auto-instrumentation already injects; injecting again is
 * harmless (same trace context).
 */
export async function fetchTraced(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier, recordCarrier);
  for (const [k, v] of Object.entries(carrier)) headers.set(k, v);
  return fetch(input, { ...init, headers });
}
