/**
 * WS-A Turn 2 spec — lockfile adapter, install-tree resolution, CLI file emission.
 *
 * Fixture-driven: a hand-written pnpm-lock v9 subset mirroring the real
 * workspace format (indentation, link: workspace deps, peer suffixes,
 * os/cpu platform metadata) + a synthetic node_modules tree built in tmpdir.
 * Persistent deliverable — never a throwaway probe.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePnpmLock, computeClosure } from '../licensing/lockfile';
import { buildInstallIndex, resolvePackageMeta } from '../licensing/resolve';
import { runCli } from '../licensing/cli';

const LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  ../app:
    dependencies:
      '@scope/lib':
        specifier: workspace:*
        version: link:../lib
      direct-a:
        specifier: 1.0.0
        version: 1.0.0(peer-x@9.9.9)
      peer-x:
        specifier: 9.9.9
        version: 9.9.9
    devDependencies:
      dev-only:
        specifier: 3.0.0
        version: 3.0.0

  ../lib:
    dependencies:
      chain-b:
        specifier: 2.0.0
        version: 2.0.0

packages:

  chain-b@2.0.0:
    resolution: {integrity: sha512-aaa}

  dev-only@3.0.0:
    resolution: {integrity: sha512-bbb}

  direct-a@1.0.0:
    resolution: {integrity: sha512-ccc}
    peerDependencies:
      peer-x: 9.9.9

  leaf-c@4.0.0:
    resolution: {integrity: sha512-ddd}

  peer-x@9.9.9:
    resolution: {integrity: sha512-eee}

  plat-linux@1.0.0:
    resolution: {integrity: sha512-fff}
    cpu: [x64]
    os: [linux]

  plat-linuxmusl@1.0.0:
    resolution: {integrity: sha512-ggg}
    cpu: [x64]
    os: [linux]
  plat-win32@1.0.0:
    resolution: {integrity: sha512-hhh}
    cpu: [x64]
    os: [win32]

  sharpish@1.0.0:
    resolution: {integrity: sha512-iii}

snapshots:

  chain-b@2.0.0:
    dependencies:
      leaf-c: 4.0.0

  dev-only@3.0.0: {}

  direct-a@1.0.0(peer-x@9.9.9):
    dependencies:
      leaf-c: 4.0.0
      peer-x: 9.9.9

  leaf-c@4.0.0: {}

  peer-x@9.9.9: {}

  sharpish@1.0.0:
    optionalDependencies:
      plat-linux: 1.0.0
      plat-linuxmusl: 1.0.0
      plat-win32: 1.0.0
`;

// extend fixture: app also depends on sharpish to exercise platform filtering
const LOCKFILE2 = LOCKFILE.replace(
  '      peer-x:\n        specifier: 9.9.9\n        version: 9.9.9\n',
  '      peer-x:\n        specifier: 9.9.9\n        version: 9.9.9\n      sharpish:\n        specifier: 1.0.0\n        version: 1.0.0\n',
);

describe('lockfile adapter — parsePnpmLock', () => {
  const lock = parsePnpmLock(LOCKFILE2);

  it('parses importers with runtime/dev separation and raw versions (link:, peer suffix)', () => {
    const app = lock.importers.get('../app');
    expect(app).toBeDefined();
    expect(app!.dependencies.map((d) => d.name).sort()).toEqual(['@scope/lib', 'direct-a', 'peer-x', 'sharpish']);
    expect(app!.dependencies.find((d) => d.name === '@scope/lib')!.version).toBe('link:../lib');
    expect(app!.dependencies.find((d) => d.name === 'direct-a')!.version).toBe('1.0.0(peer-x@9.9.9)');
    expect(app!.devDependencies.map((d) => d.name)).toEqual(['dev-only']);
  });

  it('parses snapshots dependency and optionalDependency edges', () => {
    const snap = lock.snapshots.get('direct-a@1.0.0(peer-x@9.9.9)');
    expect(snap).toBeDefined();
    expect(snap!.dependencies['leaf-c']).toBe('4.0.0');
    const sharpish = lock.snapshots.get('sharpish@1.0.0');
    expect(sharpish!.optionalDependencies['plat-win32']).toBe('1.0.0');
  });

  it('extracts os/cpu platform metadata from the packages section', () => {
    expect(lock.platform.get('plat-win32@1.0.0')).toEqual({ os: ['win32'], cpu: ['x64'] });
    expect(lock.platform.get('plat-linux@1.0.0')!.os).toEqual(['linux']);
  });
});

describe('lockfile adapter — computeClosure', () => {
  const lock = parsePnpmLock(LOCKFILE2);

  it('walks direct + transitive edges, dedupes, strips peer suffixes, sorted output', () => {
    const closure = computeClosure(lock, '../app', { os: 'linux', cpu: 'x64' });
    const keys = closure.map((p) => `${p.name}@${p.version}`);
    expect(keys).toContain('direct-a@1.0.0');
    expect(keys).toContain('leaf-c@4.0.0');
    expect(keys).not.toContain('direct-a@1.0.0(peer-x@9.9.9)');
    expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('chases link: workspace deps into the target importer', () => {
    const closure = computeClosure(lock, '../app', { os: 'linux', cpu: 'x64' });
    const keys = closure.map((p) => `${p.name}@${p.version}`);
    // chain-b is only reachable through @scope/lib → link:../lib
    expect(keys).toContain('chain-b@2.0.0');
  });

  it('excludes devDependencies by default', () => {
    const closure = computeClosure(lock, '../app', { os: 'linux', cpu: 'x64' });
    expect(closure.map((p) => p.name)).not.toContain('dev-only');
  });

  it('platform filter: linux target keeps linux+linuxmusl optional binaries, drops win32', () => {
    const closure = computeClosure(lock, '../app', { os: 'linux', cpu: 'x64' });
    const names = closure.map((p) => p.name);
    expect(names).toContain('plat-linux');
    expect(names).toContain('plat-linuxmusl');
    expect(names).not.toContain('plat-win32');
    // the non-platform parent is unaffected
    expect(names).toContain('sharpish');
  });

  it('browser closure: node-only native binaries never ship in a browser artifact', () => {
    // sharp/@img-style native binaries physically cannot be bundled into a
    // browser artifact — listing them would make the notices document FALSE.
    // over-inclusion is compliance-safe but document-precision matters: the
    // browser closure must exclude node-native packages even when the platform matches.
    const closure = computeClosure(lock, '../app', { browser: true, nodeNativePatterns: ['sharpish', 'plat-*'] });
    const names = closure.map((p) => p.name);
    expect(names).not.toContain('sharpish');
    expect(names).not.toContain('plat-linux');
    // pure-js deps are unaffected
    expect(names).toContain('leaf-c');
    expect(names).toContain('chain-b');
  });

  it('browser closure: without the flag the same packages stay in (no regression)', () => {
    const closure = computeClosure(lock, '../app', { os: 'linux', cpu: 'x64' });
    expect(closure.map((p) => p.name)).toContain('sharpish');
  });
});

describe('install-tree resolution', () => {
  let root: string;
  let nm: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'lic-fixture-'));
    nm = join(root, 'node_modules');
    const mk = (rel: string, pkg: object, licenseFile?: { name: string; text: string }) => {
      const dir = join(nm, '.pnpm', rel, 'node_modules');
      mkdirSync(dir, { recursive: true });
      const pkgName = (pkg as { name: string }).name;
      const target = join(dir, ...pkgName.split('/'));
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'package.json'), JSON.stringify(pkg));
      if (licenseFile) writeFileSync(join(target, licenseFile.name), licenseFile.text);
    };
    mk('leaf-c@4.0.0', { name: 'leaf-c', version: '4.0.0', license: 'MIT' }, { name: 'LICENSE', text: 'MIT License\n\nCopyright (c) 2024 Leaf Author\n\nPermission is hereby granted' });
    mk('@scope+lib@1.0.0_peer-x@9.9.9_abc123', { name: '@scope/lib', version: '1.0.0', license: 'Apache-2.0' });
    mk('no-license-pkg@1.0.0', { name: 'no-license-pkg', version: '1.0.0' });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('index locates unscoped, scoped and peer-hashed pnpm dirs', () => {
    const idx = buildInstallIndex(nm);
    expect(idx.lookup('leaf-c', '4.0.0')).toBeDefined();
    expect(idx.lookup('@scope/lib', '1.0.0')).toBeDefined();
    expect(idx.lookup('missing', '0.0.0')).toBeUndefined();
  });

  it('reads license field and extracts LICENSE file content', () => {
    const idx = buildInstallIndex(nm);
    const meta = resolvePackageMeta(idx.lookup('leaf-c', '4.0.0')!);
    expect(meta.declaredLicense).toBe('MIT');
    expect(meta.licenseText).toContain('Permission is hereby granted');
    expect(meta.copyright).toContain('Leaf Author');
  });

  it('missing license metadata resolves to undefined fields, never throws', () => {
    const idx = buildInstallIndex(nm);
    const meta = resolvePackageMeta(idx.lookup('no-license-pkg', '1.0.0')!);
    expect(meta.declaredLicense).toBeUndefined();
    expect(meta.licenseText).toBeUndefined();
  });
});

describe('cli — end-to-end file emission', () => {
  let root: string;
  let nm: string;
  let lockPath: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'lic-cli-'));
    nm = join(root, 'node_modules');
    lockPath = join(root, 'pnpm-lock.yaml');
    writeFileSync(lockPath, LOCKFILE2);
    const mk = (rel: string, pkg: object, licenseFile?: { name: string; text: string }) => {
      const pkgName = (pkg as { name: string }).name;
      const target = join(nm, '.pnpm', rel, 'node_modules', ...pkgName.split('/'));
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'package.json'), JSON.stringify(pkg));
      if (licenseFile) writeFileSync(join(target, licenseFile.name), licenseFile.text);
    };
    mk('direct-a@1.0.0_peer-x@9.9.9', { name: 'direct-a', version: '1.0.0', license: 'MIT' }, { name: 'LICENSE', text: 'MIT License\n\nCopyright (c) 2024 A\n\nPermission is hereby granted' });
    mk('leaf-c@4.0.0', { name: 'leaf-c', version: '4.0.0', license: 'MIT' }, { name: 'LICENSE', text: 'MIT License\n\nCopyright (c) 2024 Leaf Author\n\nPermission is hereby granted' });
    mk('chain-b@2.0.0', { name: 'chain-b', version: '2.0.0', license: 'Apache-2.0' }, { name: 'LICENSE', text: 'Apache License\nVersion 2.0, January 2004' });
    mk('peer-x@9.9.9', { name: 'peer-x', version: '9.9.9', license: 'ISC' }, { name: 'LICENSE', text: 'ISC License\n\nCopyright (c) 2024 X' });
    mk('sharpish@1.0.0', { name: 'sharpish', version: '1.0.0', license: 'Apache-2.0' }, { name: 'LICENSE', text: 'Apache License\nVersion 2.0' });
    mk('plat-linux@1.0.0', { name: 'plat-linux', version: '1.0.0', license: 'LGPL-3.0-or-later' }, { name: 'LICENSE', text: 'GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007' });
    mk('plat-linuxmusl@1.0.0', { name: 'plat-linuxmusl', version: '1.0.0', license: 'LGPL-3.0-or-later' }, { name: 'LICENSE', text: 'GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007' });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('writes notices, manifest, spdx and licenses/*.txt — deterministic and complete', async () => {
    const outDir = join(root, 'out');
    const res = await runCli({ lockfile: lockPath, importer: '../app', artifact: 'fixture-app', os: 'linux', cpu: 'x64', nodeModulesDir: nm, outDir });
    expect(res.ok).toBe(true);
    expect(existsSync(join(outDir, 'THIRD-PARTY-NOTICES.md'))).toBe(true);
    expect(existsSync(join(outDir, 'licensing-manifest.json'))).toBe(true);
    expect(existsSync(join(outDir, 'licensing-sbom.spdx.json'))).toBe(true);
    // license texts — one per distinct concluded license present
    expect(existsSync(join(outDir, 'licenses', 'MIT.txt'))).toBe(true);
    expect(existsSync(join(outDir, 'licenses', 'Apache-2.0.txt'))).toBe(true);
    expect(existsSync(join(outDir, 'licenses', 'LGPL-3.0-or-later.txt'))).toBe(true);
    expect(existsSync(join(outDir, 'licenses', 'GPL-3.0-or-later.txt'))).toBe(true);
    // verbatim carrier text, not a template
    expect(readFileSync(join(outDir, 'licenses', 'MIT.txt'), 'utf8')).toContain('Permission is hereby granted');
    expect(readFileSync(join(outDir, 'licenses', 'LGPL-3.0-or-later.txt'), 'utf8')).toContain('GNU LESSER GENERAL PUBLIC LICENSE');
    // win32 binary never appears in a linux artifact
    const notices = readFileSync(join(outDir, 'THIRD-PARTY-NOTICES.md'), 'utf8');
    for (const ref of [...notices.matchAll(/`licenses\/([^`]+)`/g)].map((m) => m[1])) {
      expect(existsSync(join(outDir, 'licenses', ref)), `notices reference licenses/${ref}`).toBe(true);
    }
    expect(notices).not.toContain('licenses/Apache-2.0 AND LGPL-3.0-or-later.txt');
    expect(notices).not.toContain('plat-win32');
    expect(notices).toContain('chain-b@2.0.0');
    // deterministic: second run byte-identical
    const first = readFileSync(join(outDir, 'licensing-manifest.json'), 'utf8');
    await runCli({ lockfile: lockPath, importer: '../app', artifact: 'fixture-app', os: 'linux', cpu: 'x64', nodeModulesDir: nm, outDir });
    expect(readFileSync(join(outDir, 'licensing-manifest.json'), 'utf8')).toBe(first);
  });

  it('embedded canonical fallback — stripped carriers still yield verbatim copyleft texts', async () => {
    // strip only the license TEXT files — metadata stays, text is gone:
    // models foreign-platform binaries never present in the install tree
    rmSync(join(nm, '.pnpm', 'plat-linux@1.0.0', 'node_modules', 'plat-linux', 'LICENSE'), { force: true });
    rmSync(join(nm, '.pnpm', 'plat-linuxmusl@1.0.0', 'node_modules', 'plat-linuxmusl', 'LICENSE'), { force: true });
    const outDir = join(root, 'out2');
    const res = await runCli({ lockfile: lockPath, importer: '../app', artifact: 'fixture-app', os: 'linux', cpu: 'x64', nodeModulesDir: nm, outDir });
    expect(res.ok).toBe(true);
    const text = readFileSync(join(outDir, 'licenses', 'LGPL-3.0-or-later.txt'), 'utf8');
    expect(text).toContain('GNU LESSER GENERAL PUBLIC LICENSE');
    expect(text).toContain('GNU GENERAL PUBLIC LICENSE');
  });

  it('missing text for a copyleft license outside the canonical set is a gate violation', async () => {
    // EPL-1.0 is classifier-known weak-copyleft but NOT in the embedded set —
    // declared license present, no carrier, no canonical fallback → must fail
    const { readFileSync: rf, writeFileSync: wf } = await import('node:fs');
    for (const rel of ['plat-linux@1.0.0', 'plat-linuxmusl@1.0.0']) {
      const pj = join(nm, '.pnpm', rel, 'node_modules', rel.split('@')[0], 'package.json');
      const pkg = JSON.parse(rf(pj, 'utf8'));
      pkg.license = 'EPL-1.0';
      wf(pj, JSON.stringify(pkg));
    }
    const outDir = join(root, 'out3');
    const res = await runCli({ lockfile: lockPath, importer: '../app', artifact: 'fixture-app', os: 'linux', cpu: 'x64', nodeModulesDir: nm, outDir });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.includes('EPL-1.0') && /text/i.test(v))).toBe(true);
  });
});

const PLATFORM_LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  ../app:
    dependencies:
      deep-chain:
        specifier: 1.0.0
        version: 1.0.0
      required-platform:
        specifier: 1.0.0
        version: 1.0.0
    optionalDependencies:
      optional-platform:
        specifier: 1.0.0
        version: 1.0.0

  ../zero:

packages:

  deep-chain@1.0.0:
    resolution: {integrity: sha512-aaa}

  dual-platform@1.0.0:
    resolution: {integrity: sha512-bbb}
    cpu: [x64]
    os: [linux]

  mid-chain@1.0.0:
    resolution: {integrity: sha512-ccc}

  optional-private@1.0.0:
    resolution: {integrity: sha512-ddd}

  optional-platform@1.0.0:
    resolution: {integrity: sha512-eee}
    cpu: [x64]
    os: [linux]

  required-platform@1.0.0:
    resolution: {integrity: sha512-fff}
    cpu: [x64]
    os: [linux]

  shared-js@1.0.0:
    resolution: {integrity: sha512-ggg}

snapshots:

  deep-chain@1.0.0:
    dependencies:
      mid-chain: 1.0.0

  dual-platform@1.0.0: {}

  mid-chain@1.0.0:
    dependencies:
      dual-platform: 1.0.0
      shared-js: 1.0.0

  optional-private@1.0.0: {}

  optional-platform@1.0.0:
    dependencies:
      dual-platform: 1.0.0
      optional-private: 1.0.0

  required-platform@1.0.0: {}

  shared-js@1.0.0: {}
`;

describe('lockfile adapter — platform-neutral npm closure', () => {
  const lock = parsePnpmLock(PLATFORM_LOCKFILE);

  it('excludes optional-only os/cpu packages and their private subtrees, keeps required platform packages and cross-platform JS', () => {
    const closure = computeClosure(lock, '../app', {});
    const names = closure.map((p) => p.name);
    expect(names).not.toContain('optional-platform');
    expect(names).not.toContain('optional-private');
    expect(names).toContain('required-platform');
    expect(names).toContain('dual-platform');
    expect(names).toContain('shared-js');
  });

  it('required reachability wins over optional-first traversal order', () => {
    const closure = computeClosure(lock, '../app', {});
    const dual = closure.find((p) => p.name === 'dual-platform');
    expect(dual).toBeDefined();
    expect(dual!.optional).toBe(false);
  });

  it('docker linux-x64 target regression: matching optional platform binaries stay in the closure', () => {
    const closure = computeClosure(lock, '../app', { os: 'linux', cpu: 'x64' });
    const names = closure.map((p) => p.name);
    expect(names).toContain('optional-platform');
    expect(names).toContain('optional-private');
  });
});

describe('cli — platform-neutral npm artifact rendering', () => {
  let root: string;
  let nm: string;
  let lockPath: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'lic-npm-fixture-'));
    nm = join(root, 'node_modules');
    lockPath = join(root, 'pnpm-lock.yaml');
    writeFileSync(lockPath, PLATFORM_LOCKFILE);
    const mk = (name: string, license = 'MIT', licenseText?: string) => {
      const target = join(nm, '.pnpm', `${name}@1.0.0`, 'node_modules', ...name.split('/'));
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version: '1.0.0', license }));
      if (licenseText) writeFileSync(join(target, 'LICENSE'), licenseText);
    };
    const mitText = 'MIT License\n\nCopyright (c) 2026 Fixture\n\nPermission is hereby granted';
    for (const name of ['deep-chain', 'mid-chain', 'required-platform', 'dual-platform', 'optional-platform', 'optional-private'])
      mk(name, 'MIT', mitText);
    mk('shared-js', 'MIT/X11', mitText);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('emits truthful platform-neutral notices: optional os/cpu class disclosed, required platform deps retained, slash license filename coherent', async () => {
    const outDir = join(root, 'out-npm');
    const res = await runCli({ lockfile: lockPath, importer: '../app', artifact: 'npm-fixture', nodeModulesDir: nm, outDir });
    expect(res.ok).toBe(true);
    const notices = readFileSync(join(outDir, 'THIRD-PARTY-NOTICES.md'), 'utf8');
    expect(notices).toContain('## Optional platform-specific packages');
    expect(notices).toContain('selected by the consuming platform at install time');
    expect(notices).toContain('required-platform@1.0.0');
    expect(notices).toContain('dual-platform@1.0.0');
    expect(notices).toContain('shared-js@1.0.0');
    expect(notices).not.toContain('| optional-platform@1.0.0 |');
    expect(notices).not.toContain('| optional-private@1.0.0 |');
    expect(notices).toContain('licenses/MIT-X11.txt');
    expect(notices).not.toContain('licenses/MIT/X11.txt');
    expect(existsSync(join(outDir, 'licenses', 'MIT-X11.txt'))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(outDir, 'licensing-manifest.json'), 'utf8'));
    expect(manifest.platformExcluded).toEqual([{ name: 'optional-platform', version: '1.0.0' }]);
    for (const ref of [...notices.matchAll(/`licenses\/([^`]+)`/g)].map((m) => m[1])) {
      expect(existsSync(join(outDir, 'licenses', ref)), `notices reference licenses/${ref}`).toBe(true);
    }
  });

  it('zero-runtime-dependency artifacts tell the end user the truth instead of rendering an empty dependency table', async () => {
    const outDir = join(root, 'out-zero');
    const res = await runCli({ lockfile: lockPath, importer: '../zero', artifact: 'npm-zero', nodeModulesDir: nm, outDir });
    expect(res.ok).toBe(true);
    const manifest = JSON.parse(readFileSync(join(outDir, 'licensing-manifest.json'), 'utf8'));
    expect(manifest.packages).toEqual([]);
    const notices = readFileSync(join(outDir, 'THIRD-PARTY-NOTICES.md'), 'utf8');
    expect(notices).toContain('This distribution has no third-party runtime dependencies.');
    expect(notices).not.toContain('The third-party components listed below');
  });
});
