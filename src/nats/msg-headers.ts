/**
 * NATS message-header helper.
 *
 * Unlike the Fetch `Headers` API, `MsgHdrs` (nats.js) is CASE-SENSITIVE and
 * returns "" (empty string) — not null — for missing keys:
 * `set("User-Agent")` can only be read back via `get("User-Agent")` —
 * `get("user-agent")` returns "". Verified empirically against nats@2.x.
 *
 * Convention: Primebrick code writes NATS headers in lowercase and reads
 * them through `msgHeader`, which also tolerates the canonical MIME form
 * (e.g. "User-Agent") for compatibility with foreign publishers.
 */

import { headers as natsHeadersFactory } from "@nats-io/transport-node";
import type { MsgHdrs } from "@nats-io/transport-node";

/**
 * Build a real factory-backed `MsgHdrs` from a plain record. REQUIRED for
 * any raw JetStream publish: the nats.js v3 client calls `hdrs.encode()` at
 * publish time and rejects plain objects with `hdrs.encode is not a
 * function` (verified live 2026-12-09 — a compile-time `as never` cast can
 * hide this until runtime; never cast around it).
 */
export function buildMsgHeaders(record: Record<string, string>): MsgHdrs {
  const hdrs = natsHeadersFactory();
  for (const [key, value] of Object.entries(record)) hdrs.set(key, value);
  return hdrs;
}

/**
 * Case-insensitive lookup over a case-sensitive MsgHdrs.
 * Tries the name as given first, then the canonical MIME form
 * (each dash segment capitalized). Returns null when absent.
 */
export function msgHeader(hdrs: MsgHdrs | undefined, name: string): string | null {
  if (!hdrs) return null;
  // MsgHdrs.get returns "" (empty string) for missing keys — not null.
  const exact = hdrs.get(name);
  if (exact) return exact;
  const canonicalName = name
    .split("-")
    .map((s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s))
    .join("-");
  const canonical = hdrs.get(canonicalName);
  if (canonical) return canonical;
  return hdrs.get(name.toLowerCase()) || null;
}
