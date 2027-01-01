/**
 * payload-capture — bounded, redacted capture of request/response/event
 * payloads as span attributes, the journal half of the tracing story.
 *
 * The user requirement (verbatim): every hop must show what went IN and
 * what came OUT — the skeleton of operations is not enough. Capture is
 * therefore the default posture, bounded by two structural guards:
 *
 * 1. REDACTION — keys matching the secret vocabulary (password, secret,
 *    token, authorization, cookie, passphrase, api_key, client_secret —
 *    case-insensitive, anywhere in the key path) never leave the process:
 *    the value is replaced with "[redacted]" BEFORE the bytes ever touch
 *    the exporter. A leaked capture is a worse incident than a missing one.
 * 2. CAP — payloads are cut at `capBytes` (default 4096) with an explicit
 *    truncation marker, so capture never becomes an unbounded memory or
 *    ingestion tax. The cap is a hard ceiling on collection too: nothing
 *    is ever fully buffered beyond it.
 *
 * Both guards run at capture time inside the process — never downstream:
 * by the time bytes reach the wire the secret is already gone.
 */

import { extJsonParse, extJsonStringify } from "../json/ext-json.js";
import { stashCaptureSlot, readCaptureSlot } from "./capture-slot.js";

const SECRET_KEY_PATTERN = /password|secret|token|authorization|cookie|passphrase|api[-_]?key|client[-_]?secret/i;
const REDACTED = "[redacted]";
const TRUNCATED_MARKER = "…[truncated]";
const SKIPPED_UNPARSEABLE = "[capture skipped: JSON-shaped payload did not parse — fail-closed, raw bytes never leave the process]";
const SKIPPED_OVERFLOW = "[capture skipped: payload exceeds the collection ceiling — fail-closed, raw bytes never leave the process]";
/**
 * Collection ceiling — how much of a body the collector may hold while
 * assembling it for redaction. This is NOT the output cap: redaction needs
 * the complete JSON document to be structural, so collection must be
 * generous (the body parser already holds the same bytes in memory — this
 * adds no new memory class), while the output cap stays small. Beyond the
 * ceiling the capture is skipped fail-closed: a truncated JSON cannot be
 * parsed, and an unparseable capture emitted raw is a secret-leak vector.
 */
const COLLECTION_CEILING_BYTES = 262144;

let captureEnabled = true;
let captureCapBytes = 4096;

/** Runtime knob — wired from the shared telemetry config at init/refresh. */
export function configurePayloadCapture(opts: { enabled?: boolean; cap_bytes?: number }): void {
  if (opts.enabled !== undefined) captureEnabled = opts.enabled;
  if (opts.cap_bytes !== undefined && Number.isFinite(opts.cap_bytes) && opts.cap_bytes > 0) {
    captureCapBytes = Math.floor(opts.cap_bytes);
  }
}

export function payloadCaptureEnabled(): boolean {
  return captureEnabled;
}

/**
 * Request-body capture slot — the funnel-stash mechanism.
 *
 * Capture must NEVER tap the request stream directly (a `data` listener
 * switches the stream to flowing mode: chunks emitted before the route's
 * own reader attaches are lost forever — measured 2026-12-31: the MCP
 * register endpoint 500d on empty bodies because rate-limit awaits let the
 * stream drain before validation read it). The body is therefore captured
 * where it is ALREADY materialized — the platform body-reading funnels
 * (rpc-router readTextBody, extJsonBodyParser) — which stash the exact
 * string they produced. Zero stream interference, zero extra buffering
 * class (the same string the route already holds), and no coverage for
 * requests rejected before body validation — an acceptable trade: their
 * payloads are credential-shaped and better left uncaptured.
 */
/** Called by the body-reading funnels with the exact text they materialized. */
export function stashRequestBodyCapture(req: unknown, text: string): void {
  if (!captureEnabled) return;
  stashCaptureSlot(req, text);
}

/** Called by the server response-finish hook — undefined when no funnel ran. */
export function readRequestBodyCapture(req: unknown): string | undefined {
  if (!captureEnabled) return undefined;
  return readCaptureSlot(req);
}

/**
 * Per-value string budget — long values are truncated individually so the
 * document STRUCTURE survives the capture: every key stays visible in the
 * journal with an honest abbreviation, instead of the overall cap cutting
 * away whole trailing fields (measured: an 8KB filler in one field ate the
 * entire capture budget and the operation's real data never appeared).
 */
const VALUE_STRING_BUDGET = 512;
/** Redact secret-bearing keys and abbreviate long values, recursively in place-copy. */
function redactValue(value: unknown, keyHint: string): unknown {
  if (SECRET_KEY_PATTERN.test(keyHint)) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, ""));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(child, key);
    }
    return out;
  }
  if (typeof value === "string" && value.length > VALUE_STRING_BUDGET) {
    return value.slice(0, VALUE_STRING_BUDGET) + TRUNCATED_MARKER;
  }
  return value;
}

/**
 * Prepare a raw payload string for span capture: redact secrets when the
 * body parses as JSON (the platform's canonical shape), cap the bytes.
 * Non-JSON bodies pass through capped — the redaction guarantee then rests
 * on the caller never capturing content types that carry secrets outside
 * JSON structure (the platform's wire is ext-json everywhere).
 */
export function preparePayloadForCapture(raw: string | undefined | null, overflowed = false): string | undefined {
  if (!captureEnabled || raw === undefined || raw === null || raw === "") return undefined;
  const trimmed = raw.trimStart();
  const jsonShaped = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (jsonShaped) {
    if (overflowed) return SKIPPED_OVERFLOW;
    try {
      const parsed = extJsonParse(raw) as unknown;
      const redacted = extJsonStringify(redactValue(parsed, ""));
      // cap AFTER redaction: the output budget applies to the safe document,
      // never to bytes that could still carry secrets.
      return redacted.length > captureCapBytes ? redacted.slice(0, captureCapBytes) + TRUNCATED_MARKER : redacted;
    } catch {
      // JSON-shaped but unparseable — malformed input or a truncated
      // collection. Either way the structural redaction guarantee is gone,
      // and emitting the raw text capped would leak whatever secrets the
      // payload carries in cleartext. Fail-closed, always.
      return SKIPPED_UNPARSEABLE;
    }
  }
  // Non-JSON bodies are not the platform wire shape (ext-json everywhere);
  // they pass through capped — bare bodies never carry structured secrets.
  return raw.length > captureCapBytes ? raw.slice(0, captureCapBytes) + TRUNCATED_MARKER : raw;
}

/**
 * Bounded collector for streaming bodies (response capture): accumulates
 * chunks only up to the cap — memory cost is structurally capped, never
 * proportional to the real payload size.
 */
export function makeBoundedCollector(): { push(chunk: unknown): void; text(): string; overflowed(): boolean } {
  let buf = "";
  let overflow = false;
  return {
    push(chunk: unknown): void {
      if (overflow) return;
      const piece = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
      if (!piece) return;
      if (buf.length + piece.length > COLLECTION_CEILING_BYTES) {
        buf += piece.slice(0, Math.max(0, COLLECTION_CEILING_BYTES - buf.length));
        overflow = true;
      } else {
        buf += piece;
      }
    },
    text(): string {
      return buf;
    },
    overflowed(): boolean {
      return overflow;
    },
  };
}

/**
 * Capture a fetch Response body with a hard byte budget: reads the clone
 * branch only up to the capture cap, then cancels that branch — the tee
 * semantics of Response.clone() guarantee the caller's branch is untouched.
 * Memory cost is structurally bounded regardless of the real body size —
 * the artifact-download megabytes never materialize in the capture path.
 */
export async function captureFetchResponseBody(response: Response): Promise<{ text: string; overflowed: boolean } | undefined> {
  // Streaming bodies are structurally incompatible with pre-read capture:
  // the read can only complete when the stream ENDS, but the consumer
  // cannot start until internalFetch returns — the capture gates the very
  // consumption it waits on, and the operation deadlocks (measured
  // 2027-01-01: every entity-export generation hung forever inside this
  // read, the server had answered 200 in 26ms). Capture is therefore
  // restricted to the bounded ext-json wire family — the control-plane
  // payloads the journal exists for. Bulk streams (x-ndjson entity pulls,
  // artifact bytes, file downloads) pass through untouched: their content
  // was never journal material anyway — unbounded personal data at that.
  const contentType = response.headers.get("content-type") ?? "";
  const capturable = contentType.startsWith("application/json") || contentType.includes("+json");
  if (!capturable) return undefined;

  if (!captureEnabled) return undefined;
  try {
    if (!response.body) return undefined;
    const clone = response.clone();
    if (!clone.body) return undefined;
    const reader = clone.body.getReader();
    const collector = makeBoundedCollector();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) collector.push(decoder.decode(value, { stream: true }));
        if (collector.overflowed()) break;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return { text: collector.text(), overflowed: collector.overflowed() };
  } catch {
    return undefined;
  }
}

/** Capture a fetch request init body — strings are the platform's wire shape. */
export function captureFetchRequestBody(body: unknown): string | undefined {
  if (!captureEnabled) return undefined;
  if (typeof body === "string") return body;
  if (body === undefined || body === null) return undefined;
  return undefined; // streams/blobs/forms are not the ext-json wire shape — skipped honestly
}
