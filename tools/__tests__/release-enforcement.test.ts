/**
 * release-enforcement E2E — fixture-repo probes through the REAL tools.
 *
 * The end user is the release operator (agent or human). The spec codifies
 * the governed-release invariant BY CONSTRUCTION:
 *
 *   at tag X.Y.Z on main: package.json version == X.Y.Z — always, in every
 *   repo, no matter which commands were used to get there.
 *
 * Enforcement layers under test:
 *   - githooks/pre-push  — physically rejects drifted tag pushes
 *   - gitflow.ts finish  — hard-fails BEFORE merge on version mismatch,
 *                          and resumes partial sequences idempotently
 *   - scripts/version-sync.mjs — syncs package.json to the branch version
 *
 * Harness: scratch git repos in os.tmpdir() with bare remotes — the same
 * fixture pattern as check-standards.test.ts.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GITFLOW = join(SDK_ROOT, "tools", "gitflow.ts");
const HOOKS = join(SDK_ROOT, "tools", "githooks");
const VERSION_SYNC = join(SDK_ROOT, "scripts", "version-sync.mjs");

interface Repo {
  dir: string;
  git: (args: string[]) => { code: number | null; out: string };
  writePkg: (version: string, path?: string) => void;
  commitAll: (msg: string) => void;
}

function sh(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** A scratch repo with a bare origin, main+develop pushed, hooks wired.
 *  hookMode "real" wires the absolute governed hooks dir (pre-push tests);
 *  hookMode "config-string" only writes the exact config value audit expects
 *  (finish tests — the hooks stay dormant, they are not the subject). */
function makeRepo(version: string, hookMode: "real" | "config-string"): Repo {
  const root = mkdtempSync(join(tmpdir(), "rel-e2e-"));
  const remote = join(root, "remote.git");
  const dir = join(root, "work");
  mkdirSync(remote, { recursive: true });
  mkdirSync(dir, { recursive: true });

  const git = (args: string[]) => sh("git", args, dir);
  const writePkg = (v: string, path = "package.json") => {
    const p = join(dir, path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ name: "fixture", version: v }, null, 2) + "\n");
  };
  const commitAll = (msg: string) => {
    git(["add", "-A"]);
    const c = git(["commit", "--no-verify", "-m", msg]);
    if (c.code !== 0) throw new Error(`fixture commit failed: ${c.out}`);
  };

  sh("git", ["init", "--bare", "-b", "main", "."], remote);
  sh("git", ["init", "-b", "main", "."], dir);
  git(["config", "user.name", "fixture"]);
  git(["config", "user.email", "fixture@test"]);
  git(["config", "core.hooksPath", hookMode === "real" ? HOOKS : "../primebrick-v3-sdk/tools/githooks"]);
  git(["remote", "add", "origin", remote]);

  writePkg(version);
  commitAll("initial");
  git(["branch", "develop"]);
  git(["push", "--no-verify", "origin", "main", "develop"]);

  return { dir, git, writePkg, commitAll };
}

function pushTag(repo: Repo, tag: string) {
  repo.git(["tag", tag]);
  return repo.git(["push", "origin", "--tags"]);
}

describe("pre-push hook — tag-version invariant", () => {
  it("rejects a drifted tag push: the tag never reaches origin", () => {
    const repo = makeRepo("1.0.0", "real");
    try {
      const r = pushTag(repo, "1.0.1");
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/1\.0\.1/);
      const remote = repo.git(["ls-remote", "--tags", "origin"]);
      expect(remote.out).not.toContain("refs/tags/1.0.1");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("accepts an aligned tag push", () => {
    const repo = makeRepo("1.0.1", "real");
    try {
      const r = pushTag(repo, "1.0.1");
      expect(r.code).toBe(0);
      const remote = repo.git(["ls-remote", "--tags", "origin"]);
      expect(remote.out).toContain("refs/tags/1.0.1");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("ignores plain branch pushes — no false positives", () => {
    const repo = makeRepo("1.0.0", "real");
    try {
      repo.git(["checkout", "-b", "feature/x"]);
      writeFileSync(join(repo.dir, "work.txt"), "feature work\n");
      repo.commitAll("work");
      const r = repo.git(["push", "origin", "feature/x"]);
      expect(r.code).toBe(0);
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("validates the configured sentinel versionfile (monorepo layout)", () => {
    const repo = makeRepo("0.0.0", "real");
    try {
      // monorepo: root package.json carries no version — crm/package.json is the sentinel
      writeFileSync(join(repo.dir, "package.json"), JSON.stringify({ name: "fixture-root" }, null, 2) + "\n");
      repo.writePkg("2.0.0", join("crm", "package.json"));
      repo.git(["config", "primebrick.versionfile", "crm/package.json"]);
      repo.commitAll("monorepo layout");
      repo.git(["push", "--no-verify", "origin", "main"]);

      const drifted = pushTag(repo, "2.0.1");
      expect(drifted.code).not.toBe(0);

      repo.git(["tag", "-d", "2.0.1"]);
      repo.writePkg("2.0.1", join("crm", "package.json"));
      repo.commitAll("bump");
      repo.git(["push", "--no-verify", "origin", "main"]);
      const aligned = pushTag(repo, "2.0.1");
      expect(aligned.code).toBe(0);
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("rejects v-prefixed tags — tags are unprefixed release artifacts only", () => {
    const repo = makeRepo("1.0.0", "real");
    try {
      const r = pushTag(repo, "v1.0.0");
      expect(r.code).not.toBe(0);
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("gitflow finish — version enforcement", () => {
  it("refuses to finish a release whose package.json mismatches the branch — before any merge or tag", () => {
    const repo = makeRepo("1.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "release/1.0.1"]);
      // NO version bump — the mistake the enforcement must catch
      const r = sh("bun", [GITFLOW, "finish"], repo.dir);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/1\.0\.1/);
      // nothing happened: no tag, main untouched, release branch still open
      expect(repo.git(["tag", "-l"]).out).not.toContain("1.0.1");
      expect(repo.git(["branch", "--show-current"]).out.trim()).toBe("release/1.0.1");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("finishes an aligned release to the correct end state", () => {
    const repo = makeRepo("1.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "release/1.0.1"]);
      repo.writePkg("1.0.1");
      repo.commitAll("bump version to 1.0.1");
      const r = sh("bun", [GITFLOW, "finish"], repo.dir);
      expect(r.out).toMatch(/closed release\/1\.0\.1/);
      expect(r.code).toBe(0);
      // end state: tag on origin, develop contains main, branch gone locally
      expect(repo.git(["ls-remote", "--tags", "origin"]).out).toContain("refs/tags/1.0.1");
      const ahead = repo.git(["rev-list", "--count", "main..develop"]).out.trim();
      expect(ahead).not.toBe("0");
      expect(repo.git(["branch", "--list", "release/1.0.1"]).out.trim()).toBe("");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("gitflow finish — idempotent recovery", () => {
  it("resumes a finish that died after tagging: rerun completes the correct end state", () => {
    const repo = makeRepo("1.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "release/1.0.1"]);
      repo.writePkg("1.0.1");
      repo.commitAll("bump version to 1.0.1");
      // simulate the partial state: merge+tag+push done, back-merge missing
      repo.git(["checkout", "main"]);
      repo.git(["merge", "--no-ff", "release/1.0.1", "-m", "Merge branch 'release/1.0.1'"]);
      repo.git(["tag", "1.0.1"]);
      repo.git(["push", "--no-verify", "origin", "main", "--tags"]);
      repo.git(["checkout", "release/1.0.1"]);

      const r = sh("bun", [GITFLOW, "finish"], repo.dir);
      expect(r.code).toBe(0);
      expect(repo.git(["branch", "--list", "release/1.0.1"]).out.trim()).toBe("");
      const missing = repo.git(["rev-list", "--count", "develop..main"]).out.trim();
      expect(missing).toBe("0");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("sdk version-sync.mjs", () => {
  it("syncs package.json to the release branch version", () => {
    const repo = makeRepo("1.2.2", "real");
    try {
      repo.git(["checkout", "-b", "release/1.2.3"]);
      const r = sh("node", [VERSION_SYNC], repo.dir);
      expect(r.code).toBe(0);
      const pkg = JSON.parse(readFileSync(join(repo.dir, "package.json"), "utf8"));
      expect(pkg.version).toBe("1.2.3");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("branch-prefix enforcement — canonical GitFlow only", () => {
  it("audit rejects illegal local branch names instead of ignoring them", () => {
    const repo = makeRepo("1.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "test/not-allowed"]);
      const r = sh("bun", [GITFLOW, "audit"], repo.dir);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/illegal branch/i);
      expect(r.out).toContain("test/not-allowed");
    } finally { rmSync(join(repo.dir, ".."), { recursive: true, force: true }); }
  });

  it("pre-commit rejects commits on illegal branch names", () => {
    const repo = makeRepo("1.0.0", "real");
    try {
      repo.git(["checkout", "-b", "test/not-allowed"]);
      writeFileSync(join(repo.dir, "bad.txt"), "bad\n");
      repo.git(["add", "bad.txt"]);
      const r = repo.git(["commit", "-m", "bad"]);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/illegal branch/i);
    } finally { rmSync(join(repo.dir, ".."), { recursive: true, force: true }); }
  });

  it("pre-push rejects illegal branch refs but still allows feature branches", () => {
    const repo = makeRepo("1.0.0", "real");
    try {
      repo.git(["checkout", "-b", "test/not-allowed"]);
      writeFileSync(join(repo.dir, "bad.txt"), "bad\n");
      repo.git(["add", "bad.txt"]); repo.git(["commit", "--no-verify", "-m", "bad"]);
      expect(repo.git(["push", "origin", "test/not-allowed"]).code).not.toBe(0);
      repo.git(["checkout", "-b", "feature/allowed"]);
      writeFileSync(join(repo.dir, "ok.txt"), "ok\n");
      repo.git(["add", "ok.txt"]); repo.git(["commit", "-m", "ok"]);
      expect(repo.git(["push", "origin", "feature/allowed"]).code).toBe(0);
    } finally { rmSync(join(repo.dir, ".."), { recursive: true, force: true }); }
  });

  it("server ruleset definitions include creation defense for noncanonical branch names", () => {
    const r = sh("bun", [join(SDK_ROOT, "tools", "github-rulesets.ts"), "--print-definitions"], SDK_ROOT);
    expect(r.code).toBe(0);
    expect(r.out).toContain("governed-work-branch-names");
    expect(r.out).toContain("refs/heads/feature/*");
    expect(r.out).toContain('"type": "creation"');
  });
});
