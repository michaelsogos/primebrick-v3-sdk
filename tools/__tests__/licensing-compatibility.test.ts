/**
 * licensing compatibility matrix — persistent contract spec (RED-first).
 *
 * End-user contracts encoded (Turn J1, licensing-compliance-engine plan PART J):
 *  - the policy gate is PARAMETRIC on the brick self-license: the same dep
 *    license yields a different verdict depending on who asks — a commercial
 *    brick and an MIT-licensed distribution are governed by different columns
 *    of the curated compatibility matrix;
 *  - RETROCOMPATIBILITY: an engine run WITHOUT selfLicense is byte-identical
 *    to the pre-J1 behavior — verbatim violation messages, zero new manifest
 *    fields. The default column IS the historical MIT-distribution behavior;
 *  - conditional is not blocking: weak-copyleft/lgpl/font inside a commercial
 *    brick PASS generation, but the conditional verdict is VISIBLE in the
 *    manifest — transparency is the incentive, never a silent pass;
 *  - strong-copyleft is forbidden in both columns; unknown is fail-closed in
 *    both columns — the matrix never relaxes the floor;
 *  - a self-license outside the curated matrix columns is a construction
 *    error — matrix extension is deliberate curation, never inference;
 *  - generated notices never lie: a commercial-licensed distribution must not
 *    claim "PrimeBrick is MIT-licensed open source".
 *
 * Fixtures in-memory; real-stack generation probe in prova del 9.
 */

import { describe, it, expect } from 'vitest';
import { runEngine, type PackageInput } from '../licensing/engine';

function pkg(over: Partial<PackageInput> & { name: string; version: string }): PackageInput {
  return { ...over };
}

const base = { artifact: 'test-npm', platform: 'any' as const };
const COMMERCIAL = 'LicenseRef-Commercial-Acme-1.0';

function manifestOf(r: Awaited<ReturnType<typeof runEngine>>): {
  selfLicense?: string;
  packages: { packageKey: string; policyVerdict?: string; obligations: string[] }[];
} {
  return JSON.parse(r.artifacts.manifestJson);
}

describe('retrocompat — default mode is byte-identical pre-J1 behavior', () => {
  it('keeps the verbatim legacy strong-copyleft violation without selfLicense', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'gpl-lib', version: '1.0.0', declaredLicense: 'GPL-3.0-only' })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toContain('forbidden in PrimeBrick distribution');
  });

  it('emits zero policy surface in the manifest without selfLicense', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'clean-lib', version: '1.0.0', declaredLicense: 'MIT' })],
    });
    expect(r.ok).toBe(true);
    const m = manifestOf(r);
    expect(m.selfLicense).toBeUndefined();
    expect(m.packages[0]?.policyVerdict).toBeUndefined();
  });

  it('keeps weak-copyleft/lgpl obligations unchanged without selfLicense', async () => {
    const r = await runEngine({
      ...base,
      packages: [
        pkg({ name: 'mpl-lib', version: '1.0.0', declaredLicense: 'MPL-2.0' }),
        pkg({ name: 'lgpl-lib', version: '1.0.0', declaredLicense: 'LGPL-3.0-only' }),
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.resolved.find((p) => p.name === 'mpl-lib')?.obligations).toContain('source-direction');
    expect(r.resolved.find((p) => p.name === 'lgpl-lib')?.obligations).toContain('relinking-notice');
  });
});

describe('commercial column — LicenseRef-* self-license', () => {
  it('allows permissive deps with visible allowed verdict and selfLicense in manifest', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'mit-lib', version: '1.0.0', declaredLicense: 'MIT' })],
    });
    expect(r.ok).toBe(true);
    const m = manifestOf(r);
    expect(m.selfLicense).toBe(COMMERCIAL);
    expect(m.packages[0]?.policyVerdict).toBe('allowed');
  });

  it('passes weak-copyleft deps with a visible CONDITIONAL verdict and source-direction obligation', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'mpl-lib', version: '1.0.0', declaredLicense: 'MPL-2.0' })],
    });
    expect(r.ok).toBe(true);
    const p = manifestOf(r).packages.find((x) => x.packageKey === 'mpl-lib@1.0.0');
    expect(p?.policyVerdict).toBe('conditional');
    expect(p?.obligations).toContain('source-direction');
  });

  it('passes lgpl deps with conditional verdict and mandatory relinking-notice', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'lgpl-lib', version: '1.0.0', declaredLicense: 'LGPL-3.0-only' })],
    });
    expect(r.ok).toBe(true);
    const p = manifestOf(r).packages.find((x) => x.packageKey === 'lgpl-lib@1.0.0');
    expect(p?.policyVerdict).toBe('conditional');
    expect(p?.obligations).toContain('relinking-notice');
  });

  it('passes font deps with conditional verdict', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'font-lib', version: '1.0.0', declaredLicense: 'OFL-1.1' })],
    });
    expect(r.ok).toBe(true);
    expect(manifestOf(r).packages[0]?.policyVerdict).toBe('conditional');
  });

  it('FORBIDS strong-copyleft deps with an evidence-shaped matrix violation', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'gpl-lib', version: '1.0.0', declaredLicense: 'GPL-3.0-only' })],
    });
    expect(r.ok).toBe(false);
    const v = r.violations.join('\n');
    expect(v).toMatch(/gpl-lib@1\.0\.0/);
    expect(v).toContain(COMMERCIAL);
    expect(v).toMatch(/forbidden/i);
    expect(v).toMatch(/matrix/i);
  });

  it('stays fail-closed on unknown dep licenses in the commercial column', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'weird-lib', version: '1.0.0', declaredLicense: 'Weird-Custom-9.9' })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/unknown license/i);
  });
});

describe('oss-permissive column — explicit MIT-family self-license', () => {
  it('marks weak-copyleft as ALLOWED (not conditional) — conditionality belongs to the commercial column', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: 'MIT',
      packages: [pkg({ name: 'mpl-lib', version: '1.0.0', declaredLicense: 'MPL-2.0' })],
    });
    expect(r.ok).toBe(true);
    const p = manifestOf(r).packages.find((x) => x.packageKey === 'mpl-lib@1.0.0');
    expect(p?.policyVerdict).toBe('allowed');
    expect(p?.obligations).toContain('source-direction');
  });

  it('forbids strong-copyleft in the oss-permissive column with matrix evidence', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: 'MIT',
      packages: [pkg({ name: 'gpl-lib', version: '1.0.0', declaredLicense: 'GPL-3.0-only' })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/forbidden/i);
    expect(r.violations.join('\n')).toMatch(/matrix/i);
  });
});

describe('matrix governance — never inference', () => {
  it('REJECTS a self-license outside the curated matrix columns as a construction error', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: 'GPL-3.0-only',
      packages: [pkg({ name: 'mit-lib', version: '1.0.0', declaredLicense: 'MIT' })],
    });
    expect(r.ok).toBe(false);
    const v = r.violations.join('\n');
    expect(v).toMatch(/GPL-3\.0-only/);
    expect(v).toMatch(/matrix/i);
  });
});

describe('notices truthfulness — generated documents never lie', () => {
  it('never claims MIT open source for a commercial self-license, and names the actual license', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'mit-lib', version: '1.0.0', declaredLicense: 'MIT' })],
    });
    expect(r.ok).toBe(true);
    expect(r.artifacts.noticesMd).not.toContain('PrimeBrick is MIT-licensed open source');
    expect(r.artifacts.noticesMd).toContain(COMMERCIAL);
  });
});
