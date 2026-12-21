/**
 * docs-pack content hash — the contract of `computeDocsPackHash` (R.52).
 *
 * End-user result under test: the hash a brick declares in its registration
 * frame is CONTENT-ONLY — same docs, same hash, even across rebuilds
 * (generated_at changes every build and must never perturb it); any real
 * content change flips it. This is what lets the AI pull only when
 * something actually changed: a rebuild without doc edits must produce
 * zero re-ingest, a single-character doc edit must produce exactly one.
 */
import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDocsPackHash } from "../pack-hash.js";
import { extJsonStringify } from "../../json/ext-json.js";

function makePack(opts: {
  files?: { path: string; sha256: string; bytes: number }[];
  generatedAt?: string;
  openapi?: string;
} = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "pb-packhash-"));
  const manifest = {
    schema: 1,
    repo: "spec",
    generated_at: opts.generatedAt ?? new Date().toISOString(),
    files: opts.files ?? [
      { path: "dev-guide/index.mdx", sha256: "a".repeat(64), bytes: 100 },
      { path: "dev-guide/setup.mdx", sha256: "b".repeat(64), bytes: 200 },
    ],
    has_openapi: opts.openapi !== undefined || undefined,
  };
  writeFileSync(join(dir, "manifest.json"), extJsonStringify(manifest));
  if (opts.openapi !== undefined) {
    writeFileSync(join(dir, "openapi.json"), opts.openapi);
  }
  return dir;
}

describe("computeDocsPackHash", () => {
  it("returns undefined when the manifest is missing — honest silence for absent packs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-packhash-empty-"));
    try {
      expect(await computeDocsPackHash(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is stable across rebuilds when only generated_at changes — content-only by construction", async () => {
    const a = makePack({ generatedAt: "2026-01-01T00:00:00Z" });
    const b = makePack({ generatedAt: "2026-12-31T23:59:59Z" });
    try {
      const hashA = await computeDocsPackHash(a);
      const hashB = await computeDocsPackHash(b);
      expect(hashA).toBeDefined();
      expect(hashA).toBe(hashB);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("flips when a file content hash changes", async () => {
    const base = makePack();
    const changed = makePack({
      files: [
        { path: "dev-guide/index.mdx", sha256: "c".repeat(64), bytes: 101 },
        { path: "dev-guide/setup.mdx", sha256: "b".repeat(64), bytes: 200 },
      ],
    });
    try {
      expect(await computeDocsPackHash(base)).not.toBe(await computeDocsPackHash(changed));
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(changed, { recursive: true, force: true });
    }
  });

  it("flips when a file is added or removed", async () => {
    const two = makePack();
    const one = makePack({
      files: [{ path: "dev-guide/index.mdx", sha256: "a".repeat(64), bytes: 100 }],
    });
    try {
      expect(await computeDocsPackHash(two)).not.toBe(await computeDocsPackHash(one));
    } finally {
      rmSync(two, { recursive: true, force: true });
      rmSync(one, { recursive: true, force: true });
    }
  });

  it("is independent of the files array ordering — the sort is canonical", async () => {
    const forward = makePack();
    const reversed = makePack({
      files: [
        { path: "dev-guide/setup.mdx", sha256: "b".repeat(64), bytes: 200 },
        { path: "dev-guide/index.mdx", sha256: "a".repeat(64), bytes: 100 },
      ],
    });
    try {
      expect(await computeDocsPackHash(forward)).toBe(await computeDocsPackHash(reversed));
    } finally {
      rmSync(forward, { recursive: true, force: true });
      rmSync(reversed, { recursive: true, force: true });
    }
  });

  it("covers the openapi artifact — an openapi-only change flips the hash", async () => {
    const without = makePack();
    const withA = makePack({ openapi: '{"info":{"version":"1.0.0"}}' });
    const withB = makePack({ openapi: '{"info":{"version":"1.0.1"}}' });
    try {
      expect(await computeDocsPackHash(without)).not.toBe(await computeDocsPackHash(withA));
      expect(await computeDocsPackHash(withA)).not.toBe(await computeDocsPackHash(withB));
    } finally {
      rmSync(without, { recursive: true, force: true });
      rmSync(withA, { recursive: true, force: true });
      rmSync(withB, { recursive: true, force: true });
    }
  });
});
