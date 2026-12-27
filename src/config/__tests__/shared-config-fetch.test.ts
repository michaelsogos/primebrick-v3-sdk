/**
 * fetchSharedConfig — the tri-state contract (config.changed wipe repair):
 *
 *  - a resolved object is DOWNLOADED TRUTH — even an empty one (the BE may
 *    genuinely carry no rows): it is returned as-is, never null;
 *  - ANY failure — timeout, no responder, error envelope, transport throw —
 *    resolves to `null`, never to `{}`: a failed download is distinguishable
 *    from a genuinely empty configuration, so the consumer can keep its last
 *    known-good instead of wiping the holder;
 *  - an absent or non-object payload is failure too — the healthy responder
 *    always answers with an object.
 */
import { describe, it, expect, mock } from "bun:test";

const h = (() => ({
  impl: async (): Promise<unknown> => ({}),
  reset() {
    h.impl = async (): Promise<unknown> => ({});
  },
}))();

mock.module("../../nats/nats-routes.js", () => ({
  callNats: () => h.impl(),
  makeNatsRequestRoute: async () => [],
  serviceLaneVerify: () => true,
}));
mock.module("../../nats/nats-client.js", () => ({
  NatsClient: { subscribe: async () => {} },
}));

import { fetchSharedConfig } from "../shared-config.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal NATS stub: the subject under test only needs the client shape, never a live connection
const NATS = {} as any;

describe("fetchSharedConfig — tri-state contract", () => {
  it("a populated config object is downloaded truth, returned as-is", async () => {
    const cfg = { redis_url: "redis://x:6379", security_mass_export_threshold: 250 };
    h.impl = async () => cfg;
    expect(await fetchSharedConfig(NATS)).toEqual(cfg);
    h.reset();
  });

  it("an empty object is downloaded truth too — genuine empty config, NOT null", async () => {
    h.impl = async () => ({});
    const out = await fetchSharedConfig(NATS);
    expect(out).not.toBeNull();
    expect(out).toEqual({});
    h.reset();
  });

  it("a throwing call (timeout, no responder, error envelope) resolves to null", async () => {
    h.impl = async () => {
      throw new Error("callNats timeout after 5000ms on config.get");
    };
    expect(await fetchSharedConfig(NATS)).toBeNull();
    h.reset();
  });

  it("an absent payload (null/undefined) is failure, not empty truth", async () => {
    h.impl = async () => null;
    expect(await fetchSharedConfig(NATS)).toBeNull();
    h.impl = async () => undefined;
    expect(await fetchSharedConfig(NATS)).toBeNull();
    h.reset();
  });

  it("a non-object payload is failure — never configuration", async () => {
    h.impl = async () => "garbage";
    expect(await fetchSharedConfig(NATS)).toBeNull();
    h.reset();
  });
});
