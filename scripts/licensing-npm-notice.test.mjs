import test from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sdkRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const parent = dirname(sdkRoot);
const libs = [
  ["primebrick-v3-sdk", "../primebrick-v3-sdk", "npm-sdk"],
  ["primebrick-dal-v3", "../primebrick-dal-v3", "npm-dal-pg"],
  ["primebrick-v3-ui", "../primebrick-v3-ui", "npm-ui"],
  ["primebrick-v3-core", "../primebrick-v3-core", "npm-core"],
  ["primebrick-decimal", "../primebrick-decimal", "npm-decimal"],
];

const PACK_FILES = [
  "NOTICE",
  "THIRD-PARTY-NOTICES.md",
  "licensing-manifest.json",
  "licensing-sbom.spdx.json",
  "licenses/",
];

for (const [repo, importer, artifact] of libs) {
  const dir = join(parent, repo);
  const zeroDep = artifact === "npm-decimal";

  test(`${repo}: NOTICE wiring + committed artifacts coherent for ${artifact}`, () => {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    assert.equal(
      pkg.scripts["generate:licenses"],
      `bun ../primebrick-v3-sdk/tools/licensing/cli.ts --lockfile ../primebrick-workspace/pnpm-lock.yaml --importer ${importer} --artifact ${artifact} --node-modules ../primebrick-workspace/node_modules --out . && node -e "require('node:fs').copyFileSync('THIRD-PARTY-NOTICES.md','NOTICE')"`,
    );
    assert.match(pkg.scripts.prebuild, /(?:^|&&\s*)pnpm generate:licenses(?:\s*&&|$)/);
    for (const fileEntry of PACK_FILES) assert.ok(pkg.files.includes(fileEntry), `${repo}: package.json files must include ${fileEntry}`);

    for (const f of ["THIRD-PARTY-NOTICES.md", "licensing-manifest.json", "licensing-sbom.spdx.json", "NOTICE"]) {
      assert.equal(existsSync(join(dir, f)), true, `${repo}/${f} must exist`);
    }

    assert.equal(
      readFileSync(join(dir, "NOTICE"), "utf8"),
      readFileSync(join(dir, "THIRD-PARTY-NOTICES.md"), "utf8"),
      `${repo}: NOTICE must be byte-identical to THIRD-PARTY-NOTICES.md (regenerate)`,
    );

    const manifest = JSON.parse(readFileSync(join(dir, "licensing-manifest.json"), "utf8"));
    assert.equal(manifest.artifact, artifact);
    const notices = readFileSync(join(dir, "THIRD-PARTY-NOTICES.md"), "utf8");
    assert.match(notices, new RegExp(`^# THIRD-PARTY NOTICES — ${artifact}$`, "m"));

    if (zeroDep) {
      assert.deepEqual(manifest.packages, []);
      assert.match(notices, /This distribution has no third-party runtime dependencies\./);
      assert.doesNotMatch(notices, /The third-party components listed below/);
    } else {
      assert.ok(manifest.packages.length > 0);
      assert.equal(existsSync(join(dir, "licenses")), true, `${repo}/licenses must exist`);
    }

    assert.ok(Array.isArray(manifest.platformExcluded), `${repo}: manifest must expose platformExcluded`);
    if (artifact === "npm-ui") assert.ok(manifest.platformExcluded.length > 0, "npm-ui must classify esbuild/img-style optional os/cpu packages as a class");
    if (manifest.platformExcluded.length > 0) {
      assert.match(notices, /## Optional platform-specific packages/);
      assert.match(notices, /selected by the consuming platform at install time/);
    }
    const packageKeys = new Set(manifest.packages.map((p) => `${p.name}@${p.version}`));
    for (const excluded of manifest.platformExcluded) {
      assert.equal(packageKeys.has(`${excluded.name}@${excluded.version}`), false, `${repo}: excluded platform package must not also be in the runtime closure`);
    }

    const referenced = new Set([...notices.matchAll(/licenses\/([^\s)]+\.txt)/g)].map((m) => m[1]));
    const emitted = existsSync(join(dir, "licenses")) ? new Set(readdirSync(join(dir, "licenses"))) : new Set();
    for (const ref of referenced) assert.ok(emitted.has(ref), `${repo}: licenses/${ref} referenced but not emitted`);
  });

  test(`${repo}: npm consumer tarball carries the complete licensing artifact set`, () => {
    const output = execSync("npm pack --dry-run --ignore-scripts --json", {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pack = JSON.parse(output)[0];
    const paths = new Set(pack.files.map((f) => f.path));
    for (const fileEntry of PACK_FILES.filter((f) => f !== "licenses/")) {
      assert.ok(paths.has(fileEntry), `${repo}: npm tarball must contain ${fileEntry}`);
    }

    const licensesDir = join(dir, "licenses");
    if (existsSync(licensesDir)) {
      for (const file of readdirSync(licensesDir)) {
        assert.ok(paths.has(`licenses/${file}`), `${repo}: npm tarball must contain licenses/${file}`);
      }
    }
    if (!zeroDep) assert.ok([...paths].some((p) => p.startsWith("licenses/")), `${repo}: npm tarball must carry referenced license texts`);
  });
}
