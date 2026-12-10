/**
 * install-tree resolution — locate packages in a pnpm node_modules layout
 * and extract license metadata + verbatim license texts from what is
 * physically distributed. No registry network access: the build-time tool
 * resolves from the tree; metadata gaps surface as gate violations, never
 * silent omissions.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface InstallIndex {
  lookup(name: string, version: string): string | undefined;
}

/**
 * pnpm v9 layout: `node_modules/.pnpm/<name@version>[_peers]/node_modules/<name>`.
 * Scoped names use `+` as path separator (`@scope+lib`). Peer-context suffixes
 * are appended after the first `_` — versions cannot contain `_` in semver
 * ranges we accept, so splitting at the first `_` after the version is safe.
 */
export function buildInstallIndex(nodeModulesDir: string): InstallIndex {
  const map = new Map<string, string>();
  const pnpmDir = join(nodeModulesDir, '.pnpm');
  if (existsSync(pnpmDir)) {
    for (const entry of readdirSync(pnpmDir)) {
      // `<name>@<version>[_peerctx_hash]` — names may contain `_` (string_decoder),
      // versions never do (semver), so the boundary is the first `_` AFTER the
      // digit-led version, never a naive split at the first `_`.
      const m = entry.match(/^(.+?)@(\d[0-9a-zA-Z.+-]*?)(?:_.+)?$/);
      if (!m) continue;
      let name = m[1];
      const version = m[2];
      if (name.startsWith('@')) name = name.replace('+', '/');
      const pkgDir = join(pnpmDir, entry, 'node_modules', ...name.split('/'));
      const key = `${name}@${version}`;
      if (!map.has(key) && existsSync(join(pkgDir, 'package.json'))) map.set(key, pkgDir);
    }
  }
  return { lookup: (name, version) => map.get(`${name}@${version}`) };
}

export interface ResolvedMeta {
  declaredLicense?: string;
  declaredLicenseSource?: 'package-json' | 'license-file';
  licenseText?: string;
  copyright?: string;
  upstreamUrl?: string;
  licenseFileName?: string;
}

function licenseString(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { type?: unknown }).type === 'string')
    return (raw as { type: string }).type;
  if (Array.isArray(raw) && raw.length > 0) return licenseString(raw[0]);
  return undefined;
}

const LICENSE_FILE_RE = /^(licen[sc]e|copying|copyright)(\..+)?$/i;

/**
 * license inference from verbatim text — many published packages omit the
 * package.json license field but ship a LICENSE file (svelte-toolbelt et al).
 * Signature matching on the first 600 chars; conservative ids (`-only`) where
 * the text alone cannot prove an `-or-later` clause.
 */
function inferLicenseFromText(text: string): string | undefined {
  const head = text.slice(0, 600);
  if (/MIT License|Permission is hereby granted, free of charge/i.test(head)) return 'MIT';
  if (/Apache License[\s\S]{0,80}Version 2\.0/i.test(head)) return 'Apache-2.0';
  if (/ISC License|Permission to use, copy, modify, and\/or distribute/i.test(head)) return 'ISC';
  if (/GNU LESSER GENERAL PUBLIC LICENSE[\s\S]{0,100}Version 3/i.test(head)) return 'LGPL-3.0-only';
  if (/GNU GENERAL PUBLIC LICENSE[\s\S]{0,100}Version 3/i.test(head)) return 'GPL-3.0-only';
  if (/Mozilla Public License[\s\S]{0,80}Version 2\.0/i.test(head)) return 'MPL-2.0';
  if (/Eclipse Public License/i.test(head)) return 'EPL-2.0';
  if (/SIL OPEN FONT LICENSE/i.test(head)) return 'OFL-1.1';
  if (/Redistribution and use in source and binary forms/i.test(head)) return 'BSD-3-Clause';
  return undefined;
}

export function resolvePackageMeta(dir: string): ResolvedMeta {
  const meta: ResolvedMeta = {};
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      license?: unknown;
      licenses?: unknown;
      homepage?: string;
      repository?: { url?: string } | string;
    };
    meta.declaredLicense = licenseString(pkg.license) ?? licenseString(pkg.licenses);
    if (meta.declaredLicense) meta.declaredLicenseSource = 'package-json';
    if (typeof pkg.homepage === 'string') meta.upstreamUrl = pkg.homepage;
    else if (pkg.repository && typeof pkg.repository === 'object' && pkg.repository.url)
      meta.upstreamUrl = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
    else if (typeof pkg.repository === 'string') meta.upstreamUrl = pkg.repository;
  } catch {
    return meta;
  }
  try {
    for (const f of readdirSync(dir)) {
      if (LICENSE_FILE_RE.test(f)) {
        const text = readFileSync(join(dir, f), 'utf8');
        meta.licenseText = text;
        meta.licenseFileName = f;
        if (!meta.declaredLicense) {
          const inferred = inferLicenseFromText(text);
          if (inferred) {
            meta.declaredLicense = inferred;
            meta.declaredLicenseSource = 'license-file';
          }
        }
        const m = text.match(/copyright[^\n]*/i);
        if (m) meta.copyright = m[0].trim();
        break;
      }
    }
  } catch {
    /* unreadable dir — metadata stays partial, gate decides */
  }
  return meta;
}
