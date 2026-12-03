/**
 * github-rulesets definitions E2E — the server-side hygiene layer.
 *
 * The end-user results these definitions must produce once applied:
 *
 *   TAG ruleset "governed-release-tags":
 *     - v-prefixed / non-semver tags rejected BY GITHUB (even with
 *       --no-verify client-side) — the historical contamination becomes
 *       impossible at the server
 *     - tag updates and deletions rejected for EVERYONE (no bypass) —
 *       "never move tags silently" enforced server-side; remediation is a
 *       deliberate visible act (edit the ruleset), never a casual push
 *
 *   BRANCH ruleset "governed-base-branches" on main+develop:
 *     - force pushes rejected — the ledger is append-only
 *     - branch deletion rejected
 *     - explicitly NO linear-history (the flow uses --no-ff merge commits)
 *       and NO pull-request requirement (the governed direct-push flow
 *       would break — TIC evidence: checks attach to commit shas)
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SDK_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOOL = join(SDK_ROOT, "tools", "github-rulesets.ts");

function definitions() {
  // the tool exposes its definitions for inspection: --print-definitions
  const r = spawnSync("bun", [TOOL, "--print-definitions"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`tool failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

describe("github-rulesets definitions", () => {
  it("produces exactly two rulesets per repo: tag protection and base-branch protection", () => {
    const defs = definitions();
    expect(defs.rulesets).toHaveLength(2);
    const targets = defs.rulesets.map((r: { target: string }) => r.target).sort();
    expect(targets).toEqual(["branch", "tag"]);
  });

  it("the tag ruleset enforces total immutability — the semver-shape rule is Enterprise-gated (probed 422)", () => {
    const defs = definitions();
    const tag = defs.rulesets.find((r: { target: string }) => r.target === "tag");
    expect(tag.name).toBe("governed-release-tags");
    expect(tag.enforcement).toBe("active");
    const types = tag.rules.map((r: { type: string }) => r.type);
    expect(types).toContain("update");
    expect(types).toContain("deletion");
    // immutability for everyone — no bypass actors at all
    expect(tag.bypass_actors ?? []).toHaveLength(0);
    // tag_name_pattern is GitHub-Enterprise-gated — probed empirically
    // 2026-12-03: 422 Invalid rule on free personal repos, same for
    // commit_message_pattern. The semver shape stays enforced by the
    // pre-push hook client-side + the numeric-only CI tag trigger.
    expect(types).not.toContain("tag_name_pattern");
  });

  it("the branch ruleset protects main+develop with force-push and deletion blocks — and nothing that breaks the flow", () => {
    const defs = definitions();
    const branch = defs.rulesets.find((r: { target: string }) => r.target === "branch");
    expect(branch.name).toBe("governed-base-branches");
    const types = branch.rules.map((r: { type: string }) => r.type);
    expect(types).toContain("non_fast_forward");
    expect(types).toContain("deletion");
    // NEVER these — proven incompatible with the governed direct-push merge flow
    expect(types).not.toContain("required_linear_history");
    expect(types).not.toContain("pull_request");
    expect(types).not.toContain("required_status_checks");
    // targets exactly main and develop
    const includes = branch.conditions.ref_name.include;
    expect(includes.some((i: string) => i.includes("main"))).toBe(true);
    expect(includes.some((i: string) => i.includes("develop"))).toBe(true);
  });

  it("covers exactly the 7 governed repos — GitHub names, NOT local dir names (dal=v3-dal, us=v3-microservices, be=v3-backend, fe=v3-frontend — the mismatch cost a 404 debugging round)", () => {
    const defs = definitions();
    expect(defs.repos).toHaveLength(7);
    expect(defs.repos).toContain("primebrick-v3-core");
    expect(defs.repos).toContain("primebrick-v3-frontend");
  });
});
