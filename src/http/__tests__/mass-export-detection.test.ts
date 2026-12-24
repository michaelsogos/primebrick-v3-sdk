/**
 * mass-export-detection — the counting-wrap contract (R-D10 ratified):
 *
 *  - rows flow through the wrapper UNCHANGED (transparent, order-preserving);
 *  - a completed export STRICTLY above the threshold fires exactly one
 *    MASS_EXPORT report onto `bedivere.anomaly.report` with truthful
 *    dimensional evidence (final count, entity, file_type, filter field
 *    names — never values);
 *  - at-or-under threshold, stream errors and missing config produce NO
 *    report — and never any failure into the export path;
 *  - the publish is fire-and-forget: even a rejecting publish leaves the
 *    stream byte-identical (never-block ratification).
 */
import { describe, it, expect, beforeEach, mock } from "bun:test";

const h = (() => ({
  published: [] as Array<{ subject: string; data: unknown }>,
  publishImpl: async (subject: string, data: unknown): Promise<number> => {
    h.published.push({ subject, data });
    return 1;
  },
  reset() {
    h.published.length = 0;
    h.publishImpl = async (subject: string, data: unknown): Promise<number> => {
      h.published.push({ subject, data });
      return 1;
    };
  },
}))();

mock.module("../../nats/nats-client.js", () => ({
  NatsClient: { publish: (subject: string, data: unknown) => h.publishImpl(subject, data) },
}));
mock.module("../../service/service-identity.js", () => ({ currentServiceCode: () => "testsvc" }));
mock.module("../../lifecycle/logger.js", () => ({
  logger: { done: () => {}, warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
}));

import { withMassExportDetection, filterKeysOf, ANOMALY_REPORT_SUBJECT } from "../mass-export-detection.js";
import { setSharedConfig } from "../../config/shared-config.js";

function rowStream(rows: number): AsyncIterable<Record<string, unknown>> {
  return (async function* () {
    for (let i = 0; i < rows; i++) yield { n: i, label: `row-${i}` };
  })();
}

async function drain(stream: AsyncIterable<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for await (const row of stream) out.push(row);
  return out;
}

const CTX = {
  entityName: "customer",
  fileType: "csv",
  actor: "user-uuid-1",
  ip: "10.0.0.1",
  filterKeys: ["status"],
};

beforeEach(() => {
  h.reset();
  setSharedConfig({ security_mass_export_threshold: 250 });
});

describe("withMassExportDetection", () => {
  it("rows flow through unchanged — transparency is byte-level", async () => {
    const rows = await drain(withMassExportDetection(rowStream(300), CTX));
    expect(rows.length).toBe(300);
    expect(rows[0]).toEqual({ n: 0, label: "row-0" });
    expect(rows[299]).toEqual({ n: 299, label: "row-299" });
  });

  it("completed export strictly above threshold fires exactly one MASS_EXPORT report", async () => {
    await drain(withMassExportDetection(rowStream(251), CTX));
    // fire-and-forget: let the detached publish land
    await new Promise((r) => setTimeout(r, 20));
    expect(h.published.length).toBe(1);
    const { subject, data } = h.published[0]!;
    expect(subject).toBe(ANOMALY_REPORT_SUBJECT);
    const report = data as Record<string, unknown>;
    expect(report.anomaly_type).toBe("MASS_EXPORT");
    expect(report.service_code).toBe("testsvc");
    expect(report.actor).toBe("user-uuid-1");
    expect(report.ip).toBe("10.0.0.1");
    expect(report.subject).toBe("customer");
    expect(typeof report.detected_at).toBe("string");
    const evidence = report.evidence as Record<string, unknown>;
    expect(evidence.entity).toBe("customer");
    expect(evidence.rows_exported).toBe(251);
    expect(evidence.file_type).toBe("csv");
    expect(evidence.filter_keys).toEqual(["status"]);
    expect(evidence.threshold).toBe(250);
    expect(typeof evidence.duration_ms).toBe("number");
  });

  it("threshold arriving as bigint (ext-json wire truth) still detects — boundary converts", async () => {
    // Ratified 2026-12-24 boundary doctrine: integers crossing the fabric
    // arrive as bigint. The SharedConfig plane is such a boundary — the
    // detector must convert with Number(), never reject the type.
    setSharedConfig({ security_mass_export_threshold: 250n as unknown as number });
    await drain(withMassExportDetection(rowStream(251), CTX));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.published.length).toBe(1);
    const report = h.published[0]!.data as Record<string, unknown>;
    expect((report.evidence as Record<string, unknown>).threshold).toBe(250);
  });

  it("exactly at threshold → NO report (strictly-greater semantics)", async () => {
    await drain(withMassExportDetection(rowStream(250), CTX));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.published.length).toBe(0);
  });

  it("under threshold → NO report", async () => {
    await drain(withMassExportDetection(rowStream(18), CTX));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.published.length).toBe(0);
  });

  it("stream error mid-way → error propagates to the consumer, NO report", async () => {
    async function* failing() {
      yield { n: 0 };
      for (let i = 1; i < 300; i++) yield { n: i };
      throw new Error("db connection lost");
    }
    let caught: unknown = null;
    try {
      await drain(withMassExportDetection(failing(), CTX));
    } catch (e) {
      caught = e;
    }
    expect((caught as Error)?.message).toBe("db connection lost");
    await new Promise((r) => setTimeout(r, 20));
    expect(h.published.length).toBe(0);
  });

  it("missing threshold config → detection inactive, inner stream returned as-is", async () => {
    setSharedConfig({});
    const inner = rowStream(500);
    const wrapped = withMassExportDetection(inner, CTX);
    expect(wrapped).toBe(inner);
    await drain(wrapped);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.published.length).toBe(0);
  });

  it("a rejecting publish never breaks the stream — rows complete identically", async () => {
    h.publishImpl = async () => {
      throw new Error("nats down");
    };
    const rows = await drain(withMassExportDetection(rowStream(300), CTX));
    expect(rows.length).toBe(300);
  });

  it("threshold honours live config — a lower installation threshold fires earlier", async () => {
    setSharedConfig({ security_mass_export_threshold: 10 });
    await drain(withMassExportDetection(rowStream(11), CTX));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.published.length).toBe(1);
  });
});

describe("filterKeysOf", () => {
  it("extracts field names only — values never ride evidence", () => {
    const keys = filterKeysOf({
      filters: [
        { field: "status", op: "=", value: "INACTIVE" },
        { field: "code", op: "like", value: "ABC123" },
      ],
    });
    expect(keys).toEqual(["status", "code"]);
  });

  it("non-array or absent filters → empty", () => {
    expect(filterKeysOf({})).toEqual([]);
    expect(filterKeysOf({ filters: "nope" })).toEqual([]);
  });
});
