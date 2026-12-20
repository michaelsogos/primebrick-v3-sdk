/**
 * fs-bun empirical proofs — real temp-tree operations, no mocks.
 * NOTE: bun-only by doctrine (R.26 option A) — these tests require the bun
 * runtime harness; under vitest-node they fail by construction, which is
 * exactly the harness-migration forcing function the lane already measured.
 */
import { afterAll, describe, expect, it } from "vitest";
import { dirExists, fileExists, listFilesRecursive, makeTempDir, mtimeMs, readDir, readTextFile, removeTree, writeTextFile } from "../fs-bun.js";

const ROOT = `${process.cwd()}/.tmp-fs-bun-test`;

describe("fs-bun primitives", () => {
  it("writeTextFile creates parents and roundtrips", async () => {
    await writeTextFile(`${ROOT}/deep/nested/a.txt`, "hello");
    expect(await readTextFile(`${ROOT}/deep/nested/a.txt`)).toBe("hello");
    expect(await fileExists(`${ROOT}/deep/nested/a.txt`)).toBe(true);
  });
  it("fileExists is false for directories; dirExists discriminates", async () => {
    expect(await fileExists(`${ROOT}/deep`)).toBe(false);
    expect(await dirExists(`${ROOT}/deep`)).toBe(true);
    expect(await dirExists(`${ROOT}/nope`)).toBe(false);
  });
  it("readDir lists entries with type discrimination", async () => {
    const entries = await readDir(`${ROOT}/deep`);
    const nested = entries.find((e) => e.name === "nested");
    expect(nested?.isDirectory).toBe(true);
    expect(entries.some((e) => e.name === "nested" && !e.isDirectory)).toBe(false);
  });
  it("listFilesRecursive walks the tree", async () => {
    const files = await listFilesRecursive(ROOT);
    expect(files.some((f) => f.endsWith("deep/nested/a.txt"))).toBe(true);
  });
  it("mtimeMs is a number for files, null for absent paths", async () => {
    expect(await mtimeMs(`${ROOT}/deep/nested/a.txt`)).toBeGreaterThan(0);
    expect(await mtimeMs(`${ROOT}/absent.txt`)).toBeNull();
  });
  it("makeTempDir materializes a writable directory, removeTree cleans it", async () => {
    const tmp = await makeTempDir(ROOT, "probe-");
    expect(await dirExists(tmp)).toBe(true);
    await removeTree(tmp);
    expect(await dirExists(tmp)).toBe(false);
  });
  afterAll(async () => {
    await removeTree(ROOT);
  });
});
