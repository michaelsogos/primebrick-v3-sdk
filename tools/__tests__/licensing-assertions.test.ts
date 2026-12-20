/**
 * developer assertion lane — persistent contract spec (RED-first).
 *
 * End-user contracts encoded (Turn J2b, licensing-compliance-engine plan PART J req 7):
 *  - the brick dev can answer a licensing failure by ASSERTING a license and
 *    providing publishable text material — compliance passes because the
 *    assertion is the dev's own responsibility, and it is VISIBLE as such;
 *  - scope A (user-ratified 2026-12-10): the assertion wins over ANY evidence
 *    — including a declared GPL — because the dev re-concludes the license;
 *    the matrix still evaluates the asserted conclusion (asserting GPL itself
 *    stays forbidden — the dev's power is re-concluding, not disabling logic);
 *  - the PrimeBrick overlay ALWAYS wins over brick assertions — we are the
 *    guarantor of the logic, brick assertions never rewrite our curation;
 *  - LicenseRef-* (SPDX custom-license escape valve) never hits the unknown
 *    fail-closed gate when asserted: the state is dev-asserted-custom, not
 *    unknown; in policy mode the verdict is conditional — the condition IS
 *    the truthfulness of the assertion;
 *  - malformed assertions are construction errors: unknown license ids,
 *    stray whitespace, OR-expressions, empty reasons never propagate;
 *  - notices carry the embedded disclaimer: asserted by the brick developer,
 *    who takes full responsibility — never silently trusted.
 *
 * Engine-level fixtures in-memory; filesystem enforcement in cli-level prova del 9.
 */

import { describe, it, expect } from 'vitest';
import { runEngine, type PackageInput, type AssertionEntry } from '../licensing/engine';
import type { OverlayEntry } from '../licensing/overlay';

function pkg(over: Partial<PackageInput> & { name: string; version: string }): PackageInput {
  return { ...over };
}

function assertion(over: Partial<AssertionEntry> & { match: string }): AssertionEntry {
  return { license: 'MIT', reason: 'probe assertion', ...over };
}

const base = { artifact: 'test-brick', platform: 'any' as const };
const COMMERCIAL = 'LicenseRef-Commercial-Acme-1.0';

describe('assertion lane — resolution semantics (scope A, user-ratified)', () => {
  it('fills a license gap: unresolved package passes with resolution assertion and visible reason', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'no-meta-lib', version: '1.0.0', licenseText: 'some text' })],
      assertions: [assertion({ match: 'no-meta-lib', reason: 'upstream confirmed MIT by email, text attached' })],
    });
    expect(r.ok).toBe(true);
    const p = r.resolved.find((x) => x.name === 'no-meta-lib');
    expect(p?.licenseConcluded).toBe('MIT');
    expect(p?.resolution).toBe('assertion');
    expect(p?.assertionReason).toBe('upstream confirmed MIT by email, text attached');
  });

  it('overrides declared GPL with an asserted MIT — scope A: the dev re-concludes, the violation never fires', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'gpl-lib', version: '1.0.0', declaredLicense: 'GPL-3.0-only' })],
      assertions: [assertion({ match: 'gpl-lib', license: 'MIT', reason: 'commercial dual-license agreement acquired, using permissive terms' })],
    });
    expect(r.ok).toBe(true);
    expect(r.violations.join('\n')).not.toMatch(/forbidden/i);
    expect(r.resolved.find((x) => x.name === 'gpl-lib')?.licenseConcluded).toBe('MIT');
    expect(r.resolved.find((x) => x.name === 'gpl-lib')?.resolution).toBe('assertion');
  });

  it('overrides even accurate evidence — freedom is total, visibility is the counterweight', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'mit-lib', version: '1.0.0', declaredLicense: 'MIT' })],
      assertions: [assertion({ match: 'mit-lib', license: 'Apache-2.0' })],
    });
    expect(r.ok).toBe(true);
    expect(r.resolved.find((x) => x.name === 'mit-lib')?.licenseConcluded).toBe('Apache-2.0');
    expect(r.resolved.find((x) => x.name === 'mit-lib')?.resolution).toBe('assertion');
  });

  it('the PrimeBrick overlay ALWAYS wins over brick assertions — guarantor precedence', async () => {
    const overlay: OverlayEntry[] = [{ match: 'curated-lib', license: 'ISC', reason: 'our curation' }];
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'curated-lib', version: '1.0.0' })],
      overlayExtra: overlay,
      assertions: [assertion({ match: 'curated-lib', license: 'Apache-2.0' })],
    });
    expect(r.ok).toBe(true);
    const p = r.resolved.find((x) => x.name === 'curated-lib');
    expect(p?.licenseConcluded).toBe('ISC');
    expect(p?.resolution).toBe('overlay');
  });

  it('an asserted GPL conclusion is STILL forbidden — assertions re-conclude, they do not disable the gate', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'any-lib', version: '1.0.0', declaredLicense: 'MIT' })],
      assertions: [assertion({ match: 'any-lib', license: 'GPL-3.0-only' })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/forbidden/i);
  });

  it('LicenseRef-* assertion never hits the unknown gate — dev-asserted-custom is not unknown', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'commercial-lib', version: '1.0.0', declaredLicense: 'GPL-3.0-only' })],
      assertions: [assertion({ match: 'commercial-lib', license: 'LicenseRef-Commercial-Vendor-2026', reason: 'commercial agreement executed 2026-01-15' })],
    });
    expect(r.ok).toBe(true);
    expect(r.violations.join('\n')).not.toMatch(/unknown license/i);
    expect(r.resolved.find((x) => x.name === 'commercial-lib')?.licenseConcluded).toBe('LicenseRef-Commercial-Vendor-2026');
  });

  it('LicenseRef assertion gets a conditional verdict in policy mode — the condition is the assertion itself', async () => {
    const r = await runEngine({
      ...base,
      selfLicense: COMMERCIAL,
      packages: [pkg({ name: 'commercial-lib', version: '1.0.0', declaredLicense: 'GPL-3.0-only' })],
      assertions: [assertion({ match: 'commercial-lib', license: 'LicenseRef-Commercial-Vendor-2026' })],
    });
    expect(r.ok).toBe(true);
    const m = JSON.parse(r.artifacts.manifestJson);
    const p = m.packages.find((x: { name: string }) => x.name === 'commercial-lib');
    expect(p?.policyVerdict).toBe('conditional');
  });
});

describe('assertion validation — construction errors, never inference', () => {
  it('REJECTS an unknown license id that is neither governed vocabulary nor LicenseRef', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'some-lib', version: '1.0.0' })],
      assertions: [assertion({ match: 'some-lib', license: 'MITT-2.0' })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/MITT-2\.0/);
  });

  it('REJECTS stray whitespace and OR-expressions in asserted licenses', async () => {
    for (const license of ['MIT ', '(MIT OR Apache-2.0)']) {
      const r = await runEngine({
        ...base,
        packages: [pkg({ name: 'some-lib', version: '1.0.0' })],
        assertions: [assertion({ match: 'some-lib', license })],
      });
      expect(r.ok).toBe(false);
    }
  });

  it('REJECTS an empty reason — the justification IS the responsibility record', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'some-lib', version: '1.0.0' })],
      assertions: [assertion({ match: 'some-lib', reason: '  ' })],
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/reason/i);
  });

  it('warns when an assertion matches no package in the closure', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'real-lib', version: '1.0.0', declaredLicense: 'MIT' })],
      assertions: [assertion({ match: 'ghost-lib' })],
    });
    expect(r.ok).toBe(true);
    expect(r.warnings.join('\n')).toMatch(/ghost-lib/);
  });
});

describe('assertion visibility — notices disclaimer and retrocompat', () => {
  it('renders the developer-assertions section with the embedded responsibility disclaimer', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'no-meta-lib', version: '1.0.0' })],
      assertions: [assertion({ match: 'no-meta-lib', reason: 'vendor email confirmation' })],
    });
    expect(r.ok).toBe(true);
    expect(r.artifacts.noticesMd).toMatch(/developer assertion/i);
    expect(r.artifacts.noticesMd).toMatch(/responsibilit/i);
    expect(r.artifacts.noticesMd).toContain('no-meta-lib@1.0.0');
    expect(r.artifacts.noticesMd).toContain('vendor email confirmation');
  });

  it('RETROCOMPAT: zero assertions means zero assertion surface anywhere', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'mit-lib', version: '1.0.0', declaredLicense: 'MIT' })],
    });
    expect(r.artifacts.noticesMd).not.toMatch(/developer assertion/i);
    expect(JSON.parse(r.artifacts.manifestJson).packages[0]?.assertionReason).toBeUndefined();
  });
});
