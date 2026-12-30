#!/usr/bin/env bun
/**
 * gitflow — the governed branch-lifecycle tool for the Primebrick workspace.
 *
 * Raw `git merge`/`git branch -d` for feature/release/hotfix branches is
 * FORBIDDEN: closing goes only through `finish`, which always:
 *   merges --no-ff into the base → pushes the base → deletes the branch
 *   locally AND on origin → audits the final state.
 *
 * NOTE on `git flow` binaries (verified empirically 2026-11-20):
 * upstream nvie 0.4.2 fast-forwards linear feature merges; the AVH
 * edition 1.12.3 (installed in ~/bin) defaults to --no-ff except for
 * single-commit features — fixed via repo config
 * `gitflow.feature.finish.no-ff=true`. `git flow` stays usable for
 * start/publish/track helpers, but closing is NEVER delegated to it:
 * native finish neither pushes the base, nor deletes the remote branch,
 * nor audits the end state — the governed close lives here.
 *
 * Invariants (enforced by `audit`, exit 1 on violation):
 *   - at most ONE open branch across feature/*, release/*, hotfix/*
 *     (zero is clean — /develop + /main only)
 *   - main/develop are MERGE-ONLY — nobody commits on them, ever; all
 *     work lands through a work branch. Consequently an open work branch
 *     must CONTAIN every commit of its base: a base that moved while a
 *     work branch is open is PROOF of a violation (direct base commit or
 *     an illicit close), not drift to tolerate
 *   - an open feature/release/hotfix fully merged into its base is an
 *     ORPHAN — it should have been closed; reported, never silently fixed
 *   - remote carries at most main + develop + the one open branch
 *   - local branch must not be ahead of origin (commit ⇒ push — a commit
 *     that never reaches origin serves no one)
 *
 * Usage:
 *   bun tools/gitflow.ts audit
 *   bun tools/gitflow.ts finish            # closes the open feature/release/hotfix
 *   bun tools/gitflow.ts integrate         # merges the base INTO the work branch (conflicts resolved in the feature), then pushes
 *   bun tools/gitflow.ts install-hooks     # wires core.hooksPath → the shared
 *                                          # governed hooks (pre-commit blocks
 *                                          # direct commits on main/develop)
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const git = (args: string[]): { code: number; out: string } => {
  const r = spawnSync("git", args, { encoding: "utf8" });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

const die = (msg: string): never => {
  console.error(`gitflow: ${msg}`);
  process.exit(1);
};

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const current = () => lines(git(["branch", "--show-current"]).out)[0] ?? "";
const localBranches = () =>
  lines(git(["branch", "--format=%(refname:short)"]).out).filter((b) => !b.startsWith("*"));
const remoteBranches = () =>
  lines(git(["branch", "-r", "--format=%(refname:short)"]).out)
    .map((b) => b.replace(/^origin\//, ""))
    .filter((b) => b !== "origin" && b !== "HEAD" && b !== "HEAD -> main" && !b.startsWith("HEAD"));
const aheadOf = (base: string, branch: string) =>
  Number(lines(git(["rev-list", "--count", `${base}..${branch}`]).out)[0] ?? "0");
const exists = (ref: string) => git(["rev-parse", "--verify", "--quiet", ref]).code === 0;

const WIP = { test: (b: string) => b.startsWith("feature/") || b.startsWith("release/") || b.startsWith("hotfix/") };
const BASE: Record<string, string> = { feature: "develop", release: "main", hotfix: "main" };
const isLegalBranch = (b: string) => b === "main" || b === "develop" || WIP.test(b);

function audit(): number {
  const cur = current();
  const locals = localBranches();
  const remotes = remoteBranches();
  const open = locals.filter((b) => WIP.test(b));
  let bad = 0;

  console.log(`gitflow audit — ${process.cwd().replace(/\\/g, "/").split("/").pop()}`);
  console.log(`  current: ${cur || "(detached)"}`);
  console.log(`  local:   ${locals.join(", ") || "-"}`);
  console.log(`  remote:  ${remotes.join(", ") || "-"}`);

  const illegalLocal = locals.filter((b) => !isLegalBranch(b));
  const illegalRemote = remotes.filter((b) => !isLegalBranch(b));
  for (const b of illegalLocal) {
    bad++;
    console.log(`  ✗ ILLEGAL BRANCH: ${b} — only feature/*, release/*, hotfix/* are governed work branches`);
  }
  for (const b of illegalRemote) {
    bad++;
    console.log(`  ✗ ILLEGAL REMOTE BRANCH: ${b} — origin must carry only main/develop plus canonical work branches`);
  }

  // Parallel lanes era (user decision 2026-12-17): multiple open work branches
  // are the operating mode — lanes live in separate worktrees where contamination
  // is impossible by construction. Multiplicity is reported for visibility,
  // never a violation. Hygiene anomalies that survive: ORPHAN (landed, never
  // closed) and the sync information below.
  if (open.length > 1) {
    console.log(`  ℹ ${open.length} open work branches (${open.join(", ")}) — parallel lanes era: legal when each lane lives in its own worktree`);
  }
  for (const b of open) {
    const kind = b.split("/")[0];
    // ORPHAN = landed-but-never-closed: every commit is in the base AND the
    // tip is a strict ancestor (a finished base always grows a merge commit
    // past it). A branch sitting AT the base tip is fresh work, not an orphan.
    const sameTip = exists(BASE[kind])
      ? git(["rev-parse", b]).out.trim() === git(["rev-parse", BASE[kind]]).out.trim()
      : false;
    if (exists(BASE[kind]) && !sameTip && aheadOf(BASE[kind], b) === 0) {
      bad++;
      console.log(`  ✗ ORPHAN: ${b} is fully merged into ${BASE[kind]} — it should have been closed via gitflow finish. STOP and report.`);
    }
    // BASE SYNC — informational since the parallel-lanes era (2026-12-17):
    // the base legitimately advances through OTHER lanes' governed closes,
    // so a behind-base branch is the normal state of parallel work, never
    // proof of violation. Resync (merge the base in) is due before finish.
    const stale = exists(BASE[kind]) ? aheadOf(b, BASE[kind]) : 0;
    if (stale > 0) {
      console.log(
        `  ℹ BASE SYNC: ${BASE[kind]} has ${stale} commit(s) not in ${b} — normal in parallel lanes; ` +
          `merge the base into ${b} before its governed finish.`,
      );
    }
  }
  // Remote work branches are NOT a violation (user-ratified 2026-12-05):
  // the one-branch law is LOCAL workspace hygiene — origin legitimately
  // carries other devs' parallel feature branches. Reported for visibility
  // only. Your own open branch staying aligned is enforced by the
  // ahead/behind check below; deletion on close is guaranteed by finish.
  const remoteOpen = remotes.filter((b) => WIP.test(b));
  if (remoteOpen.length > 0) {
    console.log(`  · remote work branches (parallel work, not a violation): ${remoteOpen.join(", ")}`);
  }
  for (const b of ["main", "develop", ...open]) {
    if (!exists(b)) continue;
    const [behind, ahead] = (git(["rev-list", "--left-right", "--count", `origin/${b}...${b}`]).out.trim() || "0\t0").split(/\s+/).map(Number);
    if (ahead > 0) {
      bad++;
      console.log(`  ✗ ${b} is ${ahead} commit(s) AHEAD of origin — unpushed work (commit ⇒ push — origin must stay aligned)`);
    }
    if (behind > 0) console.log(`  ! ${b} is ${behind} commit(s) behind origin — sync needed`);
  }
  if (git(["status", "--porcelain"]).out.trim()) console.log("  ! uncommitted changes present");
  // The merge-only rule is enforced by the shared pre-commit hook — if it
  // is not wired, nothing physically stops a base commit (docs alone
  // never stopped anyone). Missing hook wiring is itself a violation.
  const hooksPath = git(["config", "core.hooksPath"]).out.trim();
  if (hooksPath !== "../primebrick-v3-sdk/tools/githooks") {
    bad++;
    console.log(
      `  ✗ core.hooksPath is "${hooksPath || "(unset)"}" — expected "../primebrick-v3-sdk/tools/githooks". ` +
        `Run: bun ../primebrick-v3-sdk/tools/gitflow.ts install-hooks`,
    );
  }
  if (bad === 0) console.log("  ✓ clean — develop + main (+ at most one open work branch)");
  return bad ? 1 : 0;
}

function installHooks(): number {
  // Relative to the worktree root (where hooks run): the canonical shared
  // hooks dir inside the sibling sdk repo — ONE copy, every repo wired.
  const HOOKS = "../primebrick-v3-sdk/tools/githooks";
  const top = git(["rev-parse", "--show-toplevel"]).out.trim();
  if (!top) die("cannot resolve worktree root");
  if (!existsSync(resolve(top, HOOKS, "pre-commit")))
    die(`hook file not found at ${resolve(top, HOOKS, "pre-commit")} — is the sdk repo checked out at ../primebrick-v3-sdk?`);
  if (git(["config", "core.hooksPath", HOOKS]).code !== 0) die("cannot set core.hooksPath");
  console.log(`gitflow: core.hooksPath → ${HOOKS} — direct commits on main/develop now blocked by the governed pre-commit`);
  return 0;
}

function finish(name?: string): number {
  const open = localBranches().filter((b) => WIP.test(b));
  if (open.length === 0) die("no open feature/release/hotfix branch — nothing to finish");
  const br = name
    ? open.find((b) => b === name || b === `feature/${name}` || b === `release/${name}` || b === `hotfix/${name}`)
    : open.length === 1
      ? open[0]
      : undefined;
  if (!br) die(`ambiguous: open branches are ${open.join(", ")} — pass the name explicitly`);
  const kind = br.split("/")[0];
  const base = BASE[kind];

  // ── version enforcement for release/hotfix — BEFORE anything irreversible.
  // docs/gitflow.md: the source at a tag MUST carry the matching package.json
  // version (CI reads the committed file, never the tag). A finish that would
  // tag drifted content is refused before the first checkout — enforcement at
  // construction time, not a check that can be skipped.
  let version: string | undefined;
  if (kind === "release" || kind === "hotfix") {
    version = br.split("/")[1];
    if (!version || !/^\d+\.\d+\.\d+$/.test(version))
      die(`${br}: branch name must carry an unprefixed semver — release/X.Y.Z (docs/gitflow.md)`);
    // git object paths are forward-slash by spec — normalize the Windows
    // backslash trap defensively, a misconfigured repo must not fail closed.
    // Resolution chain (2026-12-28, W-REL.1): explicit config wins; absent
    // config the sentinel is DETECTED at the branch tip — package.json for
    // TS repos, pyproject.toml for python ones. Per-clone human config was
    // repeated-setup fragility: enforcement detects, never asks.
    const configuredVersionFile = git(["config", "primebrick.versionfile"]).out.trim();
    let versionFile = configuredVersionFile;
    if (!versionFile) {
      if (git(["cat-file", "-e", `${br}:package.json`]).code === 0) versionFile = "package.json";
      else if (git(["cat-file", "-e", `${br}:pyproject.toml`]).code === 0) versionFile = "pyproject.toml";
      else if (git(["cat-file", "-e", `${br}:VERSION`]).code === 0) versionFile = "VERSION"; // Go-module sentinel (GO-W01b)
      else versionFile = "package.json"; // unreadable either way — the fail-closed error below stays honest
    }
    versionFile = versionFile.replace(/\\/g, "/");
    const raw = git(["show", `${br}:${versionFile}`]);
    if (raw.code !== 0) die(`${br}: cannot read ${versionFile} at branch tip`);
    // polyglot extraction (2026-12-17 — the governed close was impossible in
    // C#/Python repos: JSON-only parsing failed closed by design). The file
    // extension picks the language; anything else keeps the JSON contract.
    // Missing/unclear versions fail closed below — never guessed.
    let pkgVersion: string | undefined;
    if (versionFile.endsWith(".csproj")) {
      pkgVersion = raw.out.match(/<Version>([^<]+)<\/Version>/)?.[1]?.trim();
    } else if (versionFile === "VERSION") {
      pkgVersion = raw.out.trim() || undefined; // bare semver, the whole file
    } else if (versionFile.endsWith("pyproject.toml")) {
      pkgVersion = raw.out.match(/^version\s*=\s*"([^"]+)"/m)?.[1]?.trim();
    } else {
      try {
        pkgVersion = JSON.parse(raw.out).version;
      } catch {
        /* malformed json — treated as missing below */
      }
    }
    if (!pkgVersion) die(`${br}: ${versionFile} has no version field — the invariant cannot be verified, failing closed`);
    if (pkgVersion !== version)
      die(
        `${versionFile} is ${pkgVersion} but the branch declares ${version} — ` +
          `run version:auto on the branch, commit the bump, retry`,
      );
  }

  // Go module physics (GO-W01b): a branch tip carrying go.mod publishes
  // through the Go module protocol — the tag MUST be v-prefixed or the
  // toolchain will never resolve it. Everywhere else the bare form stands.
  const isGoModule = git(["cat-file", "-e", `${br}:go.mod`]).code === 0;
  const tagName = isGoModule && version ? `v${version}` : version;

  // ── idempotent sequence: every step detects whether it already ran, so a
  // finish that died mid-way (dirty tree, network, …) is simply re-run to
  // completion — never repaired by manual raw operations.
  const isAncestor = (a: string, b: string) => git(["merge-base", "--is-ancestor", a, b]).code === 0;
  const cleanOrDie = () => {
    if (git(["status", "--porcelain"]).out.trim()) die("uncommitted changes — commit or stash first");
  };

  // step 1 — merge into base (skipped when a previous run already completed it)
  if (!isAncestor(br, base)) {
    const cur = current();
    if (cur !== base && git(["checkout", base]).code !== 0) die(`cannot checkout ${base}`);
    cleanOrDie();
    const m = git(["merge", "--no-ff", br, "-m", `Merge branch '${br}'`]);
    if (m.code !== 0) {
      git(["merge", "--abort"]);
      die(`merge of ${br} into ${base} conflicts — resolve manually, closing aborted:\n${m.out.trim().slice(0, 400)}`);
    }
  }

  // step 2 — release/hotfix: tag the base tip (verified, never silently moved),
  // push base with tags, back-merge into develop. feature/arch: push develop.
  if (kind === "release" || kind === "hotfix") {
    const baseTip = git(["rev-parse", base]).out.trim();
    if (exists(tagName!)) {
      const peeled = git(["rev-parse", `${tagName}^{}`]).out.trim();
      if (peeled !== baseTip)
        die(
          `tag ${tagName} exists but points at ${peeled.slice(0, 8)} instead of the ${base} tip ${baseTip.slice(0, 8)} — ` +
            `tags are never moved silently; resolve manually`,
        );
    } else if (git(["tag", tagName!, base]).code !== 0) die(`tag ${tagName} failed`);
    if (git(["push", "origin", base, "--tags"]).code !== 0) die("push main --tags failed");

    if (!isAncestor("main", "develop")) {
      const cur = current();
      if (cur !== "develop" && git(["checkout", "develop"]).code !== 0)
        die("checkout develop for back-merge failed — resolve the tree state and simply re-run finish: it resumes");
      cleanOrDie();
      if (git(["merge", "--no-ff", "main", "-m", `Merge branch 'main' into develop`]).code !== 0)
        die("back-merge main→develop conflicts — resolve manually, then re-run finish: it resumes");
    }
  }
  if (git(["push", "origin", "develop"]).code !== 0) die("push develop failed");

  // step 3 — branch disappears, local AND remote (both no-ops when already gone).
  // a resumed run may never have left the work branch — move off it first.
  if (localBranches().includes(br)) {
    if (current() === br && git(["checkout", base]).code !== 0) die(`cannot leave ${br} for deletion`);
    const d = git(["branch", "-d", br]);
    if (d.code !== 0) git(["branch", "-D", br]);
  }
  if (remoteBranches().includes(br)) git(["push", "origin", "--delete", br]);

  console.log(`gitflow: closed ${br} → merged into ${base}, pushed, deleted local+remote`);
  return audit();
}

/**
 * integrate — the governed base-into-branch resync (SmartGit "Integrate
 * Develop", user directive 2026-12-25): merge the base INTO the open work
 * branch so conflicts are resolved in the feature, never in the base.
 *
 * Sequence (idempotent — a conflict-interrupted run is resumed by simply
 * re-running after the resolution commit):
 *   fetch origin → refuse a dirty tree → merge origin/<base> into the work
 *   branch → on conflict: the merge stays in progress, the lane resolves by
 *   hand (that judgment is the point of the operation — never auto-resolved)
 *   → on a clean merge: push the work branch (commit ⇒ push).
 *
 * The merge source is origin/<base>, never the local base ref: the local
 * base legitimately lags behind in parallel-lanes operation and the truth
 * of "what the fleet has already landed" lives on origin.
 */
function integrate(name?: string): number {
  const open = localBranches().filter((b) => WIP.test(b));
  if (open.length === 0) die("no open feature/release/hotfix branch — nothing to integrate into");
  const br = name
    ? open.find((b) => b === name || b === `feature/${name}` || b === `release/${name}` || b === `hotfix/${name}`)
    : open.length === 1
      ? open[0]
      : undefined;
  if (!br) die(`ambiguous: open branches are ${open.join(", ")} — pass the name explicitly`);
  const kind = br.split("/")[0];
  const base = BASE[kind];
  const baseRef = `origin/${base}`;

  // The integration truth is what origin carries — fetch first, always.
  if (git(["fetch", "origin", base]).code !== 0) die(`fetch origin ${base} failed — cannot integrate against a stale truth`);
  if (!exists(baseRef)) die(`${baseRef} not found after fetch — the base branch must exist on origin`);

  // Mid-merge state machine: a previous conflicted integrate left MERGE_HEAD.
  // Resolution is the lane's judgment — once committed, re-running completes
  // the governed path (push). An unmerged in-progress state is reported,
  // never touched.
  // MERGE_HEAD resolution is the universal check — correct in worktrees too,
  // where .git is a pointer file and filesystem probes lie by construction.
  const mergeInProgress = git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).code === 0;
  if (mergeInProgress) {
    const unmerged = lines(git(["diff", "--name-only", "--diff-filter=U"]).out);
    if (unmerged.length > 0) {
      die(
        `merge in progress with ${unmerged.length} unresolved conflict(s): ${unmerged.slice(0, 5).join(", ")} — ` +
          `resolve them IN THE FEATURE (edit, git add), commit the resolution, then re-run integrate to push. ` +
          `Never resolve in the base. To abandon: git merge --abort`,
      );
    }
    die("merge in progress, conflicts resolved but uncommitted — commit the resolution, then re-run integrate to push");
  }

  const cur = current();
  if (cur !== br && git(["checkout", br]).code !== 0) die(`cannot checkout ${br}`);
  if (git(["status", "--porcelain"]).out.trim()) die("uncommitted changes — commit or stash first");

  if (isAncestorRef(baseRef, br)) {
    console.log(`gitflow: ${br} already contains ${baseRef} — nothing to integrate`);
  } else {
    const m = git(["merge", "--no-ff", baseRef, "-m", `Merge branch '${base}' into ${br}`]);
    if (m.code !== 0) {
      // The merge is LEFT IN PROGRESS by design: conflict resolution is the
      // lane's judgment, exercised in the feature branch — never auto-ours,
      // never auto-theirs, never aborted away.
      console.log(`gitflow: conflicts integrating ${baseRef} into ${br} — merge left in progress.`);
      console.log(`  resolve the conflicted files, git add them, commit, then re-run: bun tools/gitflow.ts integrate`);
      console.log(`  to abandon the integration entirely: git merge --abort`);
      return 1;
    }
    console.log(`gitflow: integrated ${baseRef} into ${br}`);
  }

  // Push the integrated branch — commit ⇒ push is not optional, and an
  // integrated-but-unpushed branch is invisible to the other lanes.
  if (!remoteBranches().includes(br)) {
    if (git(["push", "-u", "origin", br]).code !== 0) die(`push ${br} failed`);
  } else if (git(["push", "origin", br]).code !== 0) die(`push ${br} failed`);
  console.log(`gitflow: ${br} pushed — integration complete`);
  return 0;
}
function isAncestorRef(a: string, b: string): boolean {
  return git(["merge-base", "--is-ancestor", a, b]).code === 0;
}

const cmd = process.argv[2];
if (cmd === "audit") process.exit(audit());
if (cmd === "finish") process.exit(finish(process.argv[3]));
if (cmd === "integrate") process.exit(integrate(process.argv[3]));
if (cmd === "install-hooks") process.exit(installHooks());
die("usage: gitflow audit | gitflow finish [branch] | gitflow integrate [branch] | gitflow install-hooks");
