/**
 * release-chain E2E — fixture-workspace probes through the REAL chain tool.
 *
 * The end user is the release operator: one command releases every repo in
 * dependency order, each verified before the next starts. The spec codifies
 * the results the operator sees:
 *
 *   - dirty repos get a patch-incremented release; clean repos are SKIPPED
 *     (no empty ledger noise — user-ratified: "certo che skippi")
 *   - the release carries FRESH DOCS produced by a build of the release
 *     branch itself — never stale artifacts inherited from develop
 *   - a failure dead-stops the chain: subsequent repos are never touched
 *   - an open feature branch anywhere stops everything before anything
 *   - reruns are idempotent: already-released repos are skipped naturally
 *
 * Harness: fixture workspaces in os.tmpdir() — scratch repos with bare
 * remotes, trivial build scripts that emit a generated doc carrying the
 * package version (the docs-freshness probe).
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHAIN = join(SDK_ROOT, "tools", "release-chain.ts");

function sh(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const VERSION_SYNC_SRC = readFileSync(join(SDK_ROOT, "scripts", "version-sync.mjs"), "utf8");

const BUILD_MJS = `
import fs from "node:fs";
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
fs.mkdirSync("docs/generated", { recursive: true });
fs.writeFileSync("docs/generated/output.mdx", "built version " + pkg.version + "\\n");
`;

interface FixtureRepo {
  name: string;
  dir: string;
  git: (args: string[]) => { code: number | null; out: string };
}

/** A fixture workspace: scratch repos with bare remotes, each tagged 1.0.0.
 *  dirtyRepos get a content commit on develop after the tag — the chain must
 *  release them; clean repos must be skipped. buildFails makes the build
 *  script exit 1 (the dead-stop probe). */
function makeWorkspace(
  repos: { name: string; dirty: boolean; buildFails?: boolean; openFeature?: boolean; artifactDirty?: boolean; realDirty?: boolean; hugeOutput?: boolean }[],
): { root: string; configPath: string; byName: Map<string, FixtureRepo> } {
  const root = mkdtempSync(join(tmpdir(), "chain-e2e-"));
  const byName = new Map<string, FixtureRepo>();
  const config: { name: string; path: string }[] = [];

  for (const spec of repos) {
    const remote = join(root, `${spec.name}-remote.git`);
    const dir = join(root, spec.name);
    mkdirSync(remote, { recursive: true });
    mkdirSync(dir, { recursive: true });
    const git = (args: string[]) => sh("git", args, dir);

    sh("git", ["init", "--bare", "-b", "main", "."], remote);
    sh("git", ["init", "-b", "main", "."], dir);
    git(["config", "user.name", "fixture"]);
    git(["config", "user.email", "fixture@test"]);
    git(["config", "core.hooksPath", "../primebrick-v3-sdk/tools/githooks"]);
    git(["remote", "add", "origin", remote]);

    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "version-sync.mjs"), VERSION_SYNC_SRC);
    writeFileSync(
      join(dir, "build.mjs"),
      spec.buildFails
        ? 'process.exit(1)\n'
        : spec.hugeOutput
          ? BUILD_MJS +
            '\n// verbose-build probe: >1MB of output — the spawn maxBuffer trap that killed fe\nfor (let i = 0; i < 60000; i++) console.log("verbose build line padding padding padding " + i);\n'
          : BUILD_MJS,
    );
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify(
        {
          name: `fixture-${spec.name}`,
          version: "1.0.0",
          scripts: {
            "version:auto": "node scripts/version-sync.mjs",
            build: "node build.mjs",
          },
        },
        null,
        2,
      ) + "\n",
    );
    git(["add", "-A"]);
    git(["commit", "--no-verify", "-m", "initial"]);
    git(["branch", "develop"]);
    git(["tag", "1.0.0"]);
    git(["push", "--no-verify", "origin", "main", "develop", "--tags"]);

    if (spec.dirty) {
      git(["checkout", "develop"]);
      writeFileSync(join(dir, "feature-work.txt"), `content of ${spec.name}\n`);
      git(["add", "-A"]);
      git(["commit", "--no-verify", "-m", "feature work since tag"]);
      git(["push", "--no-verify", "origin", "develop"]);
      git(["checkout", "main"]);
    }
    if (spec.artifactDirty) {
      git(["checkout", "develop"]);
      mkdirSync(join(dir, "docs", "user-guide", "generated"), { recursive: true });
      writeFileSync(join(dir, "docs", "user-guide", "generated", "noise.mdx"), "regenerated noise\n");
      // a TRACKED modified artifact too — the production case: porcelain
      // modified lines carry a leading space that naive output trimming eats
      mkdirSync(join(dir, "docs", "dev-guide", "_extracted"), { recursive: true });
      writeFileSync(join(dir, "docs", "dev-guide", "_extracted", "api.json"), "{}\n");
      git(["add", "-A"]);
      git(["commit", "--no-verify", "-m", "baseline artifacts"]);
      git(["push", "--no-verify", "origin", "develop"]);
      writeFileSync(join(dir, "docs", "dev-guide", "_extracted", "api.json"), "{\"regenerated\":true}\n");
      // both intentionally uncommitted — the artifact class the preflight must tolerate
    }
    if (spec.realDirty) {
      git(["checkout", "develop"]);
      writeFileSync(join(dir, "src-real-dirty.txt"), "real uncommitted source\n");
    }
    if (spec.openFeature) {
      git(["checkout", "-b", "feature/unfinished", "develop"]);
      writeFileSync(join(dir, "wip.txt"), "unfinished\n");
      git(["add", "-A"]);
      git(["commit", "--no-verify", "-m", "wip"]);
      git(["push", "--no-verify", "origin", "feature/unfinished"]);
    }

    byName.set(spec.name, { name: spec.name, dir, git });
    config.push({ name: spec.name, path: dir });
  }

  const configPath = join(root, "chain-repos.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return { root, configPath, byName };
}

function runChain(configPath: string, extra: string[] = []) {
  return sh("bun", [CHAIN, "--yes", "--repos", configPath, ...extra], dirname(CHAIN));
}

function tagOnRemote(repo: FixtureRepo, tag: string): boolean {
  return repo.git(["ls-remote", "--tags", "origin"]).out.includes(`refs/tags/${tag}\n`) ||
    repo.git(["ls-remote", "--tags", "origin"]).out.includes(`refs/tags/${tag}`);
}

function versionOnMain(repo: FixtureRepo): string {
  repo.git(["fetch", "origin"]);
  const raw = repo.git(["show", "origin/main:package.json"]).out;
  try {
    return JSON.parse(raw).version ?? "";
  } catch {
    return "";
  }
}

describe("release-chain — operator results", () => {
  it("releases dirty repos in order, skips clean ones — verified on the remotes", { timeout: 90_000 }, () => {
    const ws = makeWorkspace([
      { name: "alpha", dirty: true },
      { name: "beta", dirty: false },
      { name: "gamma", dirty: true },
    ]);
    try {
      const r = runChain(ws.configPath);
      expect(r.code).toBe(0);

      for (const name of ["alpha", "gamma"]) {
        const repo = byNameMust(ws, name);
        expect(tagOnRemote(repo, "1.0.1")).toBe(true);
        expect(versionOnMain(repo)).toBe("1.0.1");
        // develop contains main (back-merge landed)
        repo.git(["fetch", "origin"]);
        const missing = repo.git(["rev-list", "--count", "origin/develop..origin/main"]).out.trim();
        expect(missing).toBe("0");
      }
      // beta was clean — untouched, no ledger noise
      const beta = byNameMust(ws, "beta");
      expect(tagOnRemote(beta, "1.0.1")).toBe(false);
      expect(versionOnMain(beta)).toBe("1.0.0");
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it("the release carries fresh docs produced by the build of the release branch", { timeout: 90_000 }, () => {
    const ws = makeWorkspace([{ name: "alpha", dirty: true }]);
    try {
      const r = runChain(ws.configPath);
      expect(r.code).toBe(0);
      const repo = byNameMust(ws, "alpha");
      repo.git(["fetch", "origin"]);
      const doc = repo.git(["show", "origin/main:docs/generated/output.mdx"]).out;
      expect(doc).toContain("built version 1.0.1");
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it("dead-stops on build failure: the failed repo gets no tag and later repos are never touched", { timeout: 90_000 }, () => {
    const ws = makeWorkspace([
      { name: "alpha", dirty: true, buildFails: true },
      { name: "beta", dirty: true },
    ]);
    try {
      const r = runChain(ws.configPath);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/alpha/);
      expect(tagOnRemote(byNameMust(ws, "alpha"), "1.0.1")).toBe(false);
      expect(tagOnRemote(byNameMust(ws, "beta"), "1.0.1")).toBe(false);
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it("stops before anything when any repo has an open feature branch", { timeout: 90_000 }, () => {
    const ws = makeWorkspace([
      { name: "alpha", dirty: true, openFeature: true },
      { name: "beta", dirty: true },
    ]);
    try {
      const r = runChain(ws.configPath);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/feature\/unfinished/);
      expect(tagOnRemote(byNameMust(ws, "alpha"), "1.0.1")).toBe(false);
      expect(tagOnRemote(byNameMust(ws, "beta"), "1.0.1")).toBe(false);
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it("is idempotent: a rerun skips already-released repos and creates nothing", { timeout: 90_000 }, () => {
    const ws = makeWorkspace([{ name: "alpha", dirty: true }]);
    try {
      const first = runChain(ws.configPath);
      expect(first.code).toBe(0);
      expect(tagOnRemote(byNameMust(ws, "alpha"), "1.0.1")).toBe(true);

      const second = runChain(ws.configPath);
      expect(second.code).toBe(0);
      expect(tagOnRemote(byNameMust(ws, "alpha"), "1.0.2")).toBe(false);
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it("tolerates uncommitted regenerable artifacts but still stops on real source dirt", { timeout: 90_000 }, () => {
    const ws = makeWorkspace([
      { name: "alpha", dirty: true, artifactDirty: true },
      { name: "beta", dirty: true, realDirty: true },
    ]);
    try {
      // beta's real dirt must stop the chain before anything is touched
      const blocked = runChain(ws.configPath);
      expect(blocked.code).not.toBe(0);
      expect(blocked.out).toContain("beta");
      expect(tagOnRemote(byNameMust(ws, "alpha"), "1.0.1")).toBe(false);

      // with beta's real dirt cleaned, the chain releases BOTH repos —
      // alpha's uncommitted artifact noise is tolerated: the release build
      // regenerates artifacts by construction, protecting them protects nothing
      const beta = byNameMust(ws, "beta");
      beta.git(["checkout", "--", "."]);
      beta.git(["clean", "-fdq"]);
      const ok = runChain(ws.configPath);
      if (ok.code !== 0) console.log("CHAIN-OUT:", ok.out.slice(-900));
      expect(ok.code).toBe(0);
      expect(tagOnRemote(byNameMust(ws, "alpha"), "1.0.1")).toBe(true);
      expect(tagOnRemote(beta, "1.0.1")).toBe(true);
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });

  it("survives builds emitting megabytes of output — the spawn maxBuffer trap", { timeout: 90_000 }, () => {
    const ws = makeWorkspace([{ name: "alpha", dirty: true, hugeOutput: true }]);
    try {
      const r = runChain(ws.configPath);
      if (r.code !== 0) console.log("CHAIN-OUT:", r.out.slice(-400));
      expect(r.code).toBe(0);
      expect(tagOnRemote(byNameMust(ws, "alpha"), "1.0.1")).toBe(true);
    } finally {
      rmSync(ws.root, { recursive: true, force: true });
    }
  });
});

function byNameMust(ws: { byName: Map<string, FixtureRepo> }, name: string): FixtureRepo {
  const r = ws.byName.get(name);
  if (!r) throw new Error(`fixture missing: ${name}`);
  return r;
}
