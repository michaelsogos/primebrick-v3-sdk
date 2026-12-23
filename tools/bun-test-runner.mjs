#!/usr/bin/env node
/**
 * bun-test-runner — the canonical sdk test harness (harness migration
 * vitest→bun test, arch-dynamic-port-fabric lane). Runs every test file in
 * PROCESS ISOLATION with a hard timeout: one file's crash (measured: bun
 * 1.1.0 can core-dump on the http shard) never takes the suite down, and
 * per-file truth is machine-readable — the ratchet checker consumes it.
 *
 * Usage: bun tools/bun-test-runner.mjs [--workers N] [--out report.json]
 *        [--files glob-ish-substring ...]
 *
 * Exit 0 when every measured file is green, 1 otherwise — the ratchet
 * checker (tools/check-test-ratchet.mjs) is the migration-debt gate on top;
 * this runner is the neutral measurement instrument and never lies about
 * reality.
 */
import { readdirSync, writeFileSync, statSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const workers = args.includes("--workers") ? Number(args[args.indexOf("--workers") + 1]) : 6;
const outPath = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
const filters = args.includes("--files") ? args.slice(args.indexOf("--files") + 1).filter((a) => !a.startsWith("--")) : [];

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry.startsWith(".")) continue;
      yield* walk(full);
    } else if (/\.(test|spec)\.ts$/.test(entry)) {
      yield full;
    }
  }
}

const roots = ["src", "tools"].filter((r) => { try { statSync(r); return true; } catch { return false; } });
let files = roots.flatMap((r) => [...walk(r)]).sort();
if (filters.length > 0) files = files.filter((f) => filters.some((x) => f.includes(x)));

function runOne(file) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("bun", ["test", "--timeout", "5000", file], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let timedOut = false;
    const killer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 120_000);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => {
      clearTimeout(killer);
      const pass = (out.match(/^\s*(\d+) pass/m)?.[1] ?? null);
      const fail = (out.match(/^\s*(\d+) fail/m)?.[1] ?? null);
      const loadCrash = /error:|panic|Aborted|core/.test(out) && pass === null;
      resolve({
        file,
        pass: pass === null ? 0 : Number(pass),
        fail: fail === null ? 0 : Number(fail),
        exit_code: code,
        timed_out: timedOut,
        load_crash: loadCrash || timedOut || (code !== 0 && pass === null),
        ms: Date.now() - started,
      });
    });
  });
}

const results = [];
let cursor = 0;
async function worker() {
  while (cursor < files.length) {
    const i = cursor++;
    results[i] = await runOne(files[i]);
    const r = results[i];
    const mark = r.fail > 0 || r.load_crash ? "FAIL" : "ok";
    process.stderr.write(`[${i + 1}/${files.length}] ${mark} ${r.file} (${r.pass}p ${r.fail}f)\n`);
  }
}
await Promise.all(Array.from({ length: workers }, worker));

const totals = {
  files: results.length,
  green: results.filter((r) => r.fail === 0 && !r.load_crash).length,
  red: results.filter((r) => r.fail > 0 || r.load_crash).length,
  pass: results.reduce((a, r) => a + r.pass, 0),
  fail: results.reduce((a, r) => a + r.fail, 0),
};
const report = { measured_at: new Date().toISOString(), totals, results };
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 1));
}
console.log(`totals: files=${totals.files} green=${totals.green} red=${totals.red} tests pass=${totals.pass} fail=${totals.fail}`);
process.exit(totals.red === 0 ? 0 : 1);
