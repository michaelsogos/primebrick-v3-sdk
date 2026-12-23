import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitServiceDocs } from "../emit.js";

// The committed docs/openapi.json artifact is what the public docs site
// steals into its API catalog: emit must write it from the route
// handler's spec, and --check must flag a missing or stale artifact.

const SPEC = {
  openapi: "3.0.3",
  info: { title: "Test Brick", version: "1.0.0" },
  paths: { "/api/v1/entities/widget/list": { get: { tags: ["Widget"] } } },
};

function serviceRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pb-emit-"));
  mkdirSync(join(root, "docs", "dev-guide"), { recursive: true });
  writeFileSync(join(root, "docs", "dev-guide", "index.mdx"), "# Test\n");
  return root;
}

describe("emitServiceDocs openapi artifact", () => {
  it("writes docs/openapi.json from the handler spec", async () => {
    const root = serviceRoot();
    await emitServiceDocs({
      service_root: root,
      service_code: "test",
      spec: SPEC,
      own_schemas: [],
      report: false,
    });
    const artifact = join(root, "docs", "openapi.json");
    expect(existsSync(artifact)).toBe(true);
    expect(JSON.parse(readFileSync(artifact, "utf-8"))).toEqual(SPEC);
  });

  it("check mode flags a missing artifact, then passes once emitted", async () => {
    const root = serviceRoot();
    const missing = await emitServiceDocs({
      service_root: root,
      service_code: "test",
      spec: SPEC,
      own_schemas: [],
      check: true,
      report: false,
    });
    expect(missing.drift).toContain("docs/openapi.json: not committed");

    await emitServiceDocs({
      service_root: root,
      service_code: "test",
      spec: SPEC,
      own_schemas: [],
      report: false,
    });
    const fresh = await emitServiceDocs({
      service_root: root,
      service_code: "test",
      spec: SPEC,
      own_schemas: [],
      check: true,
      report: false,
    });
    expect(fresh.drift).toEqual([]);
  });

  it("check mode flags a stale artifact", async () => {
    const root = serviceRoot();
    await emitServiceDocs({
      service_root: root,
      service_code: "test",
      spec: SPEC,
      own_schemas: [],
      report: false,
    });
    const stale = await emitServiceDocs({
      service_root: root,
      service_code: "test",
      spec: { ...SPEC, info: { title: "Test Brick", version: "2.0.0" } },
      own_schemas: [],
      check: true,
      report: false,
    });
    expect(stale.drift).toContain("docs/openapi.json: content differs");
  });
});
