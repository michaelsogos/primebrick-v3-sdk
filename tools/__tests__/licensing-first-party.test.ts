/**
 * first-party boundary — persistent contract spec (RED-first).
 *
 * End-user contracts encoded (Turn J2a, licensing-compliance-engine plan PART J F-J3):
 *  - a brick's scan NEVER re-examines the first-party chain: `@primebrick/*`
 *    packages pulled from the registry are PrimeBrick's consolidated
 *    responsibility — the brick dev cannot and must not answer for them;
 *  - dependencies reachable ONLY through first-party disappear from the brick
 *    closure — they are inside the consolidated boundary;
 *  - a dependency reachable ALSO through the brick's own graph stays — the
 *    brick answers for what it directly or transitively pulls outside the
 *    first-party boundary (shared-dep edge case, pinned in the plan);
 *  - the boundary is VISIBLE: the manifest declares which first-party roots
 *    were consolidated, so an auditor can see exactly where responsibility
 *    was transferred — transparency, never silent pruning;
 *  - retrocompatibility: an artifact with zero first-party registry packages
 *    produces byte-identical output — no new manifest keys, no notices drift.
 *
 * Closure fixtures in-memory (pnpm-lock v9 subset, adapters style).
 */

import { describe, it, expect } from 'vitest';
import { parsePnpmLock, computeClosureDetailed } from '../licensing/lockfile';
import { runEngine } from '../licensing/engine';

const LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  ../brick:
    dependencies:
      '@primebrick/sdk':
        specifier: 3.5.8
        version: 3.5.8
      brick-lib:
        specifier: 1.0.0
        version: 1.0.0

packages:

  '@primebrick/sdk@3.5.8':
    resolution: {integrity: sha512-aaa}

  brick-lib@1.0.0:
    resolution: {integrity: sha512-bbb}

  fp-only-a@1.0.0:
    resolution: {integrity: sha512-ccc}

  fp-only-b@1.0.0:
    resolution: {integrity: sha512-ddd}

  shared-dep@2.0.0:
    resolution: {integrity: sha512-eee}

snapshots:

  '@primebrick/sdk@3.5.8':
    dependencies:
      fp-only-a: 1.0.0
      shared-dep: 2.0.0

  brick-lib@1.0.0:
    dependencies:
      shared-dep: 2.0.0

  fp-only-a@1.0.0:
    dependencies:
      fp-only-b: 1.0.0

  fp-only-b@1.0.0: {}

  shared-dep@2.0.0: {}
`;

const lock = parsePnpmLock(LOCKFILE);
const closure = computeClosureDetailed(lock, '../brick');
const names = closure.packages.map((p) => `${p.name}@${p.version}`);

describe('first-party boundary — closure pruning', () => {
  it('prunes the first-party root: @primebrick/sdk is never in the brick closure', () => {
    expect(names).not.toContain('@primebrick/sdk@3.5.8');
  });

  it('prunes transitive deps reachable ONLY through first-party (fp-only-a → fp-only-b)', () => {
    expect(names).not.toContain('fp-only-a@1.0.0');
    expect(names).not.toContain('fp-only-b@1.0.0');
  });

  it('KEEPS the shared dep reachable also through the brick own graph — brick responsibility wins', () => {
    expect(names).toContain('shared-dep@2.0.0');
    expect(names).toContain('brick-lib@1.0.0');
  });

  it('declares the consolidated first-party roots visibly in the closure result', () => {
    expect(closure.firstPartyConsolidated).toEqual([{ name: '@primebrick/sdk', version: '3.5.8' }]);
  });

  it('yields an empty consolidation list when no first-party registry packages exist', () => {
    const plain = computeClosureDetailed(lock, '../brick').packages;
    expect(plain.length).toBeGreaterThan(0);
    const noFp = computeClosureDetailed(parsePnpmLock(LOCKFILE.replace(/@primebrick\/sdk/g, 'external-sdk')), '../brick');
    expect(noFp.firstPartyConsolidated).toEqual([]);
    expect(noFp.packages.map((p) => p.name)).toContain('fp-only-a');
  });
});

describe('first-party boundary — engine/manifest visibility', () => {
  const pkgs = [
    { name: 'shared-dep', version: '2.0.0', declaredLicense: 'MIT' },
    { name: 'brick-lib', version: '1.0.0', declaredLicense: 'MIT' },
  ];

  it('renders firstPartyConsolidated in the manifest when non-empty', async () => {
    const r = await runEngine({
      artifact: 'test-brick',
      platform: 'any',
      packages: pkgs,
      firstPartyConsolidated: [{ name: '@primebrick/sdk', version: '3.5.8' }],
    });
    expect(r.ok).toBe(true);
    const m = JSON.parse(r.artifacts.manifestJson);
    expect(m.firstPartyConsolidated).toEqual([{ name: '@primebrick/sdk', version: '3.5.8' }]);
  });

  it('never scans a first-party package even if it slipped into the input — it is not brick responsibility', async () => {
    const r = await runEngine({
      artifact: 'test-brick',
      platform: 'any',
      packages: [...pkgs, { name: '@primebrick/sdk', version: '3.5.8' }],
      firstPartyConsolidated: [{ name: '@primebrick/sdk', version: '3.5.8' }],
    });
    expect(r.ok).toBe(true);
    expect(r.resolved.map((p) => p.name)).not.toContain('@primebrick/sdk');
  });

  it('explains the consolidation boundary in the notices document', async () => {
    const r = await runEngine({
      artifact: 'test-brick',
      platform: 'any',
      packages: pkgs,
      firstPartyConsolidated: [{ name: '@primebrick/sdk', version: '3.5.8' }],
    });
    expect(r.artifacts.noticesMd).toMatch(/first-party/i);
    expect(r.artifacts.noticesMd).toContain('@primebrick/sdk');
  });

  it('RETROCOMPAT: zero first-party means zero new keys in the manifest', async () => {
    const r = await runEngine({ artifact: 'test-npm', platform: 'any', packages: pkgs });
    const m = JSON.parse(r.artifacts.manifestJson);
    expect('firstPartyConsolidated' in m).toBe(false);
    expect(r.artifacts.noticesMd).not.toMatch(/first-party/i);
  });
});
