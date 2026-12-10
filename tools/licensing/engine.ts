/**
 * licensing engine core — scan/classify/gate/render, zero-dep, in-memory.
 *
 * Input: a flat closure of packages for ONE artifact (adapters that compute
 * the closure from lockfiles/install trees are a separate layer). Output:
 * resolved licenses + rendered artifacts as strings. The policy gate makes
 * unknown/unresolved/strong-copyleft states unrepresentable in a passing run.
 */

import { COMPATIBILITY_MATRIX, type MatrixColumn, type MatrixVerdict } from './compatibility-matrix';
import { isFirstPartyName } from './first-party';
import { LICENSING_OVERLAY, type OverlayEntry } from './overlay';
import { isLicenseRef, overlayElectionViolation, PERMISSIVE_LICENSE_IDS, validateAssertionEntries, validateOverlayEntries } from './validation';

export interface PackageInput {
  name: string;
  version: string;
  declaredLicense?: string;
  declaredLicenseSource?: 'package-json' | 'license-file';
  licenseText?: string;
  copyright?: string;
  upstreamUrl?: string;
}

export type LicenseFamily =
  | 'permissive'
  | 'weak-copyleft'
  | 'lgpl'
  | 'font'
  | 'strong-copyleft'
  | 'unknown';

export interface ResolvedPackage {
  packageKey: string;
  name: string;
  version: string;
  licenseDeclared?: string;
  licenseConcluded: string;
  family: LicenseFamily;
  overlay: boolean;
  resolution?: 'declared' | 'license-file' | 'registry' | 'overlay' | 'assertion';
  assertionReason?: string;
  election?: { from: string; chosen: string; reason: string };
  provisional?: boolean;
  notes?: string[];
  nested?: { name: string; license: string }[];
  sourceDirections?: string[];
  copyright?: string;
  upstreamUrl?: string;
  obligations: string[];
  policyVerdict?: MatrixVerdict;
}

export interface PlatformExcludedInput {
  name: string;
  version: string;
}

export interface AssertionEntry {
  /** exact `name@version` or bare `name` — no wildcards: assertions are per-dep responsibility records */
  match: string;
  license: string;
  reason: string;
}

export interface EngineInput {
  artifact: string;
  platform: string;
  packages: PackageInput[];
  platformExcluded?: PlatformExcludedInput[];
  overlayExtra?: OverlayEntry[];
  registryFetcher?: (name: string, version: string) => Promise<{ license?: string } | null>;
  /**
   * first-party registry roots consolidated by the closure walker — declared
   * in the manifest/notices for audit visibility when non-empty. The boundary
   * itself is enforced regardless: a `@primebrick/*` package is never scanned
   * even if it slips into the package input.
   */
  firstPartyConsolidated?: PlatformExcludedInput[];
  /** brick-developer assertions — scope A ratified: they win over any evidence, never over the PrimeBrick overlay */
  assertions?: AssertionEntry[];
  /**
   * Brick self-license — the license the artifact itself is distributed under.
   * Absent means legacy PrimeBrick MIT-distribution mode, byte-identical to
   * the pre-matrix behavior. Present activates the parametric policy: verdicts
   * come from the curated compatibility matrix and are visible in the output.
   */
  selfLicense?: string;
  /**
   * Brick self-license declaration state — surfaced only for non-legacy outcomes.
   * undeclared: no LICENSE file in the brick root (never a scan blocker, always visible).
   * invalid-declaration: malformed/empty/unparseable file, invalid package.json SPDX,
   * or anchor mismatch. The scan itself runs MIT-baseline-open per ratified doctrine;
   * the state is operator-visible in manifest+notices.
   */
  selfLicenseState?: 'undeclared' | 'invalid-declaration';
  /** specific evidence detail for the non-legacy declaration state */
  selfLicenseDetail?: string;
}

export interface EngineResult {
  ok: boolean;
  violations: string[];
  warnings: string[];
  resolved: ResolvedPackage[];
  artifacts: { manifestJson: string; noticesMd: string; spdxJson: string };
}

const PERMISSIVE = new Set(PERMISSIVE_LICENSE_IDS.map((id) => norm(id)));

export function licenseFileName(licenseId: string): string {
  return `${licenseId.replace(/[/\\]/g, '-')}.txt`;
}

function norm(expr: string): string {
  return expr.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
}

function isOrExpression(expr: string): boolean {
  // SPDX OR operator is uppercase with surrounding whitespace — the lowercase
  // "or" inside "-or-later" must never false-positive (word-boundary bug:
  // hyphens are non-word chars, so /\bor\b/i matches AGPL-3.0-or-later).
  return /\sOR\s/.test(expr);
}

function classify(expr: string): LicenseFamily {
  const n = norm(expr);
  if (/^(GPL-|AGPL-|SSPL)/.test(n) || /\bAGPL-|\bSSPL-/.test(n)) return 'strong-copyleft';
  if (/\bGPL-\d/.test(n) && !/LGPL/.test(n)) return 'strong-copyleft';
  if (/LGPL/.test(n)) return 'lgpl';
  if (/\bMPL-2\.0\b|\bEPL-2\.0\b|\bEPL-1\.0\b|\bMPL-1\.1\b/.test(n)) return 'weak-copyleft';
  if (/OFL/.test(n)) return 'font';
  const parts = n.split(/\s+AND\s+|\s+/).filter((p) => p.length > 1);
  if (parts.length > 0 && parts.every((p) => PERMISSIVE.has(p))) return 'permissive';
  if (PERMISSIVE.has(n)) return 'permissive';
  return 'unknown';
}

function findOverlay(name: string, version: string, entries: OverlayEntry[]): OverlayEntry | undefined {
  const key = `${name}@${version}`;
  return (
    entries.find((e) => e.match === key) ??
    entries.find((e) => e.match === name) ??
    entries.find((e) => e.match.endsWith('*') && name.startsWith(e.match.slice(0, -1)))
  );
}

function obligationsFor(family: LicenseFamily): string[] {
  const base = ['notice', 'license-text'];
  if (family === 'weak-copyleft') return [...base, 'source-direction'];
  if (family === 'lgpl') return [...base, 'source-direction', 'relinking-notice'];
  return base;
}

/**
 * Map a brick self-license onto its curated matrix column. `LicenseRef-*` is
 * the SPDX-sanctioned escape valve for non-standard/commercial licenses;
 * permissive OSS ids form the other column. Anything else has no curated
 * column — the matrix is extended deliberately, never inferred.
 */
function matrixColumnFor(selfLicense: string): MatrixColumn | undefined {
  if (selfLicense.startsWith('LicenseRef-')) return 'commercial';
  if (classify(selfLicense) === 'permissive') return 'oss-permissive';
  return undefined;
}

export async function runEngine(input: EngineInput): Promise<EngineResult> {
  const entries = [...LICENSING_OVERLAY, ...(input.overlayExtra ?? [])];
  const violations = validateOverlayEntries(entries);
  violations.push(...validateAssertionEntries(input.assertions ?? []));
  const warnings: string[] = [];
  const resolved: ResolvedPackage[] = [];

  // policy mode is active only when the brick declares its self-license;
  // absent means legacy PrimeBrick MIT-distribution behavior, byte-identical
  const policyColumn = input.selfLicense ? matrixColumnFor(input.selfLicense) : undefined;
  if (input.selfLicense && !policyColumn) {
    violations.push(
      `self-license "${input.selfLicense}" has no curated compatibility-matrix column — extend the matrix deliberately, never infer`,
    );
  }

  const result = (): EngineResult => ({
    ok: violations.length === 0,
    violations,
    warnings,
    resolved,
    artifacts: {
      manifestJson: renderManifest(input, resolved),
      noticesMd: renderNotices(input, resolved),
      spdxJson: renderSpdx(input, resolved),
    },
  });

  // Invalid governance input is a construction error: no inference, no network,
  // no artifact can carry a malformed curation record.
  if (violations.length > 0) return result();

  /**
   * Parametric policy gate — matrix lookup for one concluded license. Returns
   * the violation text for forbidden cells, or the visible verdict to attach
   * to the resolved package. Inactive in legacy mode (no selfLicense), where
   * the historical hardcoded gate below applies unchanged.
   */
  const matrixGate = (family: LicenseFamily, packageKey: string, concluded: string): { violation?: string; verdict?: MatrixVerdict } => {
    if (!policyColumn || family === 'unknown') return {};
    const cell = COMPATIBILITY_MATRIX[policyColumn][family as Exclude<LicenseFamily, 'unknown'>];
    if (cell.verdict === 'forbidden') {
      return {
        violation:
          `${packageKey}: license "${concluded}" (${family}) is forbidden for self-license ` +
          `"${input.selfLicense}" per the curated compatibility matrix — ${cell.reason}; ` +
          'remove the dependency or census a deliberate exception in the matrix',
      };
    }
    return { verdict: cell.verdict };
  };

  const sorted = [...input.packages].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );

  for (const p of sorted) {
    // first-party boundary, defense in depth: a `@primebrick/*` package is
    // consolidated responsibility — never scanned even if it slips into the
    // input (the closure walker normally prunes it upstream already)
    if (isFirstPartyName(p.name)) continue;
    const packageKey = `${p.name}@${p.version}`;
    const ov = findOverlay(p.name, p.version, entries);

    // overlay resolution wins — it is the governance record
    if (ov?.license) {
      const electionViolation = overlayElectionViolation({
        packageKey,
        declaredLicense: p.declaredLicense,
        overlayLicense: ov.license,
        overlayMatch: ov.match,
      });
      if (electionViolation) {
        violations.push(electionViolation);
        continue;
      }
      const family = classify(ov.license);
      const gate = matrixGate(family, packageKey, ov.license);
      if (gate.violation) {
        violations.push(gate.violation);
        continue;
      }
      const election =
        p.declaredLicense && isOrExpression(p.declaredLicense) && ov.license !== p.declaredLicense
          ? { from: p.declaredLicense, chosen: ov.license, reason: ov.reason }
          : undefined;
      resolved.push({
        packageKey,
        name: p.name,
        version: p.version,
        licenseDeclared: p.declaredLicense,
        licenseConcluded: ov.license,
        family,
        overlay: true,
        resolution: 'overlay',
        ...(election ? { election } : {}),
        ...(ov.provisional ? { provisional: true } : {}),
        ...(ov.notes ? { notes: ov.notes } : {}),
        ...(ov.nested ? { nested: ov.nested } : {}),
        ...(ov.sourceDirections ? { sourceDirections: ov.sourceDirections } : {}),
        ...(p.copyright ? { copyright: p.copyright } : {}),
        ...(p.upstreamUrl ? { upstreamUrl: p.upstreamUrl } : {}),
        obligations: obligationsFor(family),
        ...(gate.verdict ? { policyVerdict: gate.verdict } : {}),
      });
      continue;
    }

    // developer assertion tier — scope A (user-ratified): the brick dev may
    // re-conclude ANY package's license, overriding all evidence; never the
    // PrimeBrick overlay (handled above). The assertion IS the responsibility
    // transfer — visible in manifest/notices, never silent.
    const asrt = (input.assertions ?? []).find((a) => a.match === packageKey || a.match === p.name);
    if (asrt) {
      const family = classify(asrt.license);
      // LicenseRef-* classifies unknown but is never fail-closed here: the
      // state is dev-asserted-custom, not unknown — the escape valve exists
      // exactly for agreements the classifier cannot know
      const customRef = isLicenseRef(asrt.license);
      if (!policyColumn && family === 'strong-copyleft') {
        violations.push(
          `${packageKey}: strong copyleft license "${asrt.license}" (GPL/AGPL/SSPL) is forbidden in PrimeBrick distribution`,
        );
        continue;
      }
      if (family === 'unknown' && !customRef) {
        violations.push(`${packageKey}: unknown license "${asrt.license}" — add overlay coverage or remove the dependency`);
        continue;
      }
      const gate = matrixGate(family, packageKey, asrt.license);
      if (gate.violation) {
        violations.push(gate.violation);
        continue;
      }
      resolved.push({
        packageKey,
        name: p.name,
        version: p.version,
        licenseDeclared: p.declaredLicense,
        licenseConcluded: asrt.license,
        family,
        overlay: false,
        resolution: 'assertion',
        assertionReason: asrt.reason,
        ...(p.copyright ? { copyright: p.copyright } : {}),
        ...(p.upstreamUrl ? { upstreamUrl: p.upstreamUrl } : {}),
        obligations: obligationsFor(family),
        // a LicenseRef conclusion has no matrix row — the verdict is conditional
        // by construction: the condition IS the truthfulness of the assertion
        ...(policyColumn ? { policyVerdict: customRef ? ('conditional' as const) : gate.verdict } : {}),
      });
      continue;
    }

    let concluded = p.declaredLicense;
    let resolution: ResolvedPackage['resolution'] = p.declaredLicenseSource === 'license-file' ? 'license-file' : 'declared';

    if (!concluded) {
      let registryMiss: string | undefined;
      if (!p.licenseText && input.registryFetcher) {
        try {
          const hit = await input.registryFetcher(p.name, p.version);
          if (hit?.license) {
            concluded = hit.license;
            resolution = 'registry';
          } else {
            registryMiss = 'exact-version registry lookup returned no license';
          }
        } catch (error) {
          registryMiss = `exact-version registry lookup failed (${error instanceof Error ? error.message : String(error)})`;
        }
      }
      if (!concluded) {
        const localMiss = p.licenseText
          ? 'LICENSE file present but license could not be inferred'
          : input.registryFetcher
            ? (registryMiss ?? 'exact-version registry lookup returned no license')
            : 'no registry fetcher wired';
        violations.push(
          `${packageKey}: unknown license — no declared license, ${localMiss}, and no overlay coverage; add overlay coverage or remove the dependency`,
        );
        continue;
      }
    }

    if (isOrExpression(concluded)) {
      violations.push(
        `${packageKey}: dual/multi-license "${concluded}" requires an explicit election in the overlay — elections are governance, never silent`,
      );
      continue;
    }
    const family = classify(concluded);
    // legacy gate — PrimeBrick MIT-distribution mode only; in policy mode the
    // same semantic is expressed by the matrix strong-copyleft row
    if (!policyColumn && family === 'strong-copyleft') {
      violations.push(
        `${packageKey}: strong copyleft license "${concluded}" (GPL/AGPL/SSPL) is forbidden in PrimeBrick distribution`,
      );
      continue;
    }
    if (family === 'unknown') {
      violations.push(`${packageKey}: unknown license "${concluded}" — add overlay coverage or remove the dependency`);
      continue;
    }
    const gate = matrixGate(family, packageKey, concluded);
    if (gate.violation) {
      violations.push(gate.violation);
      continue;
    }
    resolved.push({
      packageKey,
      name: p.name,
      version: p.version,
      licenseDeclared: p.declaredLicense,
      licenseConcluded: concluded,
      family,
      overlay: false,
      resolution,
      ...(p.copyright ? { copyright: p.copyright } : {}),
      ...(p.upstreamUrl ? { upstreamUrl: p.upstreamUrl } : {}),
      obligations: obligationsFor(family),
      ...(gate.verdict ? { policyVerdict: gate.verdict } : {}),
    });
  }

  // caller-asserted extra entries must match — builtin overlay is a standing
  // library across artifacts, absence there is normal
  for (const e of input.overlayExtra ?? []) {
    const hit = input.packages.some((p) =>
      e.match.endsWith('*')
        ? p.name.startsWith(e.match.slice(0, -1))
        : e.match === p.name || e.match === `${p.name}@${p.version}`,
    );
    if (!hit) warnings.push(`overlay entry "${e.match}" matches no package in this artifact closure`);
  }

  // assertions are per-dep responsibility records — an unmatched assertion is
  // a hygiene warning: either a typo or a stale record after a dependency bump
  for (const a of input.assertions ?? []) {
    const hit = input.packages.some((p) => a.match === p.name || a.match === `${p.name}@${p.version}`);
    if (!hit) warnings.push(`assertion entry "${a.match}" matches no package in this artifact closure`);
  }

  return result();
}

// ── renderers — deterministic: inputs pre-sorted, stable iteration ──

function sortedPlatformExcluded(input: EngineInput): PlatformExcludedInput[] {
  return [...(input.platformExcluded ?? [])].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );
}

function sortedFirstParty(input: EngineInput): PlatformExcludedInput[] {
  return [...(input.firstPartyConsolidated ?? [])].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );
}

function renderManifest(input: EngineInput, resolved: ResolvedPackage[]): string {
  const families: Record<string, number> = {};
  for (const r of resolved) families[r.family] = (families[r.family] ?? 0) + 1;
  const firstParty = sortedFirstParty(input);
  return JSON.stringify(
    {
      artifact: input.artifact,
      platform: input.platform,
      generator: '@primebrick/licensing-engine',
      ...(input.selfLicense ? { selfLicense: input.selfLicense } : {}),
      ...(input.selfLicenseState
        ? {
            selfLicenseState: input.selfLicenseState,
            ...(input.selfLicenseDetail ? { selfLicenseDetail: input.selfLicenseDetail } : {}),
          }
        : {}),
      counts: { total: resolved.length, families },
      platformExcluded: sortedPlatformExcluded(input),
      // rendered only when non-empty: zero first-party means byte-identical
      // output for artifacts inside the consolidated supply chain itself
      ...(firstParty.length > 0 ? { firstPartyConsolidated: firstParty } : {}),
      packages: resolved,
    },
    null,
    2,
  );
}

function renderNotices(input: EngineInput, resolved: ResolvedPackage[]): string {
  const out: string[] = [];
  out.push(`# THIRD-PARTY NOTICES — ${input.artifact}`);
  out.push('');
  out.push(
    `Generated automatically from the exact dependency closure of this build (${input.platform}). ` +
      `Licensing metadata is also published in SPDX ISO/IEC 5962 format alongside this document.`,
  );
  out.push('');
  if (resolved.length === 0) {
    out.push('This distribution has no third-party runtime dependencies.');
    out.push('');
  } else {
    // the document must never lie about the distribution's own license:
    // legacy mode is the PrimeBrick MIT claim verbatim; policy mode names the
    // actual self-license — a commercial artifact must never claim MIT
    out.push(
      input.selfLicense
        ? `This distribution is licensed under ${input.selfLicense}. The third-party components listed below are licensed ` +
            'under terms permitting use and redistribution; their respective license texts are included ' +
            'in the `licenses/` directory of this distribution.'
        : 'PrimeBrick is MIT-licensed open source. The third-party components listed below are licensed ' +
            'under terms permitting use and redistribution; their respective license texts are included ' +
            'in the `licenses/` directory of this distribution.',
    );
    out.push('');
  }

  if (input.selfLicenseState) {
    out.push('## Brick self-license declaration');
    out.push('');
    out.push(
      input.selfLicenseState === 'undeclared'
        ? 'This brick does NOT declare its own license: no license file exists in the brick root. ' +
            'The scan below ran with the most-open MIT baseline, but the brick itself is undeclared — ' +
            'it is not distributable or commercializable in the ecosystem until the declaration is added.'
        : 'This brick license declaration is INVALID: ' +
            (input.selfLicenseDetail ?? 'malformed declaration') +
            ' The scan below ran with the most-open MIT baseline, but the declaration must be fixed ' +
            'before the brick can be distributed or commercialized.',
    );
    if (input.selfLicenseState === 'undeclared' && input.selfLicenseDetail) {
      out.push('');
      out.push('Detail: ' + input.selfLicenseDetail);
    }
    out.push('');
  }

  const firstParty = sortedFirstParty(input);
  if (firstParty.length > 0) {
    out.push('## First-party consolidated components');
    out.push('');
    out.push(
      'This distribution builds on PrimeBrick first-party packages (`@primebrick/*`). Their license compliance is ' +
        'consolidated inside the first-party supply chain — it is verified once, centrally, and is never re-examined ' +
        'as part of this scan. Dependencies reachable only through them live inside the same boundary and are not listed here. ' +
        'The consolidated first-party roots are:',
    );
    for (const f of firstParty) out.push(`- ${f.name}@${f.version}`);
    out.push('');
  }

  const exclusions = sortedPlatformExcluded(input);
  if (exclusions.length > 0) {
    const rootNoun = exclusions.length === 1 ? 'root' : 'roots';
    out.push('## Optional platform-specific packages');
    out.push('');
    out.push(
      'Optional packages constrained to specific operating systems or CPU architectures are selected by the consuming platform at install time. ' +
        `Because this artifact is platform-neutral, ${exclusions.length} optional platform-specific dependency ${rootNoun} — and dependencies reachable only through them — are not listed as part of the artifact-independent closure. ` +
        'Each selected package carries its own npm license metadata and license files.',
    );
    out.push('');
  }

  if (resolved.length === 0) {
    out.push('## No third-party runtime dependencies');
    out.push('');
    out.push('The dependency closure computed for this artifact is empty; no third-party license texts are required for this distribution.');
    out.push('');
    return out.join('\n');
  }

  const copyleftish = resolved.filter((r) => r.family === 'lgpl' || r.family === 'weak-copyleft');
  if (copyleftish.length > 0) {
    out.push('## Copyleft-licensed components and source directions');
    out.push('');
    for (const r of copyleftish) {
      out.push(`### ${r.packageKey} — ${r.licenseConcluded}`);
      out.push('');
      out.push(
        input.selfLicense
          ? 'This component is used unmodified. Its license permits use and redistribution within this ' +
              'distribution under the conditions of the license text included in `licenses/`.'
          : 'This component is used unmodified. Its license permits use and redistribution within this ' +
              'MIT-licensed product under the conditions of the license text included in `licenses/`.',
      );
      if (r.family === 'lgpl') {
        out.push(
          'The library is dynamically linked and may be replaced with a modified, interface-compatible ' +
            'version (relinking freedom per LGPL-3.0 §4).',
        );
      }
      if (r.sourceDirections) {
        out.push('');
        out.push('Corresponding source (exact versions):');
        for (const s of r.sourceDirections) out.push(`- ${s}`);
      }
      if (r.nested) {
        out.push('');
        out.push('This prebuilt binary bundles the following third-party libraries:');
        out.push('');
        out.push('| library | license |');
        out.push('|---|---|');
        for (const n of r.nested) out.push(`| ${n.name} | ${n.license} |`);
      }
      out.push('');
    }
  }

  const elections = resolved.filter((r) => r.election);
  if (elections.length > 0) {
    out.push('## License elections for dual-licensed components');
    out.push('');
    for (const r of elections) {
      out.push(
        `- **${r.packageKey}**: \`${r.election!.from}\` — ${r.election!.chosen} chosen as the distribution license (${r.election!.reason}).`,
      );
    }
    out.push('');
  }

  const provisional = resolved.filter((r) => r.provisional);
  if (provisional.length > 0) {
    out.push('## Provisional entries');
    out.push('');
    for (const r of provisional) {
      out.push(`- **${r.packageKey}** — ${r.licenseConcluded} (provisional)`);
      for (const n of r.notes ?? []) out.push(`  - ${n}`);
    }
    out.push('');
  }

  const asserted = resolved.filter((r) => r.resolution === 'assertion');
  if (asserted.length > 0) {
    out.push('## Developer assertions');
    out.push('');
    out.push(
      'The following license conclusions are **developer assertions**: they were declared by the brick developer, ' +
        'who takes full responsibility for their accuracy. They have not been independently verified and override ' +
        'any upstream license evidence as an act of the developer\u2019s own legal responsibility.',
    );
    out.push('');
    for (const r of asserted) {
      out.push(`- **${r.packageKey}** — asserted as \`${r.licenseConcluded}\`${r.licenseDeclared && r.licenseDeclared !== r.licenseConcluded ? ` (upstream declares \`${r.licenseDeclared}\`)` : ''}`);
      if (r.assertionReason) out.push(`  - reason: ${r.assertionReason}`);
    }
    out.push('');
  }

  const fonts = resolved.filter((r) => r.family === 'font');
  if (fonts.length > 0) {
    out.push('## Font licenses');
    out.push('');
    for (const r of fonts) {
      out.push(
        `- **${r.packageKey}** — ${r.licenseConcluded}. Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter). ` +
          'The font software is redistributed under the SIL Open Font License 1.1; the license text is included in `licenses/`.',
      );
    }
    out.push('');
  }

  out.push('## All components');
  out.push('');
  out.push('| package | license (concluded) | family |');
  out.push('|---|---|---|');
  for (const r of resolved) out.push(`| ${r.packageKey} | ${r.licenseConcluded} | ${r.family} |`);
  out.push('');

  const operandsOf = (concluded: string): string[] =>
    concluded
      .replace(/[()]/g, '')
      .split(/\s+AND\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  const neededTexts = new Set<string>();
  for (const r of resolved) for (const operand of operandsOf(r.licenseConcluded)) neededTexts.add(operand);
  const hasLgpl = resolved.some((r) => r.family === 'lgpl');
  out.push('## License texts');
  out.push('');
  out.push('The following license texts accompany this distribution in `licenses/`:');
  const rendered = new Set<string>();
  if (hasLgpl) {
    for (const lgpl of [...neededTexts].filter((t) => t.startsWith('LGPL-3.0-')).sort()) {
      const gpl = lgpl.replace(/^LGPL/, 'GPL');
      // LGPL-3.0 §4b requires BOTH copies — verbatim full names, never abbreviations
      out.push(`- GNU LESSER GENERAL PUBLIC LICENSE version 3 → \`licenses/${licenseFileName(lgpl)}\``);
      out.push(`- GNU GENERAL PUBLIC LICENSE version 3 → \`licenses/${licenseFileName(gpl)}\``);
      rendered.add(lgpl);
      rendered.add(gpl);
    }
  }
  for (const t of [...neededTexts].sort()) {
    if (!rendered.has(t)) out.push(`- ${t} license text → \`licenses/${licenseFileName(t)}\``);
  }
  out.push('');
  return out.join('\n');
}

function renderSpdx(input: EngineInput, resolved: ResolvedPackage[]): string {
  const spdxId = (key: string) => `SPDXRef-Package-${key.replace(/[^A-Za-z0-9.-]/g, '-')}`;
  return JSON.stringify(
    {
      spdxVersion: 'SPDX-2.3',
      dataLicense: 'CC0-1.0',
      SPDXID: 'SPDXRef-DOCUMENT',
      name: `primebrick-${input.artifact}-licensing`,
      documentNamespace: `https://primebrick.dev/spdx/${input.artifact}/${input.platform}`,
      creationInfo: {
        creators: ['Tool: primebrick-licensing-engine'],
        created: 'build-time',
      },
      packages: resolved.map((r) => ({
        SPDXID: spdxId(r.packageKey),
        name: r.name,
        versionInfo: r.version,
        downloadLocation: r.upstreamUrl ?? 'NOASSERTION',
        licenseConcluded: r.licenseConcluded,
        licenseDeclared: r.licenseDeclared ?? 'NOASSERTION',
        copyrightText: r.copyright ?? 'NOASSERTION',
      })),
    },
    null,
    2,
  );
}
