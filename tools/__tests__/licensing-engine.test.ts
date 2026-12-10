/**
 * licensing-engine — persistent contract spec (RED-first, fixture-driven).
 *
 * Encodes the END-USER results of the licensing engine core:
 *  - dual-license elections are recorded and concluded permissively
 *  - sharp/libvips nested LGPL binary surface is fully expanded
 *  - buffers is concluded MIT with provisional flag + remediation reference
 *  - the policy gate FAILS on unknown licenses and strong copyleft
 *  - notices carry the legally required sections deterministically
 *  - SPDX output carries declared-vs-concluded distinction
 *
 * Fixtures are in-memory package closures — no filesystem, no network.
 */

import { describe, it, expect } from 'vitest';
import { runEngine, type PackageInput } from '../licensing/engine';

function pkg(over: Partial<PackageInput> & { name: string; version: string }): PackageInput {
  return { declaredLicense: 'MIT', ...over };
}

const CLEAN = [
  pkg({ name: 'fastify', version: '5.0.0', copyright: 'Fastify Team', upstreamUrl: 'https://github.com/fastify/fastify' }),
  pkg({ name: 'zod', version: '4.0.0' }),
];

describe('licensing engine — classification & overlay', () => {
  it('concludes permissive packages cleanly with no violations', async () => {
    const r = await runEngine({ artifact: 'test-be', platform: 'linux-x64', packages: CLEAN });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
    expect(r.resolved).toHaveLength(2);
    const fastify = r.resolved.find((p) => p.packageKey === 'fastify@5.0.0')!;
    expect(fastify.licenseConcluded).toBe('MIT');
    expect(fastify.family).toBe('permissive');
    expect(fastify.obligations).toContain('license-text');
  });

  it('records the jszip dual-license election as concluded MIT — never the GPL branch', async () => {
    const r = await runEngine({
      artifact: 'test-be',
      platform: 'linux-x64',
      packages: [pkg({ name: 'jszip', version: '3.10.1', declaredLicense: '(MIT OR GPL-3.0-or-later)' })],
    });
    expect(r.ok).toBe(true);
    const j = r.resolved[0];
    expect(j.licenseConcluded).toBe('MIT');
    expect(j.election).toBeDefined();
    expect(j.election!.from).toContain('GPL-3.0-or-later');
    expect(j.election!.chosen).toBe('MIT');
    expect(JSON.stringify(r.artifacts.manifestJson)).not.toContain('"licenseConcluded": "GPL');
  });

  it('a dual-license WITHOUT an overlay election is a violation — elections are governance, never silent', async () => {
    const r = await runEngine({
      artifact: 'test-be',
      platform: 'linux-x64',
      packages: [pkg({ name: 'some-lib', version: '1.0.0', declaredLicense: '(MIT OR GPL-3.0-or-later)' })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/some-lib@1\.0\.0/);
    expect(r.violations.join('\n')).toMatch(/election/i);
  });

  it('sharp binary packages expand the nested LGPL/MPL library surface', async () => {
    const r = await runEngine({
      artifact: 'test-ai',
      platform: 'linux-x64',
      packages: [
        pkg({ name: '@img/sharp-libvips-linux-x64', version: '1.3.4', declaredLicense: 'LGPL-3.0-or-later', licenseText: undefined }),
      ],
    });
    expect(r.ok).toBe(true);
    const sharp = r.resolved[0];
    expect(sharp.family).toBe('lgpl');
    expect(sharp.nested).toBeDefined();
    const names = sharp.nested!.map((n) => n.name);
    expect(names).toContain('libvips');
    expect(names).toContain('glib');
    expect(names).toContain('cairo');
    const libvips = sharp.nested!.find((n) => n.name === 'libvips')!;
    expect(libvips.license).toBe('LGPLv3');
    const cairo = sharp.nested!.find((n) => n.name === 'cairo')!;
    expect(cairo.license).toMatch(/MPL-1\.1/);
    expect(sharp.obligations).toContain('source-direction');
    expect(sharp.obligations).toContain('relinking-notice');
    expect(sharp.sourceDirections?.join(' ')).toContain('github.com/lovell/sharp-libvips');
  });

  it('buffers is concluded MIT but flagged provisional with remediation reference', async () => {
    const r = await runEngine({
      artifact: 'test-be',
      platform: 'linux-x64',
      packages: [pkg({ name: 'buffers', version: '0.1.1', declaredLicense: undefined })],
    });
    expect(r.ok).toBe(true);
    const b = r.resolved[0];
    expect(b.licenseConcluded).toBe('MIT');
    expect(b.provisional).toBe(true);
    expect(b.notes?.join(' ')).toContain('licensing-buffers-evidence-remediation');
  });
});

describe('licensing engine — policy gate', () => {
  it('FAILS on an unknown license with no overlay coverage', async () => {
    const r = await runEngine({
      artifact: 'test-be',
      platform: 'linux-x64',
      packages: [pkg({ name: 'mystery', version: '9.9.9', declaredLicense: undefined })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/mystery@9\.9\.9/);
    expect(r.violations.join('\n')).toMatch(/unknown/i);
  });

  it('FAILS on strong copyleft (GPL/AGPL/SSPL) anywhere in the closure — future-drift guard', async () => {
    for (const lic of ['GPL-3.0-only', 'AGPL-3.0-or-later', 'SSPL-1.0']) {
      const r = await runEngine({
        artifact: 'test-be',
        platform: 'linux-x64',
        packages: [pkg({ name: 'bad', version: '1.0.0', declaredLicense: lic })],
      });
      expect(r.ok).toBe(false);
      expect(r.violations.join('\n')).toMatch(/copyleft/i);
    }
  });

  it('warns when an overlay entry references a package absent from the closure', async () => {
    const r = await runEngine({
      artifact: 'test-be',
      platform: 'linux-x64',
      packages: CLEAN,
      overlayExtra: [{ match: 'absent-lib', license: 'MIT', reason: 'test' }],
    });
    expect(r.ok).toBe(true);
    expect(r.warnings.join('\n')).toMatch(/absent-lib/);
  });
});

describe('licensing engine — rendered artifacts', () => {
  const FULL = [
    pkg({ name: '@img/sharp-libvips-linux-x64', version: '1.3.4', declaredLicense: 'LGPL-3.0-or-later' }),
    pkg({ name: 'jszip', version: '3.10.1', declaredLicense: '(MIT OR GPL-3.0-or-later)' }),
    pkg({ name: 'elkjs', version: '0.9.3', declaredLicense: 'EPL-2.0' }),
    pkg({ name: '@fontsource-variable/inter', version: '5.3.0', declaredLicense: 'OFL-1.1' }),
    pkg({ name: 'fastify', version: '5.0.0' }),
  ];

  it('passes the gate on the realistic mixed closure', async () => {
    const r = await runEngine({ artifact: 'test-ai', platform: 'linux-x64', packages: FULL });
    expect(r.ok).toBe(true);
  });

  it('notices carry the legally required sections', async () => {
    const r = await runEngine({ artifact: 'test-ai', platform: 'linux-x64', packages: FULL });
    const md = r.artifacts.noticesMd;
    expect(md).toMatch(/THIRD-PARTY NOTICES/);
    // LGPL section: nested libs + relinking + source directions
    expect(md).toContain('LGPL');
    expect(md).toContain('libvips');
    expect(md).toMatch(/relink|replace/i);
    expect(md).toContain('github.com/lovell/sharp-libvips');
    // election note for jszip
    expect(md).toMatch(/jszip/);
    expect(md).toMatch(/MIT.*chosen|chosen.*MIT|elected/i);
    // OFL font entry with copyright
    expect(md).toMatch(/OFL/);
    expect(md).toMatch(/Inter/);
    // EPL entry
    expect(md).toMatch(/EPL/);
    // license texts appendix present for copyleft families
    expect(md).toMatch(/GNU LESSER GENERAL PUBLIC LICENSE|LGPL-3\.0 license text/);
  });

  it('output is deterministic — two runs are byte-identical', async () => {
    const a = await runEngine({ artifact: 'test-ai', platform: 'linux-x64', packages: FULL });
    const b = await runEngine({ artifact: 'test-ai', platform: 'linux-x64', packages: [...FULL].reverse() });
    expect(a.artifacts.noticesMd).toBe(b.artifacts.noticesMd);
    expect(a.artifacts.manifestJson).toBe(b.artifacts.manifestJson);
    expect(a.artifacts.spdxJson).toBe(b.artifacts.spdxJson);
  });

  it('SPDX document carries declared-vs-concluded distinction', async () => {
    const r = await runEngine({ artifact: 'test-ai', platform: 'linux-x64', packages: FULL });
    const spdx = JSON.parse(r.artifacts.spdxJson);
    expect(spdx.spdxVersion).toBe('SPDX-2.3');
    expect(spdx.dataLicense).toBe('CC0-1.0');
    const jszip = spdx.packages.find((p: { name: string }) => p.name === 'jszip');
    expect(jszip.licenseConcluded).toBe('MIT');
    expect(jszip.licenseDeclared).toBe('(MIT OR GPL-3.0-or-later)');
    const fastify = spdx.packages.find((p: { name: string }) => p.name === 'fastify');
    expect(fastify.licenseConcluded).toBe('MIT');
  });

  it('manifest is machine-readable with provenance for overlay resolutions', async () => {
    const r = await runEngine({ artifact: 'test-ai', platform: 'linux-x64', packages: FULL });
    const m = JSON.parse(r.artifacts.manifestJson);
    expect(m.artifact).toBe('test-ai');
    expect(m.platform).toBe('linux-x64');
    const sharp = m.packages.find((p: { packageKey: string }) => p.packageKey.startsWith('@img/sharp-libvips'));
    expect(sharp.overlay).toBe(true);
    expect(m.counts.total).toBe(5);
  });
});
