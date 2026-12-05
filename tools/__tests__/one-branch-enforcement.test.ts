/**
 * one-branch-enforcement E2E — the pre-commit hook physically rejects
 * commits whenever more than ONE work branch (feature/release/hotfix)
 * exists LOCALLY. User-ratified semantic (2026-12-05): the rule is local
 * workspace hygiene — remote-tracking branches of other devs are legitimate
 * parallel work and must NEVER count.
 *
 * The end user is the operator (agent or human) in a local clone. The
 * contract codifies:
 *
 *   1. one local work branch         → commit allowed
 *   2. second local work branch      → commit blocked on BOTH, clear message
 *   3. resolution (delete/finish)    → commit allowed again
 *   4. remote-tracking feature refs  → never counted (origin stays free)
 *   5. cross-kind                    → release/hotfix count as work branches
 *
 * Harness: scratch git repos in os.tmpdir() — same fixture pattern as
 * release-enforcement.test.ts. Scaffold commits use --no-verify explicitly
 * (harness setup, never the tested path); every assertion goes through the
 * REAL hook.
 */
import { describe, expect, it } from "vitest";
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
  const dir = mkdtempSync(join(tmpdir(), "one-branch-e2e-"));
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

describe("pre-commit one-local-work-branch enforcement", () => {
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

  it("blocks commits on BOTH work branches while two exist locally", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "feature/first"]);
      expect(r.commitFile("a.txt").code).toBe(0);
      r.git(["checkout", "-q", "-b", "feature/second"]);
      const onSecond = r.commitFile("b.txt");
      expect(onSecond.code, onSecond.out).toBe(1);
      expect(onSecond.out).toMatch(/one work branch|more than one|another work branch/i);
      expect(onSecond.out).toContain("feature/first");
      r.git(["checkout", "-q", "feature/first"]);
      const onFirst = r.commitFile("c.txt");
      expect(onFirst.code, onFirst.out).toBe(1);
    } finally {
      r.cleanup();
    }
  });

  it("re-allows commits after the second branch is deleted", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "feature/first"]);
      r.commitFile("a.txt");
      r.git(["checkout", "-q", "-b", "feature/second"]);
      expect(r.commitFile("b.txt").code).toBe(1);
      r.git(["checkout", "-q", "feature/first"]);
      r.git(["branch", "-q", "-D", "feature/second"]);
      const res = r.commitFile("c.txt");
      expect(res.code, res.out).toBe(0);
    } finally {
      r.cleanup();
    }
  });

  it("ignores remote-tracking branches — origin carries other devs' parallel work", () => {
    const r = makeRepo();
    try {
      // Simulate a fetched colleague branch: remote-tracking ref exists,
      // no local counterpart. Local enumeration must not see it.
      r.git(["update-ref", "refs/remotes/origin/feature/colleague-work", "HEAD"]);
      r.git(["checkout", "-q", "-b", "feature/mine"]);
      const res = r.commitFile("a.txt");
      expect(res.code, res.out).toBe(0);
    } finally {
      r.cleanup();
    }
  });

  it("counts release and hotfix branches as work branches (cross-kind)", () => {
    const r = makeRepo();
    try {
      r.git(["checkout", "-q", "-b", "release/1.0.0"]);
      r.commitFile("a.txt");
      r.git(["checkout", "-q", "-b", "hotfix/1.0.1"]);
      const res = r.commitFile("b.txt");
      expect(res.code, res.out).toBe(1);
    } finally {
      r.cleanup();
    }
  });
});
