import { describe, expect, it } from "vitest";
import { joinPath, resolvePath, dirnamePath, basenamePath, extnamePath, relativePath, normalizePath, isAbsolutePath } from "../path-utils.js";

describe("path-utils", () => {
  it("join concatenates and normalizes", () => {
    expect(joinPath("a", "b", "c.txt")).toBe("a/b/c.txt");
    expect(joinPath("/root", "x")).toBe("/root/x");
    expect(joinPath("a/", "/b")).toBe("a/b");
    expect(joinPath("C:/app", "dist", "x.js")).toBe("C:/app/dist/x.js");
  });
  it("dirname strips the last segment", () => {
    expect(dirnamePath("/a/b/c.txt")).toBe("/a/b");
    expect(dirnamePath("/a")).toBe("/");
    expect(dirnamePath("c.txt")).toBe(".");
  });
  it("basename/extname", () => {
    expect(basenamePath("/a/b/c.txt")).toBe("c.txt");
    expect(basenamePath("/a/b/c.txt", ".txt")).toBe("c");
    expect(extnamePath("/a/b/c.txt")).toBe(".txt");
    expect(extnamePath("/a/b/noext")).toBe("");
  });
  it("resolve anchors at cwd for relative input", () => {
    expect(resolvePath("/abs/x")).toBe("/abs/x");
    expect(isAbsolutePath(resolvePath("rel/x"))).toBe(true);
  });
  it("relative computes the walk", () => {
    expect(relativePath("/a/b", "/a/c")).toBe("../c");
    expect(relativePath("/a/b", "/a/b/d")).toBe("d");
  });
  it("normalize handles dot segments", () => {
    expect(normalizePath("/a/./b/../c")).toBe("/a/c");
    expect(isAbsolutePath("C:/x")).toBe(true);
    expect(isAbsolutePath("rel")).toBe(false);
  });
});
