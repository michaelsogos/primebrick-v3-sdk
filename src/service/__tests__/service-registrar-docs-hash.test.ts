/**
 * ServiceRegistrar docs_pack_hash emission — the wire contract (R.52).
 *
 * End-user result under test: a brick whose docs pack exists declares the
 * pack's content hash in every registration frame; a brick without a pack
 * declares NOTHING — the AI never even tries to pull what was never
 * declared, which is what makes the 404 noise class impossible by
 * construction.
 */
import { describe, it, expect, vi, beforeEach, mock } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceRegistrar } from "../service-registrar.js";
import { SERVICE_SUBJECTS } from "../service-lifecycle-subjects.js";
import { computeDocsPackHash } from "../../docs-pack/pack-hash.js";

import { extJsonParse, extJsonStringify } from "../../json/ext-json.js";
import { sealEnvelope, openEnvelope } from "../../nats/message-envelope.js";
import { MessageKeyProvider, setMessageKeyProvider, deriveMessageKey, MESSAGE_KEY_PART_A } from "../../nats/message-key-provider.js";

let activeNatsMock: {
  subscribe: (...args: never[]) => unknown;
  getConnection: (...args: never[]) => unknown;
  publishEphemeralLossy: (...args: never[]) => unknown;
  isConnected: () => boolean;
} | null = null;
mock.module("../../nats/nats-client.js", () => ({
  NatsClient: {
    subscribe: (...args: never[]) => activeNatsMock?.subscribe(...args),
    getConnection: (...args: never[]) => activeNatsMock?.getConnection(...args),
    publishEphemeralLossy: (...args: never[]) => activeNatsMock?.publishEphemeralLossy(...args),
    isConnected: () => activeNatsMock?.isConnected() ?? false,
  },
}));

const REG_TEST_GENERATION = 7;
const REG_TEST_KEY = await deriveMessageKey(MESSAGE_KEY_PART_A, "test-partb-material", REG_TEST_GENERATION);
async function wireRegProvider(): Promise<void> {
  const provider = new MessageKeyProvider(async () => ({ generation: REG_TEST_GENERATION, generations: { "7": "test-partb-material" } }));
  await provider.refresh();
  setMessageKeyProvider(provider);
}

function makeNatsMock(replyBatches: unknown[][] = [[{ registered: true }]]) {
  const conn = {
    publish: vi.fn(),
    subscribe: vi.fn((_inbox: string, _opts?: unknown) => {
      const msgs = replyBatches.shift() ?? [];
      return {
        unsubscribe: vi.fn(),
        [Symbol.asyncIterator]: async function* () {
          for (const r of msgs) {
            const sealed = await sealEnvelope(REG_TEST_KEY, REG_TEST_GENERATION, r, {});
            yield { data: new TextEncoder().encode(sealed) };
          }
          await new Promise(() => {});
        },
      };
    }),
  };
  return {
    publishEphemeralLossy: vi.fn(async () => {}),
    conn,
    getConnection: vi.fn(async () => conn),
    subscribe: vi.fn(async () => {}),
    isConnected: vi.fn(() => true),
  };
}

const baseConfig = {
  serviceCode: "emailsender",
  baseUrl: "http://localhost:8081",
  endpoints: { send: "/send" },
};

function makePackDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pb-reghash-"));
  writeFileSync(
    join(dir, "manifest.json"),
    extJsonStringify({
      schema: 1,
      repo: "emailsender",
      generated_at: new Date().toISOString(),
      files: [{ path: "dev-guide/index.mdx", sha256: "a".repeat(64), bytes: 100 }],
    }),
  );
  return dir;
}

async function publishedPayload(nats: ReturnType<typeof makeNatsMock>): Promise<Record<string, unknown>> {
  const raw = nats.conn.publish.mock.calls[0][1];
  return (await openEnvelope(extJsonParse(new TextDecoder().decode(raw as Uint8Array)) as never, (g) => (g === REG_TEST_GENERATION ? REG_TEST_KEY : null))).payload as Record<string, unknown>;
}

describe("ServiceRegistrar — docs_pack_hash emission", () => {
  let nats: ReturnType<typeof makeNatsMock>;

  beforeEach(async () => {
    await wireRegProvider();
    nats = makeNatsMock();
    activeNatsMock = nats as never;
  });

  it("declares the pack content hash when the docs pack exists", async () => {
    const packDir = makePackDir();
    try {
      const registrar = new ServiceRegistrar(nats as any, { ...baseConfig, docsPackDir: packDir });
      await registrar.register();
      const payload = await publishedPayload(nats);
      expect(payload.docs_pack_hash).toBe(await computeDocsPackHash(packDir));
      expect(typeof payload.docs_pack_hash).toBe("string");
    } finally {
      rmSync(packDir, { recursive: true, force: true });
    }
  });

  it("declares NOTHING when the pack is absent — the never-pull-what-is-not-declared contract", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "pb-reghash-empty-"));
    try {
      const registrar = new ServiceRegistrar(nats as any, { ...baseConfig, docsPackDir: emptyDir });
      await registrar.register();
      const payload = await publishedPayload(nats);
      expect("docs_pack_hash" in payload).toBe(false);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("declares NOTHING when no docsPackDir is configured at all", async () => {
    const registrar = new ServiceRegistrar(nats as any, baseConfig);
    await registrar.register();
    const payload = await publishedPayload(nats);
    expect("docs_pack_hash" in payload).toBe(false);
  });

  it("the hash is identical on every re-registration — immutable per process by construction", async () => {
    const packDir = makePackDir();
    nats = makeNatsMock([[{ registered: true }], [{ registered: true }]]);
    activeNatsMock = nats as never;
    try {
      const registrar = new ServiceRegistrar(nats as any, { ...baseConfig, docsPackDir: packDir });
      await registrar.register();
      const first = (await publishedPayload(nats)).docs_pack_hash;
      // second publish (the re-registration path uses the same builder)
      await registrar.register();
      const raw = nats.conn.publish.mock.calls[1][1];
      const second = (await openEnvelope(extJsonParse(new TextDecoder().decode(raw as Uint8Array)) as never, (g) => (g === REG_TEST_GENERATION ? REG_TEST_KEY : null))).payload as Record<string, unknown>;
      expect(second.docs_pack_hash).toBe(first);
    } finally {
      rmSync(packDir, { recursive: true, force: true });
    }
  });
});
