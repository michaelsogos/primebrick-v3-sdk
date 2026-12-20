/**
 * SPEC — the migration ratchet enforcement (harness migration H1).
 *
 * END-USER result codified: the migration state of the sdk test suite is
 * machine-verified and can only tighten — a new unratified red file blocks,
 * a repaid debt must leave the manifest, stale entries are violations, and
 * the exact-match state passes. The checker is judged through its real
 * entrypoint on fixture artifacts.
 */
import { describe, expect, test } from "bun:test";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function fixtureReport(results: { file: string; fail: number; load_crash?: boolean }[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "ratchet-r-")), "report.json");
  writeFileSync(
    path,
    JSON.stringify({
      measured_at: new Date().toISOString(),
      totals: { red: results.filter((r) => r.fail > 0 || r.load_crash).length },
      results: results.map((r) => ({ pass: 1, exit_code: 0, timed_out: false, ms: 1, load_crash: false, ...r })),
    }),
  );
  return path;
}

function fixtureRatchet(entries: { file: string; friction: string }[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "ratchet-m-")), "test-ratchet.json");
  writeFileSync(path, JSON.stringify({ known_red: entries }));
  return path;
}

function runChecker(report: string, ratchet: string): { code: number | null; out: string } {
  const r = spawnSync("bun", ["tools/check-test-ratchet.mjs", report, "--ratchet", ratchet], {
    encoding: "utf8",
    timeout: 20000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("ratchet checker — judgment correctness through the real entrypoint", () => {
  test("exact match passes: every red file is ratified, nothing stale", () => {
    const report = fixtureReport([
      { file: "src/a.test.ts", fail: 0 },
      { file: "src/b.test.ts", fail: 2 },
    ]);
    const ratchet = fixtureRatchet([{ file: "src/b.test.ts", friction: "vi.mock" }]);
    const r = runChecker(report, ratchet);
    expect(r.out).toContain("ratchet holds");
    expect(r.code).toBe(0);
  });

  test("unratified red blocks — new friction must be repaired or ratified", () => {
    const report = fixtureReport([{ file: "src/new-red.test.ts", fail: 1 }]);
    const ratchet = fixtureRatchet([]);
    const r = runChecker(report, ratchet);
    expect(r.out).toContain("UNRATIFIED RED");
    expect(r.code).toBe(1);
  });

  test("a repaid debt must leave the manifest — the ratchet only tightens", () => {
    const report = fixtureReport([{ file: "src/fixed.test.ts", fail: 0 }]);
    const ratchet = fixtureRatchet([{ file: "src/fixed.test.ts", friction: "fake-timers" }]);
    const r = runChecker(report, ratchet);
    expect(r.out).toContain("RATCHET SHRINK PENDING");
    expect(r.code).toBe(1);
  });

  test("stale entries are violations — a renamed file is not silent debt", () => {
    const report = fixtureReport([{ file: "src/a.test.ts", fail: 0 }]);
    const ratchet = fixtureRatchet([{ file: "src/renamed-away.test.ts", friction: "ctx.skip" }]);
    const r = runChecker(report, ratchet);
    expect(r.out).toContain("STALE MANIFEST ENTRY");
    expect(r.code).toBe(1);
  });

  test("load crashes count as red — a core dump is never invisible", () => {
    const report = fixtureReport([{ file: "src/crasher.test.ts", fail: 0, load_crash: true }]);
    const ratchet = fixtureRatchet([]);
    const r = runChecker(report, ratchet);
    expect(r.out).toContain("UNRATIFIED RED");
    expect(r.code).toBe(1);
  });
});
