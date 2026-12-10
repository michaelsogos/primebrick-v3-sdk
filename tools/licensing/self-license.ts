/**
 * brick self-license derivation — deterministic anchor parsing (PART J B1, user-ratified).
 *
 * The brick license is anchored on the root LICENSE file, cross-checked with the
 * package.json license field. No invented brick manifest: the REUSE/npm convention
 * is the standard. Parsing is template-body containment (whitespace/case-normalized,
 * copyright holder excluded) — deterministic curation, never fuzzy inference.
 *
 * States:
 *  - declared: a coherent self-license could be established;
 *  - undeclared: no LICENSE file exists — never a scan blocker, always visible;
 *  - invalid-declaration: malformed/empty/unparseable file, invalid package.json
 *    SPDX, or mismatch between the two anchors — treated as absent, never silent.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PERMISSIVE_LICENSE_IDS, isLicenseRef } from './validation';

export interface SelfLicenseDerivation {
  state: 'declared' | 'undeclared' | 'invalid-declaration';
  license?: string;
  detail?: string;
}

const WEAK_RE = /^(MPL-\d+\.\d+|EPL-\d+\.\d+)$/;
const COPYLEFT_RE = /^(GPL|AGPL|LGPL)-\d+\.\d+-(only|or-later)$|^SSPL-1\.0$|^OFL-\d+\.\d+$/;

/** strict SPDX validation: atoms from the curated vocabulary or LicenseRef-*, uppercase operators only. */
export function isValidSpdxExpression(expr: string): boolean {
  if (expr.trim() !== expr || expr.length === 0) return false;
  let depth = 0;
  const tokens = expr.split(/(\s+|[()])/).filter((t) => t !== undefined && t !== '' && !/^\s+$/.test(t));
  for (const raw of tokens) {
    const t = raw!;
    if (t === '(') { depth++; continue; }
    if (t === ')') { depth--; if (depth < 0) return false; continue; }
    if (t === 'AND' || t === 'OR' || t === 'WITH') continue;
    if (isLicenseRef(t)) continue;
    if ((PERMISSIVE_LICENSE_IDS as readonly string[]).includes(t)) continue;
    if (WEAK_RE.test(t) || COPYLEFT_RE.test(t)) continue;
    return false;
  }
  return depth === 0 && tokens.length > 0;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Curated canonical license bodies — whitespace/case-normalized containment anchors.
 * The copyright holder line is never part of the anchor: it varies per project.
 * Extending this set is a curated governance act, same doctrine as the overlay.
 */
const LICENSE_TEMPLATE_ANCHORS: Array<{ id: string; anchor: string }> = [
  {
    id: 'MIT',
    anchor: normalize(
      'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files',
    ),
  },
  {
    id: 'Apache-2.0',
    anchor: normalize('Apache License Version 2.0, January 2004'),
  },
  {
    id: 'ISC',
    anchor: normalize('Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted'),
  },
  {
    id: 'BSD-3-Clause',
    anchor: normalize('Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products'),
  },
  {
    id: 'BSD-2-Clause',
    anchor: normalize('Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met'),
  },
];

function parseLicenseFileText(content: string): string | undefined {
  const normalized = normalize(content);
  // BSD-3 must win over BSD-2 when both anchors match: ordering is curated.
  for (const t of LICENSE_TEMPLATE_ANCHORS) {
    if (t.id === 'BSD-2-Clause' && normalized.includes(LICENSE_TEMPLATE_ANCHORS.find((x) => x.id === 'BSD-3-Clause')!.anchor)) continue;
    if (normalized.includes(t.anchor)) return t.id;
  }
  return undefined;
}

function findLicenseFile(brickRoot: string): string | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(brickRoot);
  } catch {
    return undefined;
  }
  return entries.find((e) => /^license(\.(md|txt))?$/i.test(e) && fs.statSync(path.join(brickRoot, e)).isFile());
}

function readPkgLicense(brickRoot: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(brickRoot, 'package.json'), 'utf8'));
    const license = typeof pkg.license === 'string' ? pkg.license.trim() : '';
    return license === '' ? undefined : license;
  } catch {
    return undefined;
  }
}

export function deriveSelfLicense(brickRoot: string): SelfLicenseDerivation {
  const fileName = findLicenseFile(brickRoot);
  const pkgLicense = readPkgLicense(brickRoot);

  if (pkgLicense && !isValidSpdxExpression(pkgLicense)) {
    return {
      state: 'invalid-declaration',
      detail: `package.json license "${pkgLicense}" is not a valid SPDX expression or LicenseRef — fix the declaration`,
    };
  }

  if (!fileName) {
    return {
      state: 'undeclared',
      detail:
        `no license file in brick root — the brick does not declare its own license` +
        (pkgLicense ? ` (package.json hints "${pkgLicense}" but the license file IS the declaration)` : ''),
    };
  }

  const content = fs.readFileSync(path.join(brickRoot, fileName), 'utf8');
  if (content.trim().length === 0) {
    return { state: 'invalid-declaration', detail: `license file "${fileName}" is empty — malformed declaration` };
  }

  // LicenseRef (commercial/custom) needs no template match: the file IS the custom license text.
  if (pkgLicense && isLicenseRef(pkgLicense)) {
    return { state: 'declared', license: pkgLicense };
  }

  const parsed = parseLicenseFileText(content);
  if (!parsed) {
    return {
      state: 'invalid-declaration',
      detail:
        `license file "${fileName}" is unparseable — not recognized against the curated canonical license templates; ` +
        'if this is a custom commercial license, declare a LicenseRef-* in package.json',
    };
  }

  if (!pkgLicense) {
    return { state: 'declared', license: parsed };
  }

  if (pkgLicense !== parsed) {
    return {
      state: 'invalid-declaration',
      detail: `mismatch: package.json declares "${pkgLicense}" but the license file parses as "${parsed}" — the two anchors must agree`,
    };
  }

  return { state: 'declared', license: parsed };
}
