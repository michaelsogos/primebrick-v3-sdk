/**
 * pnpm-lock.yaml v9 adapter — targeted parser + closure walker.
 *
 * Zero-dep by tools convention: parses the machine-generated subset of the
 * lockfile format (importers / packages / snapshots sections) with an
 * indentation state machine. The lockfile is the canonical input because it
 * carries ALL optional platform binaries — unlike the installed tree, which
 * only holds the current machine's platform.
 */

import { matchesNodeNative } from './overlay';

export interface LockDep {
  name: string;
  /** raw version — may carry peer suffix `(peer@x)` or be `link:../path` */
  version: string;
}

export interface LockSnapshot {
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
}

export interface PnpmLock {
  importers: Map<
    string,
    { dependencies: LockDep[]; devDependencies: LockDep[]; optionalDependencies: LockDep[] }
  >;
  /** key: `name@version` possibly with peer suffix */
  snapshots: Map<string, LockSnapshot>;
  /** key: `name@version` base (no peer suffix) → platform constraints */
  platform: Map<string, { os?: string[]; cpu?: string[] }>;
}

function unquote(s: string): string {
  return s.replace(/^'|'$/g, '');
}

function keyOf(line: string): string {
  return unquote(line.trim().replace(/:\s*(\{\})?\s*$/, ''));
}

function bracketList(v: string): string[] {
  const m = v.match(/\[(.*)\]/);
  if (!m) return [];
  return m[1].split(',').map((x) => x.trim()).filter(Boolean);
}

const RE_TOP = /^(\w[\w-]*):\s*$/;
const RE_L2 = /^ {2}(\S.*):(\s*\{\})?\s*$/;
const RE_L4HEAD = /^ {4}(dependencies|devDependencies|optionalDependencies):\s*$/;
const RE_L4META = /^ {4}(os|cpu|resolution|engines|peerDependencies|optional|deprecated|hasBin|libc)(:|\b)/;
const RE_L6DEP = /^ {6}(\S[^:]+):\s*(\S+)\s*$/;
const RE_L8KV = /^ {8}(specifier|version):\s*(\S+)\s*$/;

export function parsePnpmLock(text: string): PnpmLock {
  const lock: PnpmLock = { importers: new Map(), snapshots: new Map(), platform: new Map() };
  type Section = 'none' | 'importers' | 'packages' | 'snapshots';
  let section: Section = 'none';
  let importer = '';
  let depGroup: 'dependencies' | 'devDependencies' | 'optionalDependencies' | '' = '';
  let depName = '';
  let pkgKey = '';
  let snapKey = '';
  let snapGroup: 'dependencies' | 'optionalDependencies' | '' = '';

  const ensureImporter = (path: string) => {
    if (!lock.importers.has(path))
      lock.importers.set(path, { dependencies: [], devDependencies: [], optionalDependencies: [] });
    return lock.importers.get(path)!;
  };
  const ensureSnap = (key: string) => {
    if (!lock.snapshots.has(key)) lock.snapshots.set(key, { dependencies: {}, optionalDependencies: {} });
    return lock.snapshots.get(key)!;
  };

  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;

    const top = line.match(RE_TOP);
    if (top && !line.startsWith(' ')) {
      section = (['importers', 'packages', 'snapshots'].includes(top[1]) ? top[1] : 'none') as Section;
      importer = depGroup = depName = pkgKey = snapKey = snapGroup = '' as never;
      continue;
    }
    if (line.startsWith('lockfileVersion') || line.startsWith('settings') || section === 'none') continue;

    if (section === 'importers') {
      const l2 = line.match(RE_L2);
      if (l2 && !line.startsWith('    ')) {
        importer = keyOf(l2[1] + ':');
        ensureImporter(importer);
        depGroup = depName = '' as never;
        continue;
      }
      const l4 = line.match(RE_L4HEAD);
      if (l4) {
        depGroup = l4[1] as typeof depGroup;
        continue;
      }
      const l6 = line.match(/^ {6}(\S[^:]+):\s*$/);
      if (l6 && depGroup) {
        depName = unquote(l6[1]);
        continue;
      }
      const l8 = line.match(RE_L8KV);
      if (l8 && depName && l8[1] === 'version' && depGroup) {
        ensureImporter(importer)[depGroup].push({ name: depName, version: l8[2] });
        depName = '';
      }
      continue;
    }

    if (section === 'packages') {
      const l2 = line.match(RE_L2);
      if (l2 && !line.startsWith('    ')) {
        pkgKey = keyOf(l2[1] + ':');
        continue;
      }
      const osm = line.match(/^ {4}os:\s*(\[.*\])\s*$/);
      if (osm && pkgKey) {
        const cur = lock.platform.get(pkgKey) ?? {};
        cur.os = bracketList(osm[1]);
        lock.platform.set(pkgKey, cur);
        continue;
      }
      const cpum = line.match(/^ {4}cpu:\s*(\[.*\])\s*$/);
      if (cpum && pkgKey) {
        const cur = lock.platform.get(pkgKey) ?? {};
        cur.cpu = bracketList(cpum[1]);
        lock.platform.set(pkgKey, cur);
        continue;
      }
      continue;
    }

    if (section === 'snapshots') {
      const l2 = line.match(RE_L2);
      if (l2 && !line.startsWith('    ')) {
        snapKey = keyOf(l2[1] + ':');
        ensureSnap(snapKey);
        snapGroup = '';
        continue;
      }
      const l4 = line.match(/^ {4}(dependencies|optionalDependencies):\s*$/);
      if (l4) {
        snapGroup = l4[1] as typeof snapGroup;
        continue;
      }
      if (line.match(RE_L4META) && !line.match(/^ {4}(dependencies|optionalDependencies)/)) {
        snapGroup = '';
        continue;
      }
      const l6 = line.match(RE_L6DEP);
      if (l6 && snapGroup && snapKey) {
        ensureSnap(snapKey)[snapGroup][unquote(l6[1])] = l6[2];
      }
      continue;
    }
  }
  return lock;
}

export interface ClosureOptions {
  os?: string;
  cpu?: string;
  includeDev?: boolean;
  /** browser artifact — node-native roots are excluded (they can never be bundled) */
  browser?: boolean;
  /** override patterns for node-native exclusion; defaults to the canonical overlay list */
  nodeNativePatterns?: string[];
}

export interface ClosurePackage {
  name: string;
  version: string;
  optional: boolean;
}

function baseVersion(raw: string): string {
  const i = raw.indexOf('(');
  return i === -1 ? raw : raw.slice(0, i);
}

export function computeClosure(lock: PnpmLock, importerPath: string, opts: ClosureOptions = {}): ClosurePackage[] {
  const result = new Map<string, ClosurePackage>();
  const queue: { name: string; version: string; optional: boolean }[] = [];

  const seed = (impPath: string) => {
    const imp = lock.importers.get(impPath);
    if (!imp) return;
    for (const d of imp.dependencies) queue.push({ name: d.name, version: d.version, optional: false });
    for (const d of imp.optionalDependencies) queue.push({ name: d.name, version: d.version, optional: true });
    if (opts.includeDev)
      for (const d of imp.devDependencies) queue.push({ name: d.name, version: d.version, optional: false });
  };
  seed(importerPath);

  const visitedImporters = new Set<string>([importerPath]);
  while (queue.length > 0) {
    let item = queue.shift()!;
    if (item.version.startsWith('link:')) {
      const target = item.version.slice('link:'.length);
      if (!visitedImporters.has(target)) {
        visitedImporters.add(target);
        seed(target);
      }
      continue;
    }
    // pnpm alias edges: dep `string-width-cjs` carries value `string-width@4.2.3`
    // (or `npm:string-width@4.2.3` in importer entries) — resolve to the REAL
    // package; the alias is a graph artifact, the shipped code is the target.
    if (!/^\d/.test(item.version)) {
      const aliased = item.version.startsWith('npm:') ? item.version.slice(4) : item.version;
      const at = aliased.lastIndexOf('@');
      if (at > 0) {
        item = { name: aliased.slice(0, at), version: aliased.slice(at + 1), optional: item.optional };
      }
    }
    if (opts.browser) {
      if (matchesNodeNative(item.name, opts.nodeNativePatterns)) continue;
    }
    const base = baseVersion(item.version);
    const key = `${item.name}@${base}`;
    if (result.has(key)) continue;

    const plat = lock.platform.get(key);
    // browser artifacts: platform-constrained binaries are excluded as a CLASS —
    // a native .node/.wasm binary can never ship in a browser bundle, regardless
    // of which os/cpu it targets. no whack-a-mole name lists needed for binaries.
    if (opts.browser && (plat?.os || plat?.cpu)) continue;
    if (plat?.os && opts.os && !plat.os.includes(opts.os)) continue;
    if (plat?.cpu && opts.cpu && !plat.cpu.includes(opts.cpu)) continue;

    result.set(key, { name: item.name, version: base, optional: item.optional });

    const snap = lock.snapshots.get(`${item.name}@${item.version}`) ?? lock.snapshots.get(key);
    if (!snap) continue;
    for (const [dn, dv] of Object.entries(snap.dependencies))
      queue.push({ name: dn, version: dv, optional: item.optional });
    for (const [dn, dv] of Object.entries(snap.optionalDependencies))
      queue.push({ name: dn, version: dv, optional: true });
  }

  return [...result.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}
