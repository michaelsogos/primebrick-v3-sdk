/**
 * licensing overlay validation — deterministic fail-closed governance.
 *
 * The overlay is the human curation record: malformed license ids, whitespace
 * typos and incoherent dual-license elections are construction errors and must
 * never propagate into generated compliance artifacts.
 */
import type { OverlayEntry } from './overlay';

/**
 * Canonical permissive ids known to the classifier. The engine derives its
 * normalized matching set from this list so validation and classification can
 * never drift into two separate vocabularies.
 */
export const PERMISSIVE_LICENSE_IDS = [
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSD',
  'BlueOak-1.0.0',
  'CC0-1.0',
  // CC-BY-4.0 curated 2026-12-27 (iam-lane, fleet-build unblock): attribution-only,
  // no copyleft — obligation identical in practice to MIT/Apache (notice + license
  // text), satisfied by construction via the generated THIRD-PARTY-NOTICES.
  // Trigger case: caniuse-lite, a DATA package transitive of the vite/browserslist
  // chain shipped by every commercial frontend build in the industry.
  'CC-BY-4.0',
  'Unlicense',
  '0BSD',
  'MIT-0',
  'MIT/X11',
  'Python-2.0',
  'Zlib',
  'WTFPL',
  'MIT/X11 (X11)',
] as const;

const WEAK_COPYLEFT_IDS = new Set(['MPL-1.1', 'MPL-2.0', 'EPL-1.0', 'EPL-2.0']);
const STRONG_COPYLEFT_RE = /^(?:GPL|AGPL)-\d+\.\d+-(?:only|or-later)$|^SSPL-1\.0$/;
const LGPL_RE = /^LGPL-\d+\.\d+-(?:only|or-later)$/;
const FONT_RE = /^OFL-\d+\.\d+$/;

function nestedVocabulary(entries: OverlayEntry[]): Set<string> {
  const out = new Set<string>();
  for (const entry of entries) for (const nested of entry.nested ?? []) out.add(nested.license);
  return out;
}

function isKnownAtomicLicenseId(id: string, approvedNested: Set<string>): boolean {
  return (
    (PERMISSIVE_LICENSE_IDS as readonly string[]).includes(id) ||
    WEAK_COPYLEFT_IDS.has(id) ||
    STRONG_COPYLEFT_RE.test(id) ||
    LGPL_RE.test(id) ||
    FONT_RE.test(id) ||
    approvedNested.has(id)
  );
}

/** SPDX-sanctioned escape valve for non-standard licenses — commercial agreements live here. */
export function isLicenseRef(id: string): boolean {
  return id.startsWith('LicenseRef-');
}

export interface AssertionLike {
  match: string;
  license: string;
  reason: string;
}

/**
 * Lexical validation of brick-developer assertion entries. Same governed
 * vocabulary as the overlay plus the LicenseRef-* escape valve; the reason is
 * mandatory because it IS the responsibility record. Filesystem enforcement
 * (text existence, text-only content) lives in the cli composition root.
 */
export function validateAssertionEntries(entries: AssertionLike[]): string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    const label = `assertion entry "${entry.match}"`;
    if (!entry.match || !entry.match.trim()) {
      violations.push(`assertion entry: empty match — every assertion must name the package it covers`);
      continue;
    }
    if (!entry.reason || !entry.reason.trim()) {
      violations.push(`${label}: empty reason — the justification is the responsibility record and is mandatory`);
      continue;
    }
    const license = entry.license ?? '';
    if (license !== license.trim() || /\s{2,}/.test(license)) {
      violations.push(`${label}: license "${license}" has stray whitespace — license ids must be exact, machine-reviewable values`);
      continue;
    }
    if (/\sOR\s/.test(license)) {
      violations.push(`${label}: license "${license}" is an OR expression — an assertion must record the concluded license, never an unresolved alternative`);
      continue;
    }
    for (const operand of expressionOperands(license)) {
      if (!isLicenseRef(operand) && !isKnownAtomicLicenseId(operand, new Set())) {
        violations.push(
          `${label}: unknown license id "${operand}" in "${license}" — use a governed license id or a LicenseRef-* for custom/commercial agreements`,
        );
      }
    }
  }
  return violations;
}

function expressionOperands(expr: string): string[] {
  return expr
    .replace(/[()]/g, ' ')
    .split(/\s+AND\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parse the branches of an SPDX OR expression without treating `-or-later` as an operator. */
export function parseOrBranches(expr: string): string[] {
  return expr
    .replace(/[()]/g, ' ')
    .split(/\s+OR\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Lexical validation of overlay license strings. Top-level entries must be
 * exact known ids or AND-compounds of exact known ids; nested binary license
 * strings stay verbatim free-form by design and are additionally approved as
 * governed vocabulary because they are already censused in the overlay.
 */
export function validateOverlayEntries(entries: OverlayEntry[]): string[] {
  const approvedNested = nestedVocabulary(entries);
  const violations: string[] = [];

  for (const entry of entries) {
    if (!entry.license) continue;
    const label = `overlay entry "${entry.match}"`;
    const license = entry.license;

    if (license !== license.trim() || /\s{2,}/.test(license)) {
      violations.push(
        `${label}: license "${license}" has stray whitespace — license ids must be exact, machine-reviewable values`,
      );
      continue;
    }
    if (/\sOR\s/.test(license)) {
      violations.push(
        `${label}: license "${license}" is an OR expression — the overlay must record the elected license, never an unresolved alternative`,
      );
      continue;
    }
    for (const operand of expressionOperands(license)) {
      if (!isKnownAtomicLicenseId(operand, approvedNested)) {
        violations.push(
          `${label}: unknown license id "${operand}" in "${license}" — correct the typo or census the license explicitly in the governed overlay`,
        );
      }
    }
  }

  return violations;
}

/** Incoherent elections are construction errors: an overlay may only elect a branch actually declared upstream. */
export function overlayElectionViolation(input: {
  packageKey: string;
  declaredLicense?: string;
  overlayLicense: string;
  overlayMatch: string;
}): string | undefined {
  if (!input.declaredLicense || !/\sOR\s/.test(input.declaredLicense)) return undefined;
  const branches = parseOrBranches(input.declaredLicense);
  if (branches.includes(input.overlayLicense)) return undefined;
  return `${input.packageKey}: overlay election "${input.overlayLicense}" from entry "${input.overlayMatch}" is not a branch of declared dual/multi license "${input.declaredLicense}" — election incoherent`;
}
