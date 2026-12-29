#!/usr/bin/env bun
/**
 * release-chain — the governed workspace release orchestrator.
 *
 * One command releases every repo in fixed dependency order
 * (core → dal → sdk → ui → us → be → fe), each fully verified before the
 * next one starts. The invariant it produces at every tag X.Y.Z on main:
 *
 *   (a) the sentinel package.json at the tag carries version X.Y.Z
 *       (physically enforced by githooks/pre-push + gitflow finish — this
 *       tool never bypasses them, it drives them)
 *   (b) the docs artifacts are FRESH — produced by a build of the release
 *       branch itself, committed on it before the close. Never inherited
 *       from develop hoping it is not stale (user doctrine: the docs-site
 *       syncs from main, the AI KB consumes them at runtime)
 *   (c) develop contains main (idempotent governed finish)
 *
 * Operator contract:
 *   - repos with no content change since their latest tag are SKIPPED
 *     (tree-diff, not commit count — back-merge noise does not count);
 *     --all forces a uniform bump
 *   - an open work branch anywhere, a dirty tree, an audit violation:
 *     dead stop BEFORE anything is touched — the operator resolves and
 *     reruns; already-released repos are naturally skipped on rerun
 *   - any failure mid-chain: dead stop with a loud report of what is
 *     done and what is not — never a silent partial state
 *
 * Usage:
 *   bun ../primebrick-v3-sdk/tools/release-chain.ts [--yes] [--all] [--dry-run]
 *   bun ../primebrick-v3-sdk/tools/release-chain.ts --repos <json>   (testing)
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const TOOL_DIR = dirname(fileURLToPath(import.meta.url));
const GITFLOW = join(TOOL_DIR, "gitflow.ts");
const WORKSPACE = resolve(TOOL_DIR, "..", "..");

interface ChainRepo {
  name: string;
  path: string;
}

// path = the physical machine checkout, NOT the GitHub repo name: three
// checkouts on this fleet predate the uniform naming (dal/us/fe) and are
// entrenched across lane copies, fabric-spec fixtures and us-v3 scripts —
// renaming them now would break linked worktrees of active lanes. The
// chain serves this machine: it reads the layout that exists.
const DEFAULT_REPOS: ChainRepo[] = [
  { name: "core", path: join(WORKSPACE, "primebrick-v3-core") },
  { name: "dal", path: join(WORKSPACE, "primebrick-dal-v3") },
  { name: "sdk", path: join(WORKSPACE, "primebrick-v3-sdk") },
  // python libraries (W-REL.1, 2026-12-28) — after the TS libraries they
  // mirror, in internal dependency order core-py → dal-py → sdk-py. Their
  // first release (3.0.0) is manual per the chain's own first-release rule;
  // entries here govern every subsequent train.
  { name: "core-py", path: join(WORKSPACE, "primebrick-v3-core-py") },
  { name: "dal-py", path: join(WORKSPACE, "primebrick-v3-dal-py") },
  { name: "sdk-py", path: join(WORKSPACE, "primebrick-v3-sdk-py") },
  { name: "ui", path: join(WORKSPACE, "primebrick-v3-ui") },
  { name: "us", path: join(WORKSPACE, "primebrick-us-v3") },
  // No "be": backend standalone is deprecated, Lancelot lives in microservices.
  { name: "fe", path: join(WORKSPACE, "primebrick-fe-v3") },
];

const WIP = /^(?:feature|release|hotfix|arch)\/.+$/;

// machine-produced at every prebuild/dev pass, regenerated+committed by the
// release build itself — never protected state (see the preflight comment)
const ARTIFACT_PATHS = [
  /(^|\/)docs\/user-guide\/generated\//,
  /(^|\/)docs\/user-guide\/reference\//,
  /(^|\/)docs\/dev-guide\/_extracted\//,
  /(^|\/)src\/lib\/i18n\/messages\/.*-fallback\.json$/,
];

function sh(cmd: string, args: string[], cwd: string): { code: number; out: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function shell(cmdline: string, cwd: string): { code: number; out: string } {
  const r = spawnSync(cmdline, { cwd, encoding: "utf8", shell: true, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const die = (msg: string): never => {
  console.error(`release-chain: ${msg}`);
  process.exit(1);
};

const git = (cwd: string, args: string[]) => sh("git", args, cwd);
const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

function latestTag(cwd: string): string | null {
  const tags = lines(git(cwd, ["tag", "-l"]).out).filter((t) => /^\d+\.\d+\.\d+$/.test(t));
  if (tags.length === 0) return null;
  return tags.sort((a, b) => {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
    return 0;
  })[0];
}

const bumpPatch = (v: string) => {
  const [a, b, c] = v.split(".").map(Number);
  return `${a}.${b}.${c + 1}`;
};

function versionFile(cwd: string): string {
  // same resolution chain as gitflow.ts finish (2026-12-28, W-REL.1):
  // explicit config wins, then detection — package.json for TS repos,
  // pyproject.toml for python ones. Never per-clone human setup.
  const configured = git(cwd, ["config", "primebrick.versionfile"]).out.trim();
  if (configured) return configured;
  if (existsSync(join(cwd, "package.json"))) return "package.json";
  if (existsSync(join(cwd, "pyproject.toml"))) return "pyproject.toml";
  return "package.json";
}

function parseVersionFile(file: string, content: string): string | null {
  // polyglot sentinel parsing — the file extension picks the language,
  // missing/unclear versions fail closed downstream, never guessed.
  if (file.endsWith(".csproj")) return content.match(/<Version>([^<]+)<\/Version>/)?.[1]?.trim() ?? null;
  if (file.endsWith("pyproject.toml")) return content.match(/^version\s*=\s*"([^"]+)"/m)?.[1]?.trim() ?? null;
  try {
    return JSON.parse(content).version ?? null;
  } catch {
    return null;
  }
}

function readVersionAt(cwd: string, ref: string, file: string): string | null {
  const raw = git(cwd, ["show", `${ref}:${file}`]);
  if (raw.code !== 0) return null;
  return parseVersionFile(file, raw.out);
}

interface RepoPlan {
  repo: ChainRepo;
  tag: string;
  next: string;
  dirty: boolean;
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => {
    rl.question(question, (answer) => {
      rl.close();
      res(answer.trim().toLowerCase() === "y");
    });
  });
}

function buildRepo(cwd: string): { code: number; out: string } {
  // python library repo (W-REL.1): no pnpm anywhere — the release
  // verification is the repo's own documented contract (AGENTS.md):
  // governance spec + compileall syntax enforcement. Conformance evidence
  // is the local matrix by user doctrine — never a CI invention.
  if (!existsSync(join(cwd, "package.json")) && existsSync(join(cwd, "pyproject.toml"))) {
    const gov = shell("python specs/check_governance.py", cwd);
    if (gov.code !== 0) return { code: gov.code, out: `governance spec FAILED:
${gov.out.slice(-800)}` };
    const comp = shell("python -m compileall -q src", cwd);
    if (comp.code !== 0) return { code: comp.code, out: `compileall FAILED:
${comp.out.slice(-800)}` };
    return { code: 0, out: "python verify: governance green, compileall green" };
  }
  // single-package repo: the root build. monorepo container (no root
  // package.json): every direct subdirectory carrying one is a service —
  // same discovery convention as scripts/version-sync.mjs.
  if (existsSync(join(cwd, "package.json"))) {
    return shell("pnpm build", cwd);
  }
  const services = readdirSync(cwd, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => !n.startsWith(".") && !["node_modules", "scripts", "docs", "temp"].includes(n))
    .filter((n) => existsSync(join(cwd, n, "package.json")))
    .sort();
  const out: string[] = [];
  for (const svc of services) {
    const pkgRaw = readFileSync(join(cwd, svc, "package.json"), "utf8");
    let hasBuild = false;
    try {
      hasBuild = Boolean(JSON.parse(pkgRaw).scripts?.build);
    } catch {
      continue;
    }
    if (!hasBuild) continue;
    const r = shell("pnpm build", join(cwd, svc));
    out.push(`--- ${svc}: ${r.code === 0 ? "ok" : "FAILED"}\n${r.out.slice(-600)}`);
    if (r.code !== 0) return { code: r.code, out: out.join("\n") };
  }
  return { code: 0, out: out.join("\n") };
}

function runVersionSync(cwd: string): { code: number; out: string } {
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      if (JSON.parse(readFileSync(pkgPath, "utf8")).scripts?.["version:auto"]) {
        return shell("pnpm run version:auto", cwd);
      }
    } catch {
      /* fall through to the script path */
    }
  }
  if (existsSync(join(cwd, "scripts", "version-sync.mjs"))) {
    return shell("node scripts/version-sync.mjs", cwd);
  }
  return { code: 1, out: "no version:auto script and no scripts/version-sync.mjs — cannot bump" };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const yes = args.includes("--yes");
  const all = args.includes("--all");
  const dryRun = args.includes("--dry-run");
  const reposIdx = args.indexOf("--repos");

  let repos = DEFAULT_REPOS;
  if (reposIdx !== -1) {
    const cfg = args[reposIdx + 1];
    if (!cfg || !existsSync(cfg)) die("--repos requires an existing json file");
    repos = JSON.parse(readFileSync(cfg, "utf8"));
  }

  // ── drift guard (W-ALARM.3, user-ratified 2026-12-28: blocco assoluto +
  // flag): a TS reference library never releases while a contract surface is
  // awaiting cross-language alignment. Python/rs/cs releases are NEVER
  // blocked — the train must never obstruct the alignment itself. The guard
  // runs before everything else: it is chain-level, cheap, and absolute.
  // SURFACE_ALERTS_PATH overrides the registry location (testability seam).
  {
    const { evaluateDriftGuard } = await import("./lib/drift-guard.ts");
    const alertsPath =
      process.env.SURFACE_ALERTS_PATH ?? join(WORKSPACE, "primebrick-v3-fabric-spec", "registry", "surface-alerts.json");
    const releasingTsReference = repos.some((r) => ["core", "dal", "sdk", "ui"].includes(r.name));
    if (releasingTsReference) {
      if (!existsSync(alertsPath)) {
        die(
          `release-chain: drift guard cannot verify conformance state — ${alertsPath} missing.\n` +
            `The fabric-spec checkout (or its develop currency) is broken on this machine. ` +
            `Restore it and rerun — releasing a TS reference library without the drift verdict is never silent.`,
        );
      }
      const alerts = JSON.parse(readFileSync(alertsPath, "utf8"));
      const verdict = evaluateDriftGuard({ alerts, repoNames: repos.map((r) => r.name) });
      if (verdict.engaged && verdict.openSurfaces.length > 0) {
        if (!args.includes("--force-drift-acknowledged")) {
          const detail = alerts.alerts
            .filter((a: { status: string }) => a.status === "awaiting-alignment")
            .map(
              (a: { surface: string; first_detected_at: string; cases_added: string[] }) =>
                `  ${a.surface} — awaiting-alignment since ${a.first_detected_at}` +
                (a.cases_added.length ? `, ${a.cases_added.length} new canonical cases` : ""),
            )
            .join("\n");
          die(
            `release-chain: DRIFT GUARD dead-stop — ${verdict.openSurfaces.length} contract surface(s) awaiting cross-language alignment:\n\n${detail}\n\n` +
              `The ratified product axiom: a surface released for TypeScript is released for python too. ` +
              `Align the py/cs/rs lanes (or ratify not-owed in fabric-spec registry/expectations.json), let the matrix re-measure green, then rerun. ` +
              `The human override is --force-drift-acknowledged — an act ledgered in the registry itself, never silent.`,
          );
        }
        const { writeFileSync } = await import("node:fs");
        alerts.overrides.push({
          at: new Date().toISOString(),
          actor: process.env.USERNAME ?? process.env.USER ?? "unknown",
          note: `--force-drift-acknowledged release-chain run over ${verdict.openSurfaces.length} open surface(s): ${verdict.openSurfaces.join(", ")}`,
        });
        writeFileSync(alertsPath, `${JSON.stringify(alerts, null, 2)}\n`);
        console.log(
          `release-chain: ⚠ drift guard OVERRIDDEN by --force-drift-acknowledged — ${verdict.openSurfaces.length} open surface(s), the override is ledgered in ${alertsPath} (commit it with the next fabric-spec work)`,
        );
      }
    }
  }

  // ── preflight: everything is verified BEFORE anything is touched
  const plans: RepoPlan[] = [];
  const problems: string[] = [];

  for (const repo of repos) {
    if (!existsSync(join(repo.path, ".git"))) die(`${repo.name}: ${repo.path} is not a git worktree`);
    git(repo.path, ["fetch", "origin", "--tags"]);

    const audit = sh("bun", [GITFLOW, "audit"], repo.path);
    if (audit.code !== 0) problems.push(`${repo.name}: audit violation — resolve first:\n${audit.out.trim()}`);

    const open = lines(git(repo.path, ["branch", "--format=%(refname:short)"]).out).filter((b) => WIP.test(b));
    if (open.length > 0)
      problems.push(
        `${repo.name}: open work branch ${open.join(", ")} — closing a feature is a semantic event, ` +
          `the chain never decides it. Close it via gitflow finish (or complete the release manually), then rerun`,
      );

    // dirty tree — but ONLY real source state counts. Regenerable build/dev
    // artifacts (docs emit output, extracted api json, i18n fallbacks) are
    // machine-produced deterministically at every prebuild/dev-server pass:
    // the release build regenerates and commits them on the release branch
    // by construction, so their pre-release dirty state is semantically void.
    // Three chain runs died on this noise class before the exclusion existed —
    // the protection is for REAL source changes, which still stop everything.
    // -uall: untracked files listed individually — without it git collapses
    // untracked directories to `docs/` and artifact paths can never match.
    // NEVER .trim() the raw output: it eats the leading space of the first
    // porcelain line (` M path`), and slice(3) then drops the first path
    // character — a bug that bites ONLY the first status line.
    const dirty = git(repo.path, ["status", "--porcelain", "--untracked-files=all"])
      .out.split("\n")
      .filter((l) => l.trim().length > 0)
      .filter((l) => {
        const path = l.slice(3).replace(/\r$/, "").trim().replace(/^"|"$/g, "");
        return !ARTIFACT_PATHS.some((re) => re.test(path));
      });
    if (dirty.length > 0)
      problems.push(
        `${repo.name}: uncommitted changes — the chain never sweeps state silently. ` +
          `Commit or stash first:\n${dirty.slice(0, 8).join("\n")}`,
      );

    const tag = latestTag(repo.path);
    if (!tag) problems.push(`${repo.name}: no semver tag found — the first release of a repo is manual`);

    if (tag) {
      const diff = git(repo.path, ["diff", "--quiet", tag, "origin/develop"]).code;
      plans.push({ repo, tag, next: bumpPatch(tag), dirty: all || diff !== 0 });
    }
  }

  if (problems.length > 0) {
    console.error(`release-chain: STOP — preflight failed, nothing was touched:\n\n${problems.join("\n\n")}`);
    return 1;
  }

  // ── the version table — one look, one confirmation
  console.log("release-chain plan:");
  for (const p of plans) {
    console.log(`  ${p.repo.name.padEnd(8)} ${p.tag} → ${p.dirty ? `${p.next}  RELEASE` : "skip (clean)"}`);
  }

  const todo = plans.filter((p) => p.dirty);
  if (todo.length === 0) {
    console.log("release-chain: every repo is clean — nothing to do");
    return 0;
  }
  if (dryRun) {
    console.log("release-chain: --dry-run, nothing touched");
    return 0;
  }
  if (!yes && !(await confirm("proceed? [y/N] "))) {
    console.log("release-chain: aborted by operator");
    return 1;
  }

  // ── the chain: each repo fully verified before the next starts
  const done: string[] = [];
  for (const p of todo) {
    const { repo, next } = p;
    const cwd = repo.path;
    console.log(`release-chain: ── ${repo.name} → ${next}`);

    // updated develop, then the release branch
    if (git(cwd, ["checkout", "develop"]).code !== 0) die(`${repo.name}: cannot checkout develop`);
    if (git(cwd, ["pull", "--ff-only", "origin", "develop"]).code !== 0)
      die(`${repo.name}: develop is not ff-able from origin — merge-only violation? STOP`);
    if (git(cwd, ["checkout", "-b", `release/${next}`]).code !== 0) die(`${repo.name}: cannot create release/${next}`);

    // version bump — delegated to the repo's own mechanism, then VERIFIED
    const sync = runVersionSync(cwd);
    if (sync.code !== 0) die(`${repo.name}: version sync failed:\n${sync.out.slice(-400)}`);
    const vf = versionFile(cwd);
    // the file on disk matters, not HEAD — the sync just rewrote it
    const diskVersion: string | null = parseVersionFile(vf, readFileSync(join(cwd, vf), "utf8"));
    if (diskVersion !== next)
      die(`${repo.name}: ${vf} is ${diskVersion ?? "unreadable"} after version sync, expected ${next} — the repo's mechanism is broken, STOP`);

    git(cwd, ["add", "-A"]);
    if (git(cwd, ["diff", "--cached", "--quiet"]).code !== 0) {
      if (git(cwd, ["commit", "-m", `bump version to ${next}`]).code !== 0) die(`${repo.name}: bump commit failed`);
    }

    // build of the release branch — fresh docs by construction, plus the
    // compilability gate for free (prebuild chains generate:docs everywhere)
    const build = buildRepo(cwd);
    if (build.code !== 0) {
      // the bare tail hides the real error behind trailing warnings (the
      // vinejs externalization noise cost a full misdiagnosis loop) —
      // extract error-bearing lines first, fall back to a wider tail
      const errorLines = build.out
        .split("\n")
        .filter((l) => /error|✗|failed|Cannot find/i.test(l) && !/node_modules/.test(l))
        .slice(-15)
        .join("\n");
      die(`${repo.name}: build failed — the release does not exist:\n${errorLines || build.out.slice(-1500)}`);
    }
    git(cwd, ["add", "-A"]);
    if (git(cwd, ["diff", "--cached", "--quiet"]).code !== 0) {
      if (git(cwd, ["commit", "-m", `docs: regenerate for release ${next}`]).code !== 0)
        die(`${repo.name}: docs commit failed`);
    }

    // governed close — version-enforced, idempotent
    const fin = sh("bun", [GITFLOW, "finish"], cwd);
    if (fin.code !== 0)
      die(
        `${repo.name}: governed finish failed:\n${fin.out.slice(-500)}\n` +
          `resolve the cause, re-run 'bun ../primebrick-v3-sdk/tools/gitflow.ts finish' inside ${repo.name} ` +
          `(it resumes), then re-run the chain — completed repos are skipped`,
      );

    // postcondition verification — never trust, always verify
    git(cwd, ["fetch", "origin", "--tags"]);
    const remoteTags = lines(git(cwd, ["ls-remote", "--tags", "origin"]).out).filter((l) =>
      l.includes(`refs/tags/${next}`),
    );
    if (remoteTags.length === 0) die(`${repo.name}: VERIFICATION FAILED — tag ${next} is not on origin`);
    const mainVersion = readVersionAt(cwd, "origin/main", vf);
    if (mainVersion !== next)
      die(`${repo.name}: VERIFICATION FAILED — origin/main ${vf} is ${mainVersion ?? "unreadable"}, expected ${next}`);
    if (git(cwd, ["merge-base", "--is-ancestor", "origin/main", "origin/develop"]).code !== 0)
      die(`${repo.name}: VERIFICATION FAILED — develop does not contain main after the close`);

    done.push(`${repo.name} ${next}`);
    console.log(`release-chain: ✓ ${repo.name} ${next} verified (tag on origin, main aligned, back-merged)`);
  }

  console.log(`release-chain: complete — ${done.join(", ")}`);
  return 0;
}

process.exit(await main());
