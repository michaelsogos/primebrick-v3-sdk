import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi, mock } from "bun:test";
import { extJsonParse, extJsonStringify } from "../../json/ext-json.js";
import { openEnvelope, sealEnvelope } from "../../nats/message-envelope.js";
import {
  MessageKeyProvider,
  MESSAGE_KEY_PART_A,
  deriveMessageKey,
  setMessageKeyProvider,
} from "../../nats/message-key-provider.js";
import { readLicensingSummary, summarizeLicensingManifest } from "../licensing-summary.js";
import { SERVICE_SUBJECTS } from "../service-lifecycle-subjects.js";
import { ServiceRegistrar } from "../service-registrar.js";

// The static module export is intercepted so per-test reply batches keep
// working regardless of which reach-path the registrar uses (pre-R.50 this
// intercepted the beacon subscription; the mechanism is extinct, the
// interception stays as harness hygiene).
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
  const provider = new MessageKeyProvider(async () => ({
    generation: REG_TEST_GENERATION,
    generations: { "7": "test-partb-material" },
  }));
  await provider.refresh();
  setMessageKeyProvider(provider);
}

function makeNatsMock() {
  const conn = {
    publish: vi.fn(),
    subscribe: vi.fn((_inbox: string, _opts?: unknown) => ({
      unsubscribe: vi.fn(),
      [Symbol.asyncIterator]: async function* () {
        yield {
          data: new TextEncoder().encode(
            await sealEnvelope(REG_TEST_KEY, REG_TEST_GENERATION, { registered: true }, {}),
          ),
        };
        await new Promise(() => {});
      },
    })),
  };
  return {
    publishEphemeralLossy: vi.fn(async () => {}),
    conn,
    getConnection: vi.fn(async () => conn),
    subscribe: vi.fn(async () => {}),
    isConnected: vi.fn(() => true),
  };
}

async function registerPayload(raw: Uint8Array): Promise<Record<string, unknown>> {
  return (await openEnvelope(
    extJsonParse(new TextDecoder().decode(raw)) as never,
    (generation) => (generation === REG_TEST_GENERATION ? REG_TEST_KEY : null),
  )).payload as Record<string, unknown>;
}

const baseConfig = {
  serviceCode: "brickprobe",
  baseUrl: "http://localhost:3999",
  endpoints: { health: "http://localhost:3999/health" },
  partOf: "system",
};

describe("summarizeLicensingManifest — end-user licensing summary", () => {
  it("derives a truthful MIT/compliant summary from a legacy clean-MIT manifest", async () => {
    expect(
      summarizeLicensingManifest({
        artifact: "brick-probe",
        packages: [
          { packageKey: "alpha@1.0.0", obligations: ["notice", "license-text"] },
          { packageKey: "beta@2.0.0", obligations: ["notice", "license-text"] },
        ],
      }),
    ).toEqual({
      self_license: "MIT",
      state: "compliant",
      deps_total: 2,
      deps_violations: 0,
      deps_asserted: 0,
      obligations_count: 2,
    });
  });

  it("marks conditional matrix verdicts as compliant-with-obligations and copies a commercial self-license verbatim", async () => {
    expect(
      summarizeLicensingManifest({
        artifact: "commercial-brick",
        selfLicense: "LicenseRef-Commercial-Acme-1.0",
        packages: [
          {
            packageKey: "mpl-lib@1.0.0",
            policyVerdict: "conditional",
            resolution: "assertion",
            obligations: ["notice", "license-text", "source-direction"],
          },
          {
            packageKey: "mit-lib@1.0.0",
            policyVerdict: "allowed",
            obligations: ["notice", "license-text"],
          },
        ],
      }),
    ).toEqual({
      self_license: "LicenseRef-Commercial-Acme-1.0",
      state: "compliant-with-obligations",
      deps_total: 2,
      deps_violations: 0,
      deps_asserted: 1,
      obligations_count: 2,
    });
  });

  it("marks copyleft obligations beyond the notice/license-text baseline as compliant-with-obligations without needing a policy verdict", async () => {
    expect(
      summarizeLicensingManifest({
        artifact: "legacy-lgpl-brick",
        packages: [
          {
            packageKey: "lgpl-lib@1.0.0",
            obligations: ["notice", "license-text", "relinking-notice"],
          },
        ],
      }),
    ).toMatchObject({
      self_license: "MIT",
      state: "compliant-with-obligations",
      deps_total: 1,
      obligations_count: 1,
    });
  });

  it("copies undeclared verbatim and never invents a self-license", async () => {
    expect(
      summarizeLicensingManifest({
        artifact: "undeclared-brick",
        selfLicenseState: "undeclared",
        selfLicenseDetail: "no license file in brick root",
        packages: [{ packageKey: "alpha@1.0.0", obligations: ["notice", "license-text"] }],
      }),
    ).toEqual({
      state: "undeclared",
      deps_total: 1,
      deps_violations: 0,
      deps_asserted: 0,
      obligations_count: 1,
    });
  });

  it("copies invalid-declaration verbatim and never invents a self-license", async () => {
    expect(
      summarizeLicensingManifest({
        artifact: "invalid-brick",
        selfLicenseState: "invalid-declaration",
        selfLicenseDetail: "mismatch: package.json Apache-2.0 vs LICENSE file MIT",
        packages: [{ packageKey: "alpha@1.0.0", obligations: ["notice", "license-text"] }],
      }),
    ).toEqual({
      state: "invalid-declaration",
      deps_total: 1,
      deps_violations: 0,
      deps_asserted: 0,
      obligations_count: 1,
    });
  });

  it("never emits the future violations state from pack-time evidence", async () => {
    const summary = summarizeLicensingManifest({
      artifact: "gated-brick",
      packages: [{ packageKey: "alpha@1.0.0", policyVerdict: "allowed", obligations: ["notice"] }],
    });
    expect(summary?.state).not.toBe("violations");
    expect(summary?.deps_violations).toBe(0);
  });

  it("rejects non-object or malformed manifest shapes as unreadable evidence", async () => {
    expect(summarizeLicensingManifest(null)).toBeUndefined();
    expect(summarizeLicensingManifest("not-a-manifest")).toBeUndefined();
    expect(summarizeLicensingManifest({ artifact: "broken", packages: "not-an-array" })).toBeUndefined();
    expect(
      summarizeLicensingManifest({ artifact: "broken", selfLicenseState: "garbage", packages: [] }),
    ).toBeUndefined();
    expect(
      summarizeLicensingManifest({
        artifact: "broken",
        packages: [{ packageKey: "bad@1.0.0", policyVerdict: "forbidden" }],
      }),
    ).toBeUndefined();
    expect(
      summarizeLicensingManifest({
        artifact: "broken",
        packages: [{ packageKey: "bad@1.0.0", resolution: "guessed" }],
      }),
    ).toBeUndefined();
    expect(summarizeLicensingManifest({ artifact: "broken", selfLicense: "", packages: [] })).toBeUndefined();
  });
});

describe("readLicensingSummary — boot-time manifest evidence", () => {
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "licensing-summary-"));
    return () => rmSync(dir, { recursive: true, force: true });
  });

  it("returns undefined when licensing-manifest.json is absent", async () => {
    expect(await readLicensingSummary(dir)).toBeUndefined();
  });

  it("returns undefined instead of throwing when licensing-manifest.json is invalid JSON", async () => {
    writeFileSync(join(dir, "licensing-manifest.json"), "{not json", "utf8");
    expect(await readLicensingSummary(dir)).toBeUndefined();
  });

  it("reads a valid manifest from the service cwd as end-user evidence", async () => {
    writeFileSync(
      join(dir, "licensing-manifest.json"),
      extJsonStringify({
        artifact: "brick-probe",
        packages: [{ packageKey: "alpha@1.0.0", obligations: ["notice", "license-text"] }],
      }),
      "utf8",
    );
    expect(await readLicensingSummary(dir)).toEqual({
      self_license: "MIT",
      state: "compliant",
      deps_total: 1,
      deps_violations: 0,
      deps_asserted: 0,
      obligations_count: 1,
    });
  });
});

describe("ServiceRegistrar licensing payload", () => {
  let nats: ReturnType<typeof makeNatsMock>;

  beforeEach(async () => {
    await wireRegProvider();
    nats = makeNatsMock();
    activeNatsMock = nats as never;
  });

  it("includes the exact snake_case licensing summary in service.register when configured", async () => {
    const licensing = {
      self_license: "LicenseRef-Commercial-Acme-1.0",
      state: "compliant-with-obligations",
      deps_total: 2,
      deps_violations: 0,
      deps_asserted: 1,
      obligations_count: 2,
    } as const;
    const registrar = new ServiceRegistrar(nats as never, { ...baseConfig, licensing });
    await registrar.register();
    const payload = await registerPayload(nats.conn.publish.mock.calls[0][1]);
    expect(nats.conn.publish.mock.calls[0][0]).toBe(SERVICE_SUBJECTS.REGISTER);
    expect(payload.licensing).toEqual({
      ...licensing,
      deps_total: 2n,
      deps_violations: 0n,
      deps_asserted: 1n,
      obligations_count: 2n,
    });
  });

  it("omits the licensing key in service.register when no manifest summary exists", async () => {
    const registrar = new ServiceRegistrar(nats as never, baseConfig);
    await registrar.register();
    const payload = await registerPayload(nats.conn.publish.mock.calls[0][1]);
    expect("licensing" in payload).toBe(false);
  });

  it("never repeats licensing on heartbeat — register is the refresh lane", async () => {
    const licensing = {
      self_license: "MIT",
      state: "compliant",
      deps_total: 1,
      deps_violations: 0,
      deps_asserted: 0,
      obligations_count: 1,
    } as const;
    const registrar = new ServiceRegistrar(nats as never, { ...baseConfig, licensing });
    await registrar.sendHeartbeat();
    const payload = nats.publishEphemeralLossy.mock.calls[0][1] as Record<string, unknown>;
    expect(nats.publishEphemeralLossy.mock.calls[0][0]).toBe(SERVICE_SUBJECTS.HEARTBEAT);
    expect("licensing" in payload).toBe(false);
  });
});
