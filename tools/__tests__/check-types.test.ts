/**
 * check-types.ts E2E — the uniform typecheck door for CI and humans.
 *
 * The end-user results this tool must produce:
 *
 *   - single-package repo, clean types: exit 0, output says the repo typechecks
 *   - single-package repo with a type error: exit nonzero, the output names
 *     the failing file — this is what makes a drifted push red in CI
 *   - monorepo container (no root package.json): every service subdir is
 *     typechecked; a failure in ANY service fails the whole run and names it
 *   - a repo whose package.json declares "check:types" uses THAT script —
 *     per-repo implementations (svelte-check etc.) behind one uniform interface
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOOL = join(SDK_ROOT, "tools", "check-types.ts");

const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true } });

function makeRepo(layout: "single-clean" | "single-broken" | "monorepo-one-broken" | "single-custom-script"): string {
  const dir = mkdtempSync(join(tmpdir(), "check-types-"));
  const tscPkg = { name: "fixture", version: "1.0.0", scripts: { build: "tsc" } };

  if (layout === "monorepo-one-broken") {
    for (const svc of ["alpha", "beta"]) {
      mkdirSync(join(dir, svc), { recursive: true });
      writeFileSync(join(dir, svc, "package.json"), JSON.stringify(tscPkg, null, 2));
      writeFileSync(join(dir, svc, "tsconfig.json"), TSCONFIG);
      writeFileSync(
        join(dir, svc, "index.ts"),
        svc === "beta" ? 'const x: number = "not a number";\nexport { x };\n' : "export const ok = 1;\n",
      );
    }
    return dir;
  }

  const pkg = layout === "single-custom-script" ? { ...tscPkg, scripts: { "check:types": "node marker.mjs" } } : tscPkg;
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(join(dir, "tsconfig.json"), TSCONFIG);
  if (layout === "single-custom-script") writeFileSync(join(dir, "marker.mjs"), 'console.log("custom check:types ran");\n');
  writeFileSync(
    join(dir, "index.ts"),
    layout === "single-broken" ? 'const x: number = "not a number";\nexport { x };\n' : "export const ok = 1;\n",
  );
  return dir;
}

function run(cwd: string): { code: number | null; out: string } {
  const r = spawnSync("bun", [TOOL], { cwd, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("check-types — the uniform typecheck door", () => {
  it("single-package clean: exit 0", () => {
    const dir = makeRepo("single-clean");
    try {
      const r = run(dir);
      expect(r.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("single-package broken: exit nonzero and the output names the failing file", () => {
    const dir = makeRepo("single-broken");
    try {
      const r = run(dir);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("index.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("monorepo: a type error in ANY service fails the run and names the service", () => {
    const dir = makeRepo("monorepo-one-broken");
    try {
      const r = run(dir);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("beta");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a declared check:types script wins over the default tsc — per-repo implementations behind one door", () => {
    const dir = makeRepo("single-custom-script");
    try {
      const r = run(dir);
      expect(r.code).toBe(0);
      expect(r.out).toContain("custom check:types ran");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
