/**
 * Pin-chain context — the AsyncLocalStorage propagation of the instance
 * affinity across one brick's internal async chain.
 *
 * Doctrine (arch-dynamic-port-fabric S7): when a request enters a brick
 * carrying the instance pin (HTTP: `x-pb-instance-pin`, routed exactly by
 * the gateway) or a message arrives on a pin shadow subject / carrying the
 * affinity header (NATS), every outbound NATS publish inside that chain
 * continues the affinity: the pin-chain is ACTIVE, and the publish layer
 * rewrites the subject to the affinity shadow of the target brick when
 * that brick has a live twin with the same affinity (honest canonical
 * fallback otherwise — never silent loss, never strict death mid-chain).
 *
 * Why presence-only (D7.4): the gateway routes pins exact-match — a pin
 * that reaches a brick IS that brick's own identity — so the value carries
 * no information. The affinity a brick propagates is always its OWN
 * (`getInstanceAffinity`), derived from the instance identity, never from
 * the wire. What crosses the wire is only the chain continuation marker
 * (`x-pb-pin-affinity`), never a target.
 *
 * Separate from the session ALS on purpose: NATS consumption runs no
 * session, and pin-chain state must survive across both planes with the
 * same semantics.
 */

import { AsyncLocalStorage } from "node:async_hooks";

interface PinChainState {
  active: true;
}

const pinChainStorage = new AsyncLocalStorage<PinChainState>();

/** Run `fn` with the pin-chain active — every outbound publish inside
 *  this async context continues the affinity (see module header). */
export function runWithPinChain<T>(fn: () => T): T {
  return pinChainStorage.run({ active: true }, fn);
}

/** Is the pin-chain active in the current async context? */
export function isPinChainActive(): boolean {
  return pinChainStorage.getStore()?.active === true;
}
