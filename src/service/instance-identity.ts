/**
 * Instance identity — the physical name of THIS running replica.
 *
 * Doctrine (arch-dynamic-port-fabric, R-series ratified): a brick booted
 * twice — by accident, by scaling, by parallel lanes — is ONE shape, and
 * the platform absorbs it by construction. Forcing deliverability to a
 * specific replica (test/debug/probe) requires every replica to carry a
 * stable, discoverable, NATS-token-safe identity:
 *
 *   - inside a container the hostname IS the container id — unique per
 *     replica by docker construction, stable across restarts;
 *   - on a bare host several replicas share the machine hostname, so a
 *     per-boot random suffix disambiguates them (host execution is the
 *     transitional world — the fabric target is containers everywhere).
 *
 * The identity is self-evident: the process reads it from the operating
 * system, never from configuration — nothing to seed, nothing to collide.
 * Consumers never guess it: they read `service_registry.instance_id`.
 */

import { randomBytesWeb, bytesToHex } from "../crypto/random-web.js";

// bun-native conversions (R.26 option A — both empirically probed):
//  - HOSTNAME/COMPUTERNAME env substitute os.hostname(): docker/k8s inject
//    HOSTNAME with the container id BY CONSTRUCTION (probed inside the
//    devstack: HOSTNAME=1519c3c1abe1 = container id), which is exactly the
//    identity this module exists to read; bare Windows always carries
//    COMPUTERNAME. The sanitize+random-suffix path absorbs any residual
//    bare-host divergence by construction.
//  - require() of the EMPTY /.dockerenv file succeeds as a valid empty
//    module — the throw IS the existence probe, sync, zero node:fs.
declare const require: (id: string) => unknown;

let cached: string | null = null;

/** NATS tokens: lowercase alphanumeric + dash — anything else collapses. */
function sanitizeToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isContainerized(): boolean {
  // docker always writes /.dockerenv (empty — require-able as an empty
  // module, the throw is the probe); k8s injects KUBERNETES_SERVICE_HOST.
  // Platform detection, not a runtime setting — env policy untouched.
  try {
    require("/.dockerenv");
    return true;
  } catch {
    return typeof process.env.KUBERNETES_SERVICE_HOST === "string";
  }
}

export function getInstanceId(): string {
  if (cached) return cached;
  const host = sanitizeToken(process.env.HOSTNAME ?? process.env.COMPUTERNAME ?? "") || "host";
  cached = isContainerized() ? host : `${host}-${bytesToHex(randomBytesWeb(4))}`;
  return cached;
}

/**
 * The instance-pinned shadow subject for a canonical subject. Pinned
 * traffic is ephemeral core NATS by construction: stream captures are
 * per-subject exact and no platform stream ever captures `pin.>`, so a
 * pinned message can never persist into a durable it does not belong to.
 */
export function pinSubjectFor(subject: string, instanceId: string = getInstanceId()): string {
  return `pin.${instanceId}.${subject}`;
}

/**
 * The ONE canonical pin header name, shared by every plane: the HTTP
 * proxy reads it off the request (`x-pb-instance-pin`), job trigger lanes
 * carry it on the triggering event. Transport-level routing metadata —
 * never sensitive identity, so it travels as a cleartext transport header
 * by the codec's own classification (like user-agent). The value grammar
 * is the instance-identity grammar itself: lowercase alphanumeric + dash.
 */
export const INSTANCE_PIN_HEADER = "x-pb-instance-pin";

/** Instance-pin values live in the same token grammar getInstanceId()
 *  produces — anything else can never match a live replica. */
export const INSTANCE_PIN_RE = /^[a-z0-9-]+$/;

/**
 * The pin-chain affinity of THIS replica (arch-dynamic-port-fabric S7,
 * D7.2): the trailing dash-suffix of the instance identity — the lane
 * slug by devstack construction (`crm-compliance` → `compliance`).
 *
 * LAST-dash split: brick names may carry dashes themselves, and the one
 * thing affinity must guarantee is cross-brick consistency inside the
 * same lane (`my-brick-drivex` and `crm-drivex` must derive the SAME
 * affinity or the chain breaks). Identity without any dash carries no
 * affinity — the UAT/production default world stays unpinned by
 * construction, exactly like before.
 */
export function getInstanceAffinity(): string | null {
  const id = getInstanceId();
  const idx = id.lastIndexOf("-");
  if (idx < 0 || idx === id.length - 1) return null;
  return id.slice(idx + 1);
}

/**
 * The affinity-pin shadow subject for a canonical subject
 * (`pin.af.<affinity>.<subject>`). Affinity-pinned traffic shares the
 * exact-pin transport doctrine: ephemeral core NATS by construction, no
 * platform stream ever captures `pin.>` — persistence never leaks.
 * The `af` namespace token can never collide with an instance id:
 * instance identities are single NATS tokens (no dots), so the second
 * position of a pin subject is unambiguous by grammar.
 */
export function pinAffinitySubjectFor(subject: string, affinity: string): string {
  return `pin.af.${affinity}.${subject}`;
}

/** Inverse of pinAffinitySubjectFor — null when the subject is not an
 *  affinity-pin shadow. */
export function parsePinAffinitySubject(subject: string): { affinity: string; canonical: string } | null {
  if (!subject.startsWith("pin.af.")) return null;
  const rest = subject.slice("pin.af.".length);
  const dot = rest.indexOf(".");
  if (dot <= 0) return null;
  return { affinity: rest.slice(0, dot), canonical: rest.slice(dot + 1) };
}

/**
 * The pin-chain propagation header (S7, D7.4): stamped on outbound NATS
 * messages while the chain context is active so downstream hops continue
 * the chain even when a mid-chain hop fell back to the canonical subject
 * (the affinity twin of that brick does not exist — honest fallback).
 * Transport-level routing metadata, never sensitive identity — cleartext
 * by the codec's own classification, same as INSTANCE_PIN_HEADER.
 */
export const AFFINITY_PIN_HEADER = "x-pb-pin-affinity";
