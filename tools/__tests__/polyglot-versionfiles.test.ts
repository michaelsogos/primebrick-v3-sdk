/**
 * polyglot-versionfiles E2E — the governed release toolchain must speak the
 * version-file languages of every polyglot repo, not only package.json.
 *
 * The end user is the release operator of a C# or Python repo (today:
 * primebrick-decimal-cs publishing 1.0.0). The gap being closed: both
 * gitflow.ts finish and githooks/pre-push extracted the version with
 * JSON-only logic, so a repo whose truth lives in <Version> (csproj) or
 * `version = "…"` (pyproject.toml) failed CLOSED — the governed release
 * close was impossible, not merely inconvenienced.
 *
 * Contract pinned here (RED until implemented):
 *   - primebrick.versionfile → *.csproj    ⇒ version from the first <Version> tag
 *   - primebrick.versionfile → pyproject.toml ⇒ version from [project] `version = "…"`
 *   - anything else                        ⇒ JSON .version exactly as before
 *   - missing/unclear version              ⇒ fail closed, naming the file — never guess
 *
 * Harness: same fixture pattern as release-enforcement.test.ts — scratch git
 * repos with bare remotes, driven through the REAL tools.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GITFLOW = join(SDK_ROOT, "tools", "gitflow.ts");
const HOOKS = join(SDK_ROOT, "tools", "githooks");

function sh(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const CSPROJ = (version: string) => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFrameworks>netstandard2.0;net10.0</TargetFrameworks>
    <Version>${version}</Version>
    <Description>fixture</Description>
  </PropertyGroup>
</Project>
`;

const PYPROJECT = (version: string) => `[build-system]
requires = ["hatchling"]

[project]
name = "fixture"
version = "${version}"
description = "fixture"
`;

interface Repo {
  dir: string;
  git: (args: string[]) => { code: number | null; out: string };
  commitAll: (msg: string) => void;
}

/** Scratch repo mirroring release-enforcement's fixture, but the version
 *  truth lives in a polyglot file wired through primebrick.versionfile.
 *  hookMode "real" wires the governed hooks (pre-push tests); "config-string"
 *  leaves them dormant (finish tests). */
function makePolyglotRepo(
  kind: "csproj" | "pyproject",
  version: string,
  hookMode: "real" | "config-string",
): Repo & { writeVersion: (v: string) => void } {
  const root = mkdtempSync(join(tmpdir(), "polyglot-e2e-"));
  const remote = join(root, "remote.git");
  const dir = join(root, "work");
  mkdirSync(remote, { recursive: true });
  mkdirSync(dir, { recursive: true });

  const git = (args: string[]) => sh("git", args, dir);
  // git object paths are forward-slash by spec — never join() (backslash on Windows)
  const versionRel = kind === "csproj" ? "src/Fixture/Fixture.csproj" : "pyproject.toml";
  const writeVersion = (v: string) => {
    const p = join(dir, versionRel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, kind === "csproj" ? CSPROJ(v) : PYPROJECT(v));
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
  git(["config", "primebrick.versionfile", versionRel]);
  git(["remote", "add", "origin", remote]);

  writeVersion(version);
  commitAll("initial");
  git(["branch", "develop"]);
  git(["push", "--no-verify", "origin", "main", "develop"]);

  return { dir, git, commitAll, writeVersion };
}

function pushTag(repo: Repo, tag: string) {
  repo.git(["tag", tag]);
  return repo.git(["push", "origin", "--tags"]);
}

describe("gitflow finish — csproj versionfile", () => {
  it("finishes an aligned release whose truth is <Version> in a .csproj", () => {
    const repo = makePolyglotRepo("csproj", "1.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "release/1.0.1"]);
      repo.writeVersion("1.0.1");
      repo.commitAll("bump version to 1.0.1");
      const r = sh("bun", [GITFLOW, "finish"], repo.dir);
      expect(r.out).toMatch(/closed release\/1\.0\.1/);
      expect(r.code).toBe(0);
      expect(repo.git(["ls-remote", "--tags", "origin"]).out).toContain("refs/tags/1.0.1");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("refuses a drifted csproj before any merge — naming both versions", () => {
    const repo = makePolyglotRepo("csproj", "1.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "release/1.0.1"]);
      const r = sh("bun", [GITFLOW, "finish"], repo.dir);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/1\.0\.1/);
      expect(r.out).toMatch(/1\.0\.0/);
      expect(repo.git(["tag", "-l"]).out).not.toContain("1.0.1");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("fails closed when the csproj carries no <Version> — never guesses", () => {
    const repo = makePolyglotRepo("csproj", "1.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "release/1.0.1"]);
      // strip the Version element entirely — enforcement must refuse, not assume
      writeFileSync(join(repo.dir, "src", "Fixture", "Fixture.csproj"), CSPROJ("1.0.1").replace(/<Version>[\s\S]*?<\/Version>/, ""));
      repo.commitAll("version stripped");
      const r = sh("bun", [GITFLOW, "finish"], repo.dir);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/version/i);
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("gitflow finish — pyproject.toml versionfile", () => {
  it("finishes an aligned release whose truth is version in pyproject.toml", () => {
    const repo = makePolyglotRepo("pyproject", "2.0.0", "config-string");
    try {
      repo.git(["checkout", "-b", "release/2.1.0"]);
      repo.writeVersion("2.1.0");
      repo.commitAll("bump version to 2.1.0");
      const r = sh("bun", [GITFLOW, "finish"], repo.dir);
      expect(r.out).toMatch(/closed release\/2\.1\.0/);
      expect(r.code).toBe(0);
      expect(repo.git(["ls-remote", "--tags", "origin"]).out).toContain("refs/tags/2.1.0");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("pre-push hook — polyglot tag-version invariant", () => {
  it("accepts an aligned tag push on a csproj repo", () => {
    const repo = makePolyglotRepo("csproj", "1.0.0", "real");
    try {
      const r = pushTag(repo, "1.0.0");
      expect(r.code).toBe(0);
      expect(repo.git(["ls-remote", "--tags", "origin"]).out).toContain("refs/tags/1.0.0");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("rejects a drifted tag push on a csproj repo — the tag never reaches origin", () => {
    const repo = makePolyglotRepo("csproj", "1.0.0", "real");
    try {
      const r = pushTag(repo, "1.0.1");
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/1\.0\.1/);
      expect(repo.git(["ls-remote", "--tags", "origin"]).out).not.toContain("refs/tags/1.0.1");
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });

  it("rejects the push when the version is unreadable — fail closed, naming the file", () => {
    const repo = makePolyglotRepo("csproj", "1.0.0", "real");
    try {
      writeFileSync(join(repo.dir, "src", "Fixture", "Fixture.csproj"), CSPROJ("1.0.0").replace(/<Version>[\s\S]*?<\/Version>/, ""));
      repo.commitAll("version stripped");
      const r = pushTag(repo, "1.0.0");
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/Fixture\.csproj|versionfile|version/i);
    } finally {
      rmSync(join(repo.dir, ".."), { recursive: true, force: true });
    }
  });
});
