/**
 * licensing CLI — end-to-end artifact emission for ONE artifact.
 *
 *   bun tools/licensing/cli.ts --lockfile <path> --importer <path> \
 *     --artifact <name> --os linux --cpu x64 --node-modules <dir> --out <dir>
 *
 * Gate semantics are enforcement-grade: any policy violation — including a
 * missing license TEXT for copyleft/font families — means no artifact set is
 * written. A compliance document that ships with silent gaps is worse than
 * none; the build must fail instead.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePnpmLock, computeClosureDetailed } from './lockfile';
import { buildInstallIndex, resolvePackageMeta } from './resolve';
import { licenseFileName, runEngine, type AssertionEntry, type PackageInput } from './engine';
import { deriveSelfLicense } from './self-license';

export interface CliOptions {
  lockfile: string;
  importer: string;
  artifact: string;
  os?: string;
  browser?: boolean;
  cpu?: string;
  nodeModulesDir: string;
  outDir: string;
  selfLicense?: string;
}

export interface CliResult {
  ok: boolean;
  violations: string[];
  warnings: string[];
  filesWritten: string[];
}

const TEXT_REQUIRED_FAMILIES = new Set(['weak-copyleft', 'lgpl', 'strong-copyleft', 'font']);

function licenseString(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { type?: unknown }).type === 'string')
    return (raw as { type: string }).type;
  if (Array.isArray(raw) && raw.length > 0) return licenseString(raw[0]);
  return undefined;
}

/** npm exact-version metadata port — zero-dep native fetch, composition-root only. */
async function npmRegistryFetcher(name: string, version: string): Promise<{ license?: string } | null> {
  const encodedName = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const res = await fetch(`https://registry.npmjs.org/${encodedName}/${encodeURIComponent(version)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`npm registry HTTP ${res.status}`);
  const doc = (await res.json()) as { license?: unknown; licenses?: unknown };
  const license = licenseString(doc.license) ?? licenseString(doc.licenses);
  return license ? { license } : null;
}

const ASSERTION_TEXT_EXTENSIONS = new Set(['.txt', '.md']);

/**
 * Brick-developer assertion lane — composition-root loading. The file lives
 * in the brick root next to its package.json; enforcement is construction
 * grade: malformed json, missing/binary/escaped text material means no
 * artifacts at all, never silent degradation.
 */
function loadAssertions(importerDir: string): { assertions: AssertionEntry[]; texts: Map<string, string>; violations: string[] } {
  const file = join(importerDir, 'licensing-assertions.json');
  const out = { assertions: [] as AssertionEntry[], texts: new Map<string, string>(), violations: [] as string[] };
  if (!existsSync(file)) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    out.violations.push(`licensing-assertions.json: malformed JSON — ${error instanceof Error ? error.message : String(error)}`);
    return out;
  }
  const list = (parsed as { assertions?: unknown })?.assertions;
  if (!Array.isArray(list)) {
    out.violations.push('licensing-assertions.json: missing "assertions" array — the file must declare an assertions list, even when empty');
    return out;
  }
  for (const raw of list) {
    const entry = raw as Partial<AssertionEntry> & { textPath?: unknown };
    const match = typeof entry.match === 'string' ? entry.match : '';
    const license = typeof entry.license === 'string' ? entry.license : '';
    const reason = typeof entry.reason === 'string' ? entry.reason : '';
    const textPath = typeof entry.textPath === 'string' ? entry.textPath : '';
    const label = `assertion entry "${match || '(unnamed)'}"`;
    if (!textPath) {
      out.violations.push(`${label}: missing textPath — the publishable license material path is mandatory`);
      continue;
    }
    if (textPath.startsWith('/') || /^[A-Za-z]:/.test(textPath) || textPath.split(/[\\/]/).includes('..')) {
      out.violations.push(`${label}: textPath "${textPath}" escapes the brick root — assertion material must live inside the brick`);
      continue;
    }
    const ext = textPath.slice(textPath.lastIndexOf('.')).toLowerCase();
    if (!ASSERTION_TEXT_EXTENSIONS.has(ext)) {
      out.violations.push(`${label}: textPath "${textPath}" is not a text file (.txt/.md) — publishable material is text-only by governance, never binary`);
      continue;
    }
    const abs = join(importerDir, textPath);
    if (!existsSync(abs)) {
      out.violations.push(`${label}: textPath "${textPath}" does not exist in the brick — assertion without material is not evidence`);
      continue;
    }
    const content = readFileSync(abs, 'utf8');
    if (content.includes('\0')) {
      out.violations.push(`${label}: textPath "${textPath}" contains NUL bytes — binary material is forbidden in the assertion lane`);
      continue;
    }
    out.assertions.push({ match, license, reason });
    out.texts.set(match, content);
  }
  return out;
}

export async function runCli(opts: CliOptions): Promise<CliResult> {
  const lock = parsePnpmLock(readFileSync(opts.lockfile, 'utf8'));
  const closureResult = computeClosureDetailed(lock, opts.importer, { os: opts.os, cpu: opts.cpu, browser: opts.browser });
  const closure = closureResult.packages;
  const idx = buildInstallIndex(opts.nodeModulesDir);

  const licenseTexts = new Map<string, string>();
  const packages: PackageInput[] = closure.map((p) => {
    const key = `${p.name}@${p.version}`;
    const dir = idx.lookup(p.name, p.version);
    const meta = dir ? resolvePackageMeta(dir) : {};
    if (meta.licenseText) licenseTexts.set(key, meta.licenseText);
    return {
      name: p.name,
      version: p.version,
      declaredLicense: meta.declaredLicense,
      declaredLicenseSource: meta.declaredLicenseSource,
      licenseText: meta.licenseText,
      copyright: meta.copyright,
      upstreamUrl: meta.upstreamUrl,
    };
  });

  const platform = [opts.os, opts.cpu].filter(Boolean).join('-') || 'any';
  const assertionLane = loadAssertions(opts.importer);
  if (assertionLane.violations.length > 0) {
    return { ok: false, violations: assertionLane.violations, warnings: [], filesWritten: [] };
  }
  // assertion material becomes the license-text carrier for the matched
  // package — the publishable file the developer provided is what ships
  for (const p of packages) {
    const key = `${p.name}@${p.version}`;
    if (licenseTexts.has(key)) continue;
    const hit = assertionLane.assertions.find((a) => a.match === key || a.match === p.name);
    if (hit) {
      const text = assertionLane.texts.get(hit.match);
      if (text) licenseTexts.set(key, text);
    }
  }
  // brick self-license derivation — B1 anchor: LICENSE file root parsed +
  // package.json cross-check. Explicit flag wins (probe/test override).
  // Derived clean-MIT passes NOTHING to the engine: legacy byte-identity.
  const derived = opts.selfLicense ? undefined : deriveSelfLicense(opts.importer);
  const selfLicenseInput =
    opts.selfLicense ?? (derived?.state === 'declared' && derived.license !== 'MIT' ? derived.license : undefined);
  const selfLicenseStateInput =
    !opts.selfLicense && derived && derived.state !== 'declared' ? derived.state : undefined;
  const result = await runEngine({
    artifact: opts.artifact,
    platform,
    packages,
    platformExcluded: closureResult.platformExcluded,
    firstPartyConsolidated: closureResult.firstPartyConsolidated,
    registryFetcher: npmRegistryFetcher,
    assertions: assertionLane.assertions,
    ...(selfLicenseInput ? { selfLicense: selfLicenseInput } : {}),
    ...(selfLicenseStateInput
      ? { selfLicenseState: selfLicenseStateInput, ...(derived?.detail ? { selfLicenseDetail: derived.detail } : {}) }
      : {}),
  });

  // license-text completeness gate — verbatim text per distinct license.
  // Fallback chain: closure carrier (the physically distributed file) first,
  // embedded canonical SPDX text second — foreign-platform optional binaries
  // never exist in the install tree, so without the canonical layer every
  // copyleft text obligation would be unfulfillable. Missing both = violation.
  const violations = [...result.violations];
  const warnings = [...result.warnings];
  // required texts are per-OPERAND: an AND-compound conclusion (e.g. the
  // sharp binaries' `Apache-2.0 AND LGPL-3.0-or-later`) requires each operand's
  // text, not a file named after the compound. Carrier precedence applies to
  // simple conclusions (the physically distributed file wins); compound
  // operands resolve from the embedded canonical set, which holds the
  // invariant legal texts.
  const operandsOf = (concluded: string): string[] =>
    concluded
      .replace(/[()]/g, '')
      .split(/\s+AND\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  const textByLicense = new Map<string, string>();
  const embeddedDir = new URL('./license-texts/', import.meta.url);
  const embedded = (id: string): string | undefined => {
    try {
      return readFileSync(new URL(`./${id}.txt`, embeddedDir), 'utf8');
    } catch {
      return undefined;
    }
  };
  const missingText: { operand: string; pkg: string; family: string }[] = [];
  for (const r of [...result.resolved].sort((a, b) => a.packageKey.localeCompare(b.packageKey))) {
    for (const operand of operandsOf(r.licenseConcluded)) {
      if (textByLicense.has(operand)) continue;
      const carrier = r.licenseConcluded === operand ? licenseTexts.get(r.packageKey) : undefined;
      const text = carrier ?? embedded(operand);
      if (text) {
        textByLicense.set(operand, text);
      } else {
        missingText.push({ operand, pkg: r.packageKey, family: r.family });
      }
      if (operand.startsWith('LGPL-3.0-')) {
        const gpl = operand.replace(/^LGPL/, 'GPL');
        if (!textByLicense.has(gpl)) {
          const gplText = embedded(gpl);
          if (gplText) {
            textByLicense.set(gpl, gplText);
          } else {
            missingText.push({ operand: gpl, pkg: r.packageKey, family: r.family });
          }
        }
      }
    }
  }
  for (const m of missingText) {
    if (textByLicense.has(m.operand)) continue;
    if (TEXT_REQUIRED_FAMILIES.has(m.family as never)) {
      violations.push(
        `missing license text for ${m.operand} (required by ${m.pkg}, family ${m.family}) — no carrier in the install tree and no canonical embedded text`,
      );
    } else if (!warnings.some((w) => w.includes(m.operand))) {
      warnings.push(`no license text carrier found for ${m.operand} — text file not emitted`);
    }
  }

  if (violations.length > 0) return { ok: false, violations, warnings, filesWritten: [] };

  mkdirSync(join(opts.outDir, 'licenses'), { recursive: true });
  const written: string[] = [];
  const emit = (rel: string, content: string) => {
    writeFileSync(join(opts.outDir, rel), content, 'utf8');
    written.push(rel);
  };
  emit('THIRD-PARTY-NOTICES.md', result.artifacts.noticesMd);
  emit('licensing-manifest.json', result.artifacts.manifestJson);
  emit('licensing-sbom.spdx.json', result.artifacts.spdxJson);
  for (const [license, text] of [...textByLicense.entries()].sort((a, b) => a[0].localeCompare(b[0])))
    emit(join('licenses', licenseFileName(license)), text.endsWith('\n') ? text : `${text}\n`);

  return { ok: true, violations, warnings, filesWritten: written };
}

function parseArgv(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i]?.startsWith('--')) out[argv[i].slice(2)] = argv[i + 1] ?? '';
  }
  return out;
}

/* c8 ignore start — process entry */
if (import.meta.main) {
  const args = parseArgv(process.argv.slice(2));
  if (!args.lockfile || !args.importer || !args.artifact || !args['node-modules'] || !args.out) {
    console.error(
      'usage: bun tools/licensing/cli.ts --lockfile <path> --importer <path> --artifact <name> [--os linux] [--cpu x64] --node-modules <dir> --out <dir>',
    );
    process.exit(2);
  }
  const res = await runCli({
    lockfile: args.lockfile,
    importer: args.importer,
    artifact: args.artifact,
    os: args.os,
    browser: args.browser === "true" || args.browser === "1",
    cpu: args.cpu,
    nodeModulesDir: args['node-modules'],
    outDir: args.out,
    selfLicense: args['self-license'],
  });
  for (const w of res.warnings) console.warn(`warning: ${w}`);
  if (!res.ok) {
    for (const v of res.violations) console.error(`violation: ${v}`);
    console.error(`licensing gate FAILED for ${args.artifact} — no artifacts written`);
    process.exit(1);
  }
  console.log(`licensing artifacts written for ${args.artifact}: ${res.filesWritten.length} files`);
  for (const f of res.filesWritten) console.log(`  ${f}`);
}
/* c8 ignore stop */
