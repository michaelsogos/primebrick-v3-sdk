/**
 * ratchet vacuous-green gate E2E — a file that measured NOTHING (0 pass,
 * 0 fail) is a violation, never a green. The hole existed because skip-
 * guarded live specs legitimately skip when infra is detached — but then
 * the suite verified nothing about them, and counting them green is a lie
 * the operator cannot see. The canonical measure runs with the infra
 * network attached; a vacuous file means the canon was violated (or the
 * file silently died at load) — either way the verification DID NOT HAPPEN
 * and the gate must say so.
 *
 * Contract:
 *   1. report with a 0p/0f file        → exit 1, message names VACUOUS + file
 *   2. report with real passes + skips → exit 0 (partial measurement IS measurement)
 *   3. clean all-measured report       → exit 0
 *   4. regression guard                → unratified red still fails as before
 *
 * Harness: fixture report JSONs in os.tmpdir(), the REAL checker spawned
 * as a subprocess — same fixture pattern as the githooks E2E.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHECKER = join(SDK_ROOT, "tools", "check-test-ratchet.mjs");

function fixture(files: Array<{ file: string; pass: number; fail: number }>) {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-vacuous-"));
  const report = {
    results: files.map((f) => ({ ...f, exit_code: 0, timed_out: false, load_crash: false, ms: 10 })),
    totals: { files: files.length, green: files.length, red: 0, pass: 0, fail: 0 },
  };
  const reportPath = join(dir, "report.json");
  writeFileSync(reportPath, JSON.stringify(report));
  const ratchetPath = join(dir, "ratchet.json");
  writeFileSync(ratchetPath, JSON.stringify({ known_red: [] }));
  return {
    dir,
    run: () => {
      const r = spawnSync("bun", [CHECKER, reportPath, "--ratchet", ratchetPath], { encoding: "utf8" });
      return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("ratchet vacuous-green gate", () => {
  it("fails when a file measured nothing (0p 0f) — the verification did not happen", () => {
    const f = fixture([
      { file: "src/a/real.test.ts", pass: 10, fail: 0 },
      { file: "src/b/live-spec.test.ts", pass: 0, fail: 0 },
    ]);
    try {
      const r = f.run();
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("VACUOUS");
      expect(r.out).toContain("live-spec.test.ts");
    } finally {
      f.cleanup();
    }
  });

  it("passes when a file has real passes even if some tests skipped", () => {
    const f = fixture([
      { file: "src/a/real.test.ts", pass: 10, fail: 0 },
      { file: "src/b/partial.test.ts", pass: 3, fail: 0 },
    ]);
    try {
      const r = f.run();
      expect(r.code, r.out).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("passes on a clean all-measured report", () => {
    const f = fixture([{ file: "src/a/real.test.ts", pass: 42, fail: 0 }]);
    try {
      const r = f.run();
      expect(r.code, r.out).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("regression guard — unratified red still fails as before", () => {
    const f = fixture([{ file: "src/a/broken.test.ts", pass: 2, fail: 3 }]);
    try {
      const r = f.run();
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("UNRATIFIED RED");
    } finally {
      f.cleanup();
    }
  });
});
