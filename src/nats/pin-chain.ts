/**
 * Pin-chain publish resolution (arch-dynamic-port-fabric S7) — the ONE
 * central helper every outbound publish path applies.
 *
 * Semantics, per the ratified design:
 *
 *   D7.1 — exact-pin (`pin.<instance-id>.*`) and affinity-pin
 *          (`pin.af.<affinity>.*`) are distinct grammars and never mix:
 *          exact stays strict and surgical; affinity is the propagation
 *          form the chain carries.
 *   D7.2 — the affinity is the brick's OWN, derived from its instance
 *          identity — never read from the wire, never configurable.
 *   D7.3 — affinity delivery is a PREFERENCE with honest canonical
 *          fallback: the rewrite happens only when the mesh census knows
 *          a live instance of the TARGET brick carrying the same affinity.
 *          When none exists the message goes canonical — the chain never
 *          dies mid-flight — and the continuation header (stamped always,
 *          see below) lets downstream hops re-attempt their own affinity.
 *   D7.5 — pinned traffic is ephemeral core NATS by construction: when
 *          the rewrite fires, the caller's durable publish must degrade
 *          to the core primitive consciously (the caller decides — this
 *          module only resolves subjects and headers).
 *
 * Resolution is synchronous and allocation-free in the common case: the
 * census is the in-memory passive heartbeat feed (mesh-census.ts), never
 * a database or network round-trip.
 *
 * Subject-code convention: the target service code is the first subject
 * token (`blaise.generate.document` → `blaise`). Platform-internal
 * subjects (`service.heartbeat`, `pin.*`, job machinery) either are
 * already pinned (skipped by grammar) or resolve to no census entry —
 * canonical, which is exactly their correct treatment.
 */

import {
  getInstanceAffinity,
  pinAffinitySubjectFor,
  AFFINITY_PIN_HEADER,
} from "../service/instance-identity.js";
import { censusHasAffinityInstance } from "../service/mesh-census.js";
import { isPinChainActive } from "../service/pin-context.js";

/**
 * The affinity-shadow subject this publish must target, or null when the
 * publish stays canonical. Never rewrites an already-pinned subject
 * (re-pinning a shadow would nest grammars — nonsense by construction).
 */
export function resolvePinChainTarget(subject: string): string | null {
  if (!isPinChainActive()) return null;
  if (subject.startsWith("pin.")) return null;
  const affinity = getInstanceAffinity();
  if (!affinity) return null;
  const code = subject.split(".", 1)[0];
  if (!code || !censusHasAffinityInstance(code, affinity)) return null;
  return pinAffinitySubjectFor(subject, affinity);
}

/**
 * The chain-continuation stamp: while the pin-chain is active EVERY
 * outbound publish carries `x-pb-pin-affinity` — including canonical
 * fallback publishes, so downstream hops re-establish the chain context
 * and re-attempt their own affinity hop. Outside the chain the record is
 * returned untouched: unpinned traffic is byte-identical to before.
 */
export function stampPinChainHeaders(
  hdrs: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!isPinChainActive()) return hdrs;
  const affinity = getInstanceAffinity();
  if (!affinity) return hdrs;
  return { ...(hdrs ?? {}), [AFFINITY_PIN_HEADER]: affinity };
}
