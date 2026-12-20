import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { headers as natsHeaders, type Msg, type NatsConnection, type Subscription } from "@nats-io/transport-node";
import { makeNatsRoutes, makeNatsRequestRoute, callNats } from "../nats-routes.js";
import { initAuthConfig, loadAuthConfig } from "../../auth/auth-config-cache.js";
import { buildNatsAuthHeaders } from "../../auth/verify-nats.js";
import { AuthMode, type AuthConfig, type AuthUser } from "../../auth/types.js";
import { extJsonStringify, extJsonParse } from '../../json/ext-json.js';
import { isEnvelope, openEnvelope, sealEnvelope } from "../message-envelope.js";
import { MessageKeyProvider, setMessageKeyProvider, deriveMessageKey, MESSAGE_KEY_PART_A } from "../message-key-provider.js";

const CFG: AuthConfig = {
  mode: AuthMode.GATEWAY,
  roles_path: "roles",
  oidc: {},
  gateway: { secret: "test-secret", secret_header_name: "x-client-shield-secret", headers: {} },
  enable_email_verification_check: false,
  enable_webauthn: false,
  passkey_required: false,
  enable_mfa: false,
};

const USER: AuthUser = {
  id: "u-1", idp_code: "casdoor/alice", email: "a@b.c", name: "Alice",
  roles: [], permissions: new Set(["test.do"]), isAdmin: false, isSystem: false,
  idp_org: null, idp_username: null,
};

async function fakeMsg(body: unknown, opts: { auth?: boolean; reply?: string } = {}): Promise<Msg> {
  const h = natsHeaders();
  const sensitiveHeaders: Record<string, string> = {};
  if (opts.auth !== false) {
    for (const [k, v] of Object.entries(buildNatsAuthHeaders(USER, CFG))) sensitiveHeaders[k] = v;
  }
  const responses: Uint8Array[] = [];
  return {
    data: new TextEncoder().encode(await sealEnvelope(TEST_KEY, TEST_GENERATION, body, sensitiveHeaders)),
    headers: h,
    reply: opts.reply,
    respond: (d?: Uint8Array) => { if (d) responses.push(d); return true; },
    _responses: responses,
    subject: "test.subject",
    sid: 0, seq: 0,
  } as unknown as Msg & { _responses: Uint8Array[] };
}

/** Fake connection: subscribe() returns a controllable queue of msgs. */
function fakeConnection(msgs: Msg[]) {
  const subsOpts: { subject: string; opts?: { queue?: string; max?: number } }[] = [];
  const published: { subject: string; data: Uint8Array; reply?: string }[] = [];
  const conn = {
    subscribe(subject: string, opts?: { queue?: string; max?: number }): Subscription {
      subsOpts.push({ subject, opts });
      const pinned = subject.startsWith("pin.");
      const iter = msgs[Symbol.iterator]();
      return {
        [Symbol.asyncIterator]() {
          if (!pinned) return iter as AsyncIterator<Msg>;
          // Pre-loaded messages emulate primary-subject traffic: pin shadows
          // (instance-exclusive subjects) receive only explicitly pinned
          // traffic, which these tests never create — same as real NATS.
          return { next: async () => ({ done: true, value: undefined }) } as unknown as AsyncIterator<Msg>;
        },
        unsubscribe: () => {},
      } as unknown as Subscription;
    },
    publish(subject: string, data: Uint8Array, opts?: { reply?: string }) {
      published.push({ subject, data, reply: opts?.reply });
    },
  } as unknown as NatsConnection;
  return { conn, subsOpts, published };
}

async function openResponse(bytes: Uint8Array): Promise<{ payload: unknown; headers: Record<string, string> }> {
  return await openEnvelope(extJsonParse(new TextDecoder().decode(bytes)) as never, (g) => (g === TEST_GENERATION ? TEST_KEY : null));
}
const TEST_GENERATION = 7;
const TEST_KEY = await deriveMessageKey(MESSAGE_KEY_PART_A, "test-partb-material", TEST_GENERATION);
async function readyProvider(): Promise<MessageKeyProvider> {
  const provider = new MessageKeyProvider(async () => ({
    generation: 7,
    generations: { "7": "test-partb-material" },
  }));
  await provider.refresh();
  return provider;
}

beforeAll(async () => {
  initAuthConfig({ load: async () => CFG });
  await loadAuthConfig();
});

beforeEach(async () => {
  setMessageKeyProvider(await readyProvider());
});
afterEach(async () => {
  setMessageKeyProvider(null);
});

describe("makeNatsRoutes", () => {
  it("defaults the queue group to the service code", async () => {
    const { conn, subsOpts } = fakeConnection([]);
    await makeNatsRoutes(
      [{ subject: "x.y", permissions: ["test.do"], handler: async () => {} }],
      { serviceCode: "myservice", connection: conn },
    );
    expect(subsOpts.find((s) => !s.subject.startsWith("pin."))).toEqual({ subject: "x.y", opts: { queue: "myservice" } });
  });

  it("queue: null is explicit broadcast (no queue group)", async () => {
    const { conn, subsOpts } = fakeConnection([]);
    await makeNatsRoutes(
      [{ subject: "x.y", queue: null, permissions: ["test.do"], handler: async () => {} }],
      { serviceCode: "myservice", connection: conn },
    );
    expect(subsOpts.find((s) => !s.subject.startsWith("pin."))?.opts).toBeUndefined();
  });

  it("calls handler for authenticated+authorized messages only", async () => {
    const spy = vi.fn();
    const denied = await fakeMsg({ n: 1 }, { auth: false });
    const allowed = await fakeMsg({ n: 2 });
    const { conn } = fakeConnection([denied, allowed]);
    await makeNatsRoutes(
      [{ subject: "x.y", permissions: ["test.do"], handler: async ({ request }) => spy(request) }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).toHaveBeenCalledTimes(1);
    // extJsonParse is BigInt-safe — integers arrive as bigint
    expect(spy).toHaveBeenCalledWith({ n: 2n });
  });

  it("drops messages failing RBAC", async () => {
    const spy = vi.fn();
    const msg = await fakeMsg({ n: 1 }); // USER has only test.do
    const { conn } = fakeConnection([msg]);
    await makeNatsRoutes(
      [{ subject: "x.y", permissions: ["admin.only"], handler: async () => spy() }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("makeNatsRequestRoute (correlation reply)", async () => {
  it("responds on msg.reply with the handler result", async () => {
    const msg = await fakeMsg({ q: "ping" }, { reply: "_INBOX.1" }) as Msg & { _responses: Uint8Array[] };
    const { conn } = fakeConnection([msg]);
    await makeNatsRequestRoute(
      [{ subject: "svc.get", permissions: ["test.do"], handler: async ({ request }) => ({ pong: request }) }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(msg._responses).toHaveLength(1);
    expect((await openResponse(msg._responses[0])).payload).toEqual({ pong: { q: "ping" } });
  });

  it("replies with an error envelope on RBAC denial", async () => {
    const msg = await fakeMsg({}, { reply: "_INBOX.2" }) as Msg & { _responses: Uint8Array[] };
    const { conn } = fakeConnection([msg]);
    await makeNatsRequestRoute(
      [{ subject: "svc.get", permissions: ["admin.only"], handler: async () => ({}) }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));
    const res = (await openResponse(msg._responses[0])).payload as { error: { code: string } };
    expect(res.error.code).toBe("RBAC_PERMISSION_DENIED");
  });

  it("decrypts requests before auth and encrypts the correlation reply", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    const allAuthHeaders = buildNatsAuthHeaders(USER, CFG);
    const sensitiveHeaders = Object.fromEntries(
      Object.entries(allAuthHeaders).filter(([name]) => name.toLowerCase().startsWith("x-user-")),
    );
    const outer = natsHeaders();
    for (const [name, value] of Object.entries(allAuthHeaders)) {
      if (!name.toLowerCase().startsWith("x-user-")) outer.set(name, value);
    }
    const responses: Uint8Array[] = [];
    const msg = {
      data: new TextEncoder().encode(await sealEnvelope(current!.key, current!.generation, { q: "ping" }, sensitiveHeaders)),
      headers: outer,
      reply: "_INBOX.encrypted",
      respond: (d?: Uint8Array) => { if (d) responses.push(d); return true; },
      subject: "svc.get",
      sid: 0,
    } as unknown as Msg;
    const { conn } = fakeConnection([msg]);
    const spy = vi.fn();

    await makeNatsRequestRoute(
      [{
        subject: "svc.get",
        permissions: ["test.do"],
        handler: async ({ user, request }) => {
          spy(user?.id, request);
          return { pong: "reply-secret" };
        },
      }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(spy).toHaveBeenCalledWith("u-1", { q: "ping" });
    expect(responses).toHaveLength(1);
    const wireText = new TextDecoder().decode(responses[0]);
    expect(wireText).not.toContain("reply-secret");
    const parsed = extJsonParse(wireText);
    expect(isEnvelope(parsed)).toBe(true);
    const opened = await openEnvelope(parsed as never, (generation) => provider.keyForGeneration(generation));
    expect(opened.payload).toEqual({ pong: "reply-secret" });
  });
});

describe("payload_schema contract ({schema, parse})", async () => {
  const contract = {
    schema: {
      type: "object",
      required: ["to"],
      properties: { to: { type: "string", format: "email" } },
      additionalProperties: false,
    },
    parse: (raw: unknown) => {
      const o = raw as { to?: unknown };
      if (typeof o?.to !== "string" || !o.to.includes("@")) {
        throw new Error("to: invalid email address");
      }
      return { to: o.to as string };
    },
  };

  it("runs parse on every message — invalid payload gets VALIDATION_ERROR, handler never runs", async () => {
    const spy = vi.fn();
    const msg = await fakeMsg({ to: "not-an-email" }, { reply: "_INBOX.3" }) as Msg & { _responses: Uint8Array[] };
    const { conn } = fakeConnection([msg]);
    await makeNatsRequestRoute(
      [{ subject: "svc.send", permissions: ["test.do"], payload_schema: contract, handler: async () => { spy(); return {}; } }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).not.toHaveBeenCalled();
    const res = (await openResponse(msg._responses[0])).payload as { error: { code: string } };
    expect(res.error.code).toBe("VALIDATION_ERROR");
  });

  it("handler receives the PARSED value; a further validate() runs after the contract", async () => {
    const spy = vi.fn();
    const good = await fakeMsg({ to: "a@b.c", dropped: 1 }, { reply: "_INBOX.4" });
    const { conn } = fakeConnection([good]);
    await makeNatsRequestRoute<{ to: string }>(
      [{
        subject: "svc.send",
        permissions: ["test.do"],
        payload_schema: contract,
        validate: (parsed) => ({ ...parsed, to: parsed.to.toUpperCase() }),
        handler: async ({ request }) => { spy(request); return { ok: true }; },
      }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).toHaveBeenCalledWith({ to: "A@B.C" });
  });

  it("pub routes drop invalid payloads (warn, no handler)", async () => {
    const spy = vi.fn();
    const bad = await fakeMsg({ to: "nope" });
    const ok = await fakeMsg({ to: "a@b.c" });
    const { conn } = fakeConnection([bad, ok]);
    await makeNatsRoutes(
      [{ subject: "x.y", permissions: ["test.do"], payload_schema: contract, handler: async ({ request }) => spy(request) }],
      { serviceCode: "svc", connection: conn },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ to: "a@b.c" });
  });
});

describe("callNats", () => {
  it("publishes with a private reply inbox and resolves with the response", async () => {
    // fake conn: when the request lands on "svc.get", deliver a reply on the inbox
    let inboxSub: ((msg: Msg) => void) | null = null;
    let publishedReply: string | undefined;
    const conn = {
      subscribe(subject: string): Subscription {
        let nextMsg: Msg | null = null;
        let waiter: ((m: Msg) => void) | null = null;
        if (subject.startsWith("_INBOX")) {
          inboxSub = (m) => (waiter ? waiter(m) : (nextMsg = m));
        }
        return {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const m = nextMsg ?? (await new Promise<Msg>((r) => (waiter = r)));
              nextMsg = null;
              waiter = null;
              yield m;
            }
          },
          unsubscribe: () => {},
        } as unknown as Subscription;
      },
      publish(_subject: string, _data: Uint8Array, opts?: { reply?: string }) {
        publishedReply = opts?.reply;
        // responder replies on the inbox
        setTimeout(async () => {
          inboxSub?.({
            data: new TextEncoder().encode(await sealEnvelope(TEST_KEY, TEST_GENERATION, { ok: true }, {})),
            headers: natsHeaders(),
            reply: "",
          } as Msg);
        }, 0);
      },
    } as unknown as NatsConnection;

    const res = await callNats<{ ok: boolean }>("svc.get", { q: 1 }, { connection: conn });
    expect(res).toEqual({ ok: true });
    expect(publishedReply).toMatch(/^_INBOX/);
  });

  it("rejects on responder error envelope", async () => {
    const errMsg = new TextEncoder().encode(await sealEnvelope(TEST_KEY, TEST_GENERATION, { error: { code: "RBAC_PERMISSION_DENIED", message: "nope" } }, {}));
    const conn = {
      subscribe: (_s: string, _o?: unknown) => ({
        [Symbol.asyncIterator]() {
          let done = false;
          return {
            next: async () => done ? { done: true, value: undefined } : (done = true, { done: false, value: { data: errMsg, headers: natsHeaders(), reply: "" } as Msg }),
          };
        },
        unsubscribe: () => {},
      }) as unknown as Subscription,
      publish: () => {},
    } as unknown as NatsConnection;
    await expect(callNats("svc.get", {}, { connection: conn })).rejects.toThrow("RBAC_PERMISSION_DENIED");
  });

  it("rejects with a speaking error on the no-responder fast-fail (status 503)", async () => {
    // The server answers a request with no subscriber as a headers-only
    // empty reply carrying status code 503 — the classic boot-race shape.
    const noResponderHeaders = natsHeaders(503, "No Responders");
    const conn = {
      subscribe: (_s: string, _o?: unknown) => ({
        [Symbol.asyncIterator]() {
          let done = false;
          return {
            next: async () => done ? { done: true, value: undefined } : (done = true, { done: false, value: { data: new Uint8Array(0), headers: noResponderHeaders, reply: "" } as Msg }),
          };
        },
        unsubscribe: () => {},
      }) as unknown as Subscription,
      publish: () => {},
    } as unknown as NatsConnection;
    await expect(callNats("jobs.ctl.triggers.materialize", {}, { connection: conn })).rejects.toThrow(
      "no responders for jobs.ctl.triggers.materialize",
    );
  });

  it("seals the outbound request, keeps routing headers outside, and opens the sealed reply", async () => {
    const provider = await readyProvider();
    setMessageKeyProvider(provider);
    const current = provider.currentKey();
    expect(current).not.toBeNull();
    let inboxResolve: ((msg: Msg) => void) | null = null;
    const inboxMessage = new Promise<Msg>((resolve) => { inboxResolve = resolve; });
    const published: { data: Uint8Array; headers?: import("@nats-io/transport-node").MsgHdrs }[] = [];
    const conn = {
      subscribe: (_s: string, _o?: unknown) => ({
        [Symbol.asyncIterator]() {
          let done = false;
          return {
            next: async () => {
              if (done) return { done: true, value: undefined };
              done = true;
              return { done: false, value: await inboxMessage };
            },
          };
        },
        unsubscribe: () => {},
      }) as unknown as Subscription,
      publish: (_subject: string, data: Uint8Array, opts?: { headers?: import("@nats-io/transport-node").MsgHdrs }) => {
        published.push({ data, headers: opts?.headers });
        setTimeout(async () => {
          inboxResolve?.({
            data: new TextEncoder().encode(await sealEnvelope(current!.key, current!.generation, { ok: true, reply_secret: "reply-secret" }, {})),
            headers: natsHeaders(),
            reply: "",
          } as Msg);
        }, 0);
      },
    } as unknown as NatsConnection;

    const res = await callNats<{ ok: boolean; reply_secret: string }>(
      "svc.get",
      { q: "request-secret" },
      { connection: conn, headers: { "x-user-id": "u-1", "x-job-run-id": "run-reqrep" } },
    );

    expect(res).toEqual({ ok: true, reply_secret: "reply-secret" });
    expect(published).toHaveLength(1);
    const requestWire = new TextDecoder().decode(published[0].data);
    expect(requestWire).not.toContain("request-secret");
    expect(requestWire).not.toContain("u-1");
    expect(published[0].headers?.get("x-user-id")).toBe("");
    expect(published[0].headers?.get("x-job-run-id")).toBe("run-reqrep");
    const parsed = extJsonParse(requestWire);
    expect(isEnvelope(parsed)).toBe(true);
    const opened = await openEnvelope(parsed as never, (generation) => provider.keyForGeneration(generation));
    expect(opened.payload).toEqual({ q: "request-secret" });
    expect(opened.headers["x-user-id"]).toBe("u-1");
  });
});
