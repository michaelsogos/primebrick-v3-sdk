/**
 * pre-commit enforcement E2E — the hook physically enforces the ratified
 * gitflow contract (parallel-lanes era, user decision 2026-12-17):
 *
 *   1. main/develop direct commits   → BLOCKED (merge-only bases), merges excepted
 *   2. feature/release/hotfix        → always allowed — parallel lanes are the
 *                                      operating mode; the one-branch block is
 *                                      RETIRED (its premise: a single working
 *                                      tree — worktrees make contamination
 *                                      impossible by construction)
 *   3. any other branch name         → BLOCKED (closed vocabulary)
 *
 * This file replaces one-branch-enforcement.test.ts, which pinned the retired
 * contract — test-rot after a deliberate doctrine change, invisible while the
 * harness could not execute it (CRLF shebang: the hook was a nonexistent
 * interpreter inside Linux containers).
 *
 * Harness: scratch git repos in os.tmpdir(). Scaffold commits use --no-verify
 * explicitly (harness setup, never the tested path); every assertion goes
 * through the REAL hook.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOKS = join(SDK_ROOT, "tools", "githooks");

function sh(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "pre-commit-e2e-"));
  const git = (args: string[]) => sh("git", args, dir);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "fixture@test"]);
  git(["config", "user.name", "fixture"]);
  git(["config", "core.hooksPath", HOOKS]);
  mkdirSync(join(dir, "src"), { recursive: true });
  const commitFile = (name: string, verify = true) => {
    writeFileSync(join(dir, "src", name), `${name} ${Date.now()}\n`);
    git(["add", "."]);
    const args = ["commit", "-q", "-m", `add ${name}`];
    if (!verify) args.push("--no-verify");
    return git(args);
  };
  // Scaffold: baseline on main, develop, all bypassing the hook deliberately.
  commitFile("base.txt", false);
  git(["branch", "develop"]);
  return {
    dir,
    git,
    commitFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("pre-commit merge-only bases", () => {
  it("blocks direct commits on main", () => {
    const r = makeRepo();
    try {
      const res = r.commitFile("a.txt");
      expect(res.code, res.out).toBe(1);
      expect(res.out).toContain("MERGE-ONLY");
    } finally {
      r.cleanup();
    }
  });

  it("blocks direct commits on develop", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "develop"]);
      const res = r.commitFile("a.txt");
      expect(res.code, res.out).toBe(1);
      expect(res.out).toContain("MERGE-ONLY");
    } finally {
      r.cleanup();
    }
  });

  it("allows merge commits on develop (MERGE_HEAD escape)", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "feature/merged-work"]);
      r.commitFile("a.txt");
      r.git(["checkout", "-q", "develop"]);
      // A merge in progress carries MERGE_HEAD — the hook must let the
      // merge commit through: merge-only means merges are the ONLY way in.
      const res = r.git(["merge", "--no-ff", "--no-edit", "feature/merged-work"]);
      expect(res.code, res.out).toBe(0);
    } finally {
      r.cleanup();
    }
  });
});

describe("pre-commit parallel-lanes freedom (retired one-branch block)", () => {
  it("allows commits on the single open work branch", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "feature/solo"]);
      const res = r.commitFile("a.txt");
      expect(res.code, res.out).toBe(0);
    } finally {
      r.cleanup();
    }
  });

  it("allows commits on BOTH work branches while two exist locally", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "feature/first"]);
      expect(r.commitFile("a.txt").code).toBe(0);
      r.git(["checkout", "-q", "-b", "feature/second"]);
      expect(r.commitFile("b.txt").code).toBe(0);
      r.git(["checkout", "-q", "feature/first"]);
      expect(r.commitFile("c.txt").code).toBe(0);
    } finally {
      r.cleanup();
    }
  });

  it("allows parallel release and hotfix branches (cross-kind)", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "release/1.0.0"]);
      expect(r.commitFile("a.txt").code).toBe(0);
      r.git(["checkout", "-q", "-b", "hotfix/1.0.1"]);
      expect(r.commitFile("b.txt").code).toBe(0);
    } finally {
      r.cleanup();
    }
  });
});

describe("pre-commit closed branch vocabulary", () => {
  it("blocks commits on a branch outside feature/release/hotfix", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "random-experiment"]);
      const res = r.commitFile("a.txt");
      expect(res.code, res.out).toBe(1);
      expect(res.out).toContain("illegal branch");
    } finally {
      r.cleanup();
    }
  });
});
