/**
 * licensing validation + registry cache — persistent contract spec (RED-first).
 *
 * End-user contracts encoded (Turn A, licensing-compliance-engine plan):
 *  - governance is precise and deterministic: malformed overlay entries FAIL
 *    generation with clear violations — typos in license ids and incoherent
 *    dual-license elections never propagate silently into notices/manifests;
 *  - registry fallback is deterministic inference: a package with no local
 *    license metadata resolves via exact-version registry lookup, with the
 *    resolution source VISIBLE in the result (reviewer sees provenance);
 *  - overlay (human curation) ALWAYS wins over inference — registry is never
 *    consulted for overlay-covered packages;
 *  - network failure is fail-closed with an evidence-shaped violation that
 *    carries everything needed for the user's curation decision.
 *
 * Fixtures in-memory; registryFetcher is a fake port — live probe in prova del 9.
 */

import { describe, it, expect, vi } from 'vitest';
import { runEngine, type PackageInput } from '../licensing/engine';
import type { OverlayEntry } from '../licensing/overlay';

function pkg(over: Partial<PackageInput> & { name: string; version: string }): PackageInput {
  return { ...over };
}

const base = { artifact: 'test-npm', platform: 'any' as const };

describe('overlay schema validation — fail-closed governance', () => {
  it('REJECTS a license id with stray whitespace / typo casing', async () => {
    const bad: OverlayEntry[] = [{ match: 'some-lib', license: 'MIT ', reason: 'typo probe' }];
    const r = await runEngine({ ...base, packages: [pkg({ name: 'some-lib', version: '1.0.0' })], overlayExtra: bad });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/some-lib/);
    expect(r.violations.join('\n')).toMatch(/license/i);
  });

  it('REJECTS an unknown license id not in the governed vocabulary', async () => {
    const bad: OverlayEntry[] = [{ match: 'some-lib', license: 'MITT-2.0', reason: 'typo probe' }];
    const r = await runEngine({ ...base, packages: [pkg({ name: 'some-lib', version: '1.0.0' })], overlayExtra: bad });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/MITT-2\.0/);
  });

  it('REJECTS an election that is not a branch of the declared dual license', async () => {
    const bad: OverlayEntry[] = [{ match: 'dual-lib', license: 'Apache-2.0', reason: 'incoherent election probe' }];
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'dual-lib', version: '1.0.0', declaredLicense: '(MIT OR GPL-3.0-or-later)' })],
      overlayExtra: bad,
    });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/dual-lib/);
    expect(r.violations.join('\n')).toMatch(/branch|election/i);
  });

  it('ACCEPTS the standing builtin overlay — the governed census is valid by construction', async () => {
    const r = await runEngine({ ...base, packages: [pkg({ name: 'clean-lib', version: '1.0.0', declaredLicense: 'MIT' })] });
    expect(r.ok).toBe(true);
  });
});

describe('registry cache — deterministic inference tier', () => {
  it('resolves a metadata-less package via exact-version registry lookup with visible resolution', async () => {
    const fetcher = vi.fn(async () => ({ license: 'MIT' }));
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'no-meta-lib', version: '1.11.3' })],
      registryFetcher: fetcher,
    });
    expect(fetcher).toHaveBeenCalledWith('no-meta-lib', '1.11.3');
    expect(r.ok).toBe(true);
    const p = r.resolved.find((x) => x.name === 'no-meta-lib');
    expect(p?.licenseConcluded).toBe('MIT');
    expect(p?.resolution).toBe('registry');
  });

  it('marks declared-license resolution provenance explicitly', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'fastify', version: '5.0.0', declaredLicense: 'MIT' })],
      registryFetcher: async () => null,
    });
    const p = r.resolved.find((x) => x.name === 'fastify');
    expect(p?.resolution).toBe('declared');
  });

  it('NEVER consults the registry for overlay-covered packages — curation wins over inference', async () => {
    const fetcher = vi.fn(async () => ({ license: 'MIT' }));
    const overlay: OverlayEntry[] = [{ match: 'curated-lib', license: 'MIT', reason: 'human curation wins' }];
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'curated-lib', version: '1.0.0' })],
      overlayExtra: overlay,
      registryFetcher: fetcher,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(r.ok).toBe(true);
    const p = r.resolved.find((x) => x.name === 'curated-lib');
    expect(p?.resolution).toBe('overlay');
  });

  it('fails CLOSED with an evidence-shaped violation when registry has no answer', async () => {
    const r = await runEngine({
      ...base,
      packages: [pkg({ name: 'mystery-lib', version: '9.9.9', upstreamUrl: 'https://example.com/mystery' })],
      registryFetcher: async () => null,
    });
    expect(r.ok).toBe(false);
    const msg = r.violations.join('\n');
    expect(msg).toMatch(/mystery-lib@9\.9\.9/);
    expect(msg).toMatch(/overlay/i);
  });

  it('fails CLOSED when no fetcher is wired and local resolution misses', async () => {
    const r = await runEngine({ ...base, packages: [pkg({ name: 'mystery-lib', version: '9.9.9' })] });
    expect(r.ok).toBe(false);
    expect(r.violations.join('\n')).toMatch(/mystery-lib@9\.9\.9/);
  });
});
