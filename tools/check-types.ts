#!/usr/bin/env bun
/**
 * check-types — the uniform typecheck door for every repo, CI and humans.
 *
 * Why it exists (receipts in ai-plans/enforcement-typecheck-and-wait-budget.md):
 * typechecking never ran on develop push anywhere — dependency-driven type
 * drift entered invisibly (be broken for days, caught only by the release
 * chain's build gate). This tool gives CI ONE command that works in every
 * repo shape:
 *
 *   - single-package repo: run its "check:types" script if declared
 *     (per-repo implementations like svelte-check live behind this door),
 *     otherwise `tsc --noEmit` via the repo's own typescript when installed,
 *     falling back to the sdk's typescript (fixtures, bare checkouts)
 *   - monorepo container (no root package.json): every direct subdirectory
 *     carrying one is a service — same discovery as version-sync.mjs;
 *     a failure in ANY service fails the run and names it
 *
 * Usage: bun tools/check-types.ts [path]   (defaults to cwd)
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function sh(cmd: string, args: string[], cwd: string): { code: number; out: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", shell: true, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** tsc binary resolution: the target repo's own typescript wins; the sdk's is
 *  the fallback so bare checkouts and fixtures still typecheck. */
function tscArgs(cwd: string): { cmd: string; args: string[] } {
  const local = join(cwd, "node_modules", "typescript", "bin", "tsc");
  if (existsSync(local)) return { cmd: "node", args: [local, "--noEmit"] };
  const sdk = join(SDK_ROOT, "node_modules", "typescript", "bin", "tsc");
  if (existsSync(sdk)) return { cmd: "node", args: [sdk, "--noEmit"] };
  return { cmd: "npx", args: ["--yes", "typescript", "tsc", "--noEmit"] };
}

function checkPackage(dir: string, label: string): { ok: boolean; out: string } {
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const custom = pkg.scripts?.["check:types"];
  const r = custom ? sh("pnpm", ["run", "check:types"], dir) : (() => {
    const t = tscArgs(dir);
    return sh(t.cmd, [...t.args], dir);
  })();
  if (r.code === 0) {
    if (r.out.trim()) process.stdout.write(r.out);
    console.log(`check-types: ✓ ${label}`);
    return { ok: true, out: r.out };
  }
  console.error(`check-types: ✗ ${label} — type errors:`);
  console.error(r.out.slice(-2000));
  return { ok: false, out: r.out };
}

function main(): number {
  const root = resolve(process.argv[2] ?? process.cwd());
  const rootPkg = join(root, "package.json");

  if (existsSync(rootPkg)) {
    const r = checkPackage(root, rootPkg && JSON.parse(readFileSync(rootPkg, "utf8")).name);
    return r.ok ? 0 : 1;
  }

  // monorepo container — same discovery convention as version-sync.mjs
  const services = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => !n.startsWith(".") && !["node_modules", "scripts", "docs", "temp"].includes(n))
    .filter((n) => existsSync(join(root, n, "package.json")));

  if (services.length === 0) {
    console.error(`check-types: ${root} is neither a package nor a monorepo container`);
    return 1;
  }

  let failed = 0;
  for (const svc of services) {
    const dir = join(root, svc);
    // services without a tsconfig are not typescript packages — skip loudly
    if (!existsSync(join(dir, "tsconfig.json"))) {
      console.log(`check-types: – ${svc} skipped (no tsconfig)`);
      continue;
    }
    if (!checkPackage(dir, svc).ok) failed++;
  }
  if (failed > 0) {
    console.error(`check-types: FAILED — ${failed} service(s) with type errors`);
    return 1;
  }
  console.log(`check-types: ✓ all ${services.length} services typecheck`);
  return 0;
}

process.exit(main());
