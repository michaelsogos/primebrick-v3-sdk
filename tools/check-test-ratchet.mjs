#!/usr/bin/env node
/**
 * check-test-ratchet — the migration-debt enforcement gate (harness
 * migration vitest→bun test, arch-dynamic-port-fabric lane).
 *
 * Reads tools/test-ratchet.json — the ratified manifest of files that are
 * KNOWN-red under bun test, each with its friction class — and a fresh
 * measurement produced by bun-test-runner.mjs. Fails (exit 1) when:
 *
 *   1. a file NOT in the manifest is red — new migration friction appeared
 *      (or a real regression: either way, it must be ratified or repaired);
 *   2. a file IN the manifest is green — the debt shrank: the manifest must
 *      shrink with it (the ratchet only tightens, never loosens silently);
 *   3. a manifest entry names a file that no longer exists — stale debt.
 *
 * Usage: bun tools/check-test-ratchet.mjs <report.json> [--ratchet <path>]
 * (`--ratchet` overrides the manifest location — the default is the manifest
 * co-located with this checker; the override exists for fixture testing).
 */
import { readFileSync, existsSync } from "node:fs";

const argv = process.argv.slice(2);
const reportPath = argv[0];
if (!reportPath || !existsSync(reportPath)) {
  console.error("usage: bun tools/check-test-ratchet.mjs <report.json> [--ratchet <path>] — run bun-test-runner first");
  process.exit(2);
}
const ratchetPath = argv.includes("--ratchet")
  ? argv[argv.indexOf("--ratchet") + 1]
  : new URL("./test-ratchet.json", import.meta.url).pathname;
const report = JSON.parse(readFileSync(reportPath, "utf8"));
const ratchet = JSON.parse(readFileSync(ratchetPath, "utf8"));

const knownRed = new Map(ratchet.known_red.map((e) => [e.file, e]));
const violations = [];

for (const r of report.results) {
  const red = r.fail > 0 || r.load_crash;
  const known = knownRed.get(r.file);
  // Vacuous-green gate: a file that measured NOTHING (0 pass, 0 fail, no
  // crash) verified nothing — skip-guarded live specs skip when the infra
  // network is detached, and a file can also die silently at load. Either
  // way counting it green is a lie the operator cannot see. The canonical
  // measure runs with the infra network attached; vacuous means the canon
  // was violated. Partial measurement (pass > 0) IS measurement.
  const vacuous = r.pass === 0 && r.fail === 0 && !r.load_crash;
  if (vacuous) {
    violations.push(`VACUOUS GREEN: ${r.file} measured nothing (0 pass, 0 fail) — the verification DID NOT HAPPEN: attach the infra network (live specs skip when detached) or investigate a silent load death`);
  }
  if (red && !known) {
    violations.push(`UNRATIFIED RED: ${r.file} (${r.fail} fail${r.load_crash ? ", load crash" : ""}) — repair it or ratify it into the manifest with its friction class`);
  }
  if (!red && known) {
    violations.push(`RATCHET SHRINK PENDING: ${r.file} is GREEN but still listed in the manifest — remove the entry, the debt is repaid`);
  }
  if (known) knownRed.delete(r.file);
}
for (const [file] of knownRed) {
  violations.push(`STALE MANIFEST ENTRY: ${file} is in the ratchet but was not measured — file missing or renamed`);
}

if (violations.length > 0) {
  console.error(`ratchet violations (${violations.length}):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}
console.log(`ratchet holds: ${report.totals.red} known-red file(s) match the manifest exactly, zero unratified red`);
process.exit(0);
