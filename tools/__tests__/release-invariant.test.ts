/**
 * verify-release-invariant E2E — the server-side content enforcement script.
 *
 * The end user is the release operator watching a tag push on GitHub: a
 * drifted tag (tag X.Y.Z over a package.json at another version) must make
 * the tag-triggered workflow FAIL before any publish step runs — never
 * reaching npm/docker registries, leaving a public red X on the tag.
 *
 * The script is invoked by CI with GITHUB_REF_NAME=<tag> in the repo root:
 *   - single-package repos: root package.json carries the version
 *   - monorepo containers (no root version, e.g. us): the FIRST service
 *     package.json in alphabetical order is the sentinel — the same
 *     discovery convention as scripts/version-sync.mjs, and all services
 *     are version-synced identical by construction
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(SDK_ROOT, "scripts", "verify-release-invariant.mjs");

function fixture(files: Record<string, object>): string {
  const dir = mkdtempSync(join(tmpdir(), "invariant-e2e-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(content, null, 2) + "\n");
  }
  return dir;
}

function run(dir: string, tag: string | undefined) {
  const env = { ...process.env };
  delete env.GITHUB_REF_NAME;
  delete env.GITHUB_REF;
  if (tag !== undefined) env.GITHUB_REF_NAME = tag;
  const r = spawnSync("node", [SCRIPT], { cwd: dir, encoding: "utf8", env });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("verify-release-invariant — the publish gate", () => {
  it("passes when the tag matches package.json — the publish proceeds", () => {
    const dir = fixture({ "package.json": { name: "x", version: "1.0.1" } });
    try {
      const r = run(dir, "1.0.1");
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails loud when the tag drifts from package.json — naming both versions", () => {
    const dir = fixture({ "package.json": { name: "x", version: "1.0.0" } });
    try {
      const r = run(dir, "1.0.1");
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/1\.0\.1/);
      expect(r.out).toMatch(/1\.0\.0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("monorepo: discovers the sentinel service package.json and passes when aligned", () => {
    const dir = fixture({
      "package.json": { name: "root-container" },
      [join("crm", "package.json")]: { name: "primebrick-crm", version: "2.0.1" },
      [join("ai", "package.json")]: { name: "primebrick-ai", version: "2.0.1" },
    });
    try {
      const r = run(dir, "2.0.1");
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("monorepo: fails when the sentinel drifts from the tag", () => {
    const dir = fixture({
      "package.json": { name: "root-container" },
      [join("crm", "package.json")]: { name: "primebrick-crm", version: "2.0.0" },
    });
    try {
      const r = run(dir, "2.0.1");
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/2\.0\.0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on a v-prefixed tag context — malformed refs never pass", () => {
    const dir = fixture({ "package.json": { name: "x", version: "1.0.0" } });
    try {
      const r = run(dir, "v1.0.0");
      expect(r.code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the tag context is missing entirely", () => {
    const dir = fixture({ "package.json": { name: "x", version: "1.0.0" } });
    try {
      const r = run(dir, undefined);
      expect(r.code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
