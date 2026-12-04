#!/usr/bin/env bun
/**
 * github-rulesets — applies the governed server-side hygiene layer to all
 * 7 repos, idempotently, via the GitHub REST API.
 *
 * Two rulesets per repo (TIC evidence — docs/gitflow.md and the slice-9
 * analysis in ai-plans/governed-release-automation.md):
 *
 *   governed-release-tags (target: tag)
 *     - update + deletion restricted, NO bypass actors — tags are
 *       immutable for everyone; remediation is a deliberate visible act
 *       (edit the ruleset in the UI), never a casual push
 *       (tag_name_pattern semver-shape is GitHub-Enterprise-gated — probed
 *       empirically 2026-12-03: 422 on free personal repos. v-prefix
 *       protection stays in the pre-push hook + the numeric-only CI tag
 *       trigger, which makes v-tags inert by construction)
 *
 *   governed-base-branches (target: branch, refs main+develop)
 *     - non_fast_forward — the ledger is append-only
 *     - deletion restricted
 *     - NEVER linear-history / pull-request / required-status-checks —
 *       proven incompatible with the governed local-merge direct-push
 *       flow (checks attach to commit shas; a fresh local merge commit
 *       has none at push time)
 *
 * The content invariant (tag == package.json version) is NOT here —
 * rulesets never inspect content; that layer lives in the pre-push hook
 * and in verify-release-invariant.mjs inside tag-triggered CI.
 *
 * Usage:
 *   GITHUB_TOKEN=... bun tools/github-rulesets.ts [--repo <name>]  # apply
 *   bun tools/github-rulesets.ts --print-definitions               # inspect
 *
 * The token is read from the environment only — never written anywhere.
 * Apply order: pilot first (--repo primebrick-v3-core), verify in the UI,
 * then the full run.
 */

import { spawnSync } from "node:child_process";

const OWNER = "michaelsogos";
const REPOS = [
  "primebrick-v3",
  "primebrick-v3-core",
  "primebrick-v3-dal",
  "primebrick-v3-sdk",
  "primebrick-v3-ui",
  "primebrick-v3-microservices",
  "primebrick-v3-backend",
  "primebrick-v3-frontend",
];

function buildDefinitions() {
  return {
    repos: REPOS,
    rulesets: [
      {
        name: "governed-release-tags",
        target: "tag",
        enforcement: "active",
        bypass_actors: [],
        conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
        rules: [
          { type: "update" },
          { type: "deletion" },
        ],
      },
      {
        name: "governed-work-branch-names",
        target: "branch",
        enforcement: "active",
        bypass_actors: [],
        conditions: {
          ref_name: {
            include: ["~ALL"],
            exclude: [
              "refs/heads/main",
              "refs/heads/develop",
              "refs/heads/feature/*",
              "refs/heads/release/*",
              "refs/heads/hotfix/*",
            ],
          },
        },
        rules: [{ type: "creation" }],
      },
      {
        name: "governed-base-branches",
        target: "branch",
        enforcement: "active",
        bypass_actors: [],
        conditions: { ref_name: { include: ["refs/heads/main", "refs/heads/develop"], exclude: [] } },
        rules: [{ type: "non_fast_forward" }, { type: "deletion" }],
      },
    ],
  };
}

interface ApiResult {
  code: number;
  body: string;
}

function api(method: string, path: string, token: string, payload?: object): ApiResult {
  const args = [
    "-s",
    "-o",
    "-",
    "-w",
    "\n%{http_code}",
    "-X",
    method,
    "-H",
    "Accept: application/vnd.github+json",
    "-H",
    `Authorization: Bearer ${token}`,
    "-H",
    "X-GitHub-Api-Version: 2022-11-28",
  ];
  if (payload) {
    args.push("-H", "Content-Type: application/json", "-d", JSON.stringify(payload));
  }
  args.push(`https://api.github.com${path}`);
  const r = spawnSync("curl", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}`;
  const splitAt = out.lastIndexOf("\n");
  return { code: Number(out.slice(splitAt + 1).trim()) || 0, body: out.slice(0, splitAt) };
}

function die(msg: string): never {
  console.error(`github-rulesets: ${msg}`);
  process.exit(1);
}

function applyRepo(repo: string, token: string, defs: ReturnType<typeof buildDefinitions>): void {
  const list = api("GET", `/repos/${OWNER}/${repo}/rulesets`, token);
  if (list.code !== 200) die(`${repo}: cannot list rulesets (HTTP ${list.code}) — token missing repo administration?`);
  let existing: { id: number; name: string }[] = [];
  try {
    existing = JSON.parse(list.body);
  } catch {
    die(`${repo}: malformed rulesets listing`);
  }

  for (const def of defs.rulesets) {
    const found = existing.find((e) => e.name === def.name);
    if (found) {
      const r = api("PUT", `/repos/${OWNER}/${repo}/rulesets/${found.id}`, token, def);
      if (r.code !== 200) die(`${repo}: update of ${def.name} failed (HTTP ${r.code}): ${r.body.slice(0, 300)}`);
      console.log(`github-rulesets: ${repo}: updated ${def.name} (id ${found.id})`);
    } else {
      const r = api("POST", `/repos/${OWNER}/${repo}/rulesets`, token, def);
      if (r.code !== 201 && r.code !== 200) die(`${repo}: create of ${def.name} failed (HTTP ${r.code}): ${r.body.slice(0, 300)}`);
      console.log(`github-rulesets: ${repo}: created ${def.name}`);
    }
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const defs = buildDefinitions();

  if (args.includes("--print-definitions")) {
    console.log(JSON.stringify(defs, null, 2));
    return 0;
  }

  const token = process.env.GITHUB_TOKEN;
  if (!token) die("GITHUB_TOKEN is not set — the token is read from the environment only, never written anywhere");

  const repoIdx = args.indexOf("--repo");
  const targets = repoIdx !== -1 ? [args[repoIdx + 1]] : REPOS;
  for (const repo of targets) {
    if (!REPOS.includes(repo) && repoIdx !== -1) console.log(`github-rulesets: warning — ${repo} is not in the governed set`);
    applyRepo(repo, token, defs);
  }
  console.log(`github-rulesets: done — ${targets.length} repo(s) applied`);
  return 0;
}

process.exit(await main());
