#!/usr/bin/env node
/**
 * verify-release-invariant — the server-side publish gate.
 *
 * Runs as the FIRST step of every tag-triggered workflow. The governed
 * invariant (docs/gitflow.md): the source at tag X.Y.Z MUST carry a
 * package.json whose version IS X.Y.Z — CI reads the committed file,
 * never the tag. A drifted tag must never produce artifacts: this script
 * fails the workflow BEFORE any build/publish step runs.
 *
 * Version resolution:
 *   - single-package repo: root package.json carries the version
 *   - monorepo container (root package.json without a version field):
 *     the first direct subdirectory in alphabetical order carrying a
 *     package.json with a version is the sentinel — the same discovery
 *     convention as scripts/version-sync.mjs; services are version-synced
 *     identical by construction
 *
 * Environment: GITHUB_REF_NAME (the tag) — set by GitHub Actions.
 * Everything fails CLOSED: missing context, unreadable files, malformed
 * tags — an unverifiable invariant is a violated invariant.
 */

import fs from "node:fs";
import path from "node:path";

function fail(msg) {
  console.error(`release-invariant: *** PUBLISH GATE FAILED ***`);
  console.error(`release-invariant: ${msg}`);
  console.error(`release-invariant: the source at a tag MUST carry the matching package.json version —`);
  console.error(`release-invariant: the tag is drifted content and must never produce artifacts.`);
  process.exit(1);
}

const tag = process.env.GITHUB_REF_NAME || (process.env.GITHUB_REF || "").replace(/^refs\/tags\//, "");

if (!tag) {
  fail("no tag context — GITHUB_REF_NAME is unset; this script gates tag-triggered workflows only");
}
if (!/^\d+\.\d+\.\d+$/.test(tag)) {
  fail(`tag '${tag}' is not an unprefixed semver X.Y.Z — malformed refs never pass`);
}

function readVersion(pkgPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : null;
  } catch {
    return null;
  }
}

const root = process.cwd();
const rootPkgPath = path.join(root, "package.json");
let version = fs.existsSync(rootPkgPath) ? readVersion(rootPkgPath) : null;
let source = "package.json";

if (!version) {
  // monorepo container — sentinel discovery mirrors scripts/version-sync.mjs
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const candidates = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => !n.startsWith(".") && !["node_modules", "scripts", "docs", "temp"].includes(n))
    .sort();
  for (const dir of candidates) {
    const pkgPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(pkgPath)) continue;
    const v = readVersion(pkgPath);
    if (v) {
      version = v;
      source = `${dir}/package.json`;
      break;
    }
  }
}

if (!version) {
  fail(`cannot read any version — no package.json version found in ${root} or its service subdirectories`);
}

if (version !== tag) {
  fail(`tag '${tag}' but ${source} is '${version}' — the invariant is violated`);
}

console.log(`release-invariant: ✓ tag ${tag} == ${source} version — publish may proceed`);
process.exit(0);
