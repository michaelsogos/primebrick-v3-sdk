/**
 * brick self-license derivation — persistent contract spec (RED-first, Turn J3).
 *
 * End-user contracts encoded (licensing-compliance-engine plan PART J B1, user-ratified):
 *  - the brick license is anchored on the root LICENSE file (parsed) cross-checked
 *    with the package.json license field — no invented brick manifest, the standard
 *    already exists (REUSE/npm convention);
 *  - missing LICENSE file = UNDECLARED — never a scan blocker (bricks may live
 *    on-premise forever), but the state is VISIBLE in manifest+notices;
 *  - malformed/unparseable = INVALID-DECLARATION with a specific error — treated
 *    as absent but never silent;
 *  - mismatch between package.json declaration and LICENSE file = INVALID;
 *  - LicenseRef-* (SPDX commercial escape valve) needs no template match: the
 *    LICENSE file IS the custom commercial text — existence is the contract;
 *  - a clean derived MIT behaves byte-identically to legacy (no new manifest keys)
 *    — the ratified retrocompat invariant;
 *  - parsing is deterministic template-body matching (copyright holder excluded),
 *    never fuzzy inference.
 *
 * deriveSelfLicense tested against real temp brick roots; engine visibility in-memory.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deriveSelfLicense } from '../licensing/self-license';
import { runEngine } from '../licensing/engine';

const MIT_TEXT = `MIT License

Copyright (c) 2026 Somebody Else

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

const APACHE_BODY_MARKER = 'apache license';
const APACHE_TEXT = `Apache License
Version 2.0, January 2004
http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION
`;

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'selflic-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function brick(opts: { licenseFile?: string; licenseContent?: string; pkgLicense?: string }): void {
  if (opts.licenseFile) fs.writeFileSync(path.join(root, opts.licenseFile), opts.licenseContent ?? '');
  if (opts.pkgLicense !== undefined)
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', license: opts.pkgLicense }));
  else fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x' }));
}

describe('deriveSelfLicense — LICENSE parsing + cross-check (B1 ratified)', () => {
  it('MIT file alone (pkg license absent) derives declared MIT — the common brick case', () => {
    brick({ licenseFile: 'LICENSE', licenseContent: MIT_TEXT });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('declared');
    expect(r.license).toBe('MIT');
  });

  it('matches the lowercase "license" variant — our own repos use it', () => {
    brick({ licenseFile: 'license', licenseContent: MIT_TEXT });
    expect(deriveSelfLicense(root).license).toBe('MIT');
  });

  it('parses Apache-2.0 template bodies deterministically', () => {
    brick({ licenseFile: 'LICENSE.txt', licenseContent: APACHE_TEXT });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('declared');
    expect(r.license).toBe('Apache-2.0');
    expect(APACHE_BODY_MARKER.length).toBeGreaterThan(0);
  });

  it('LicenseRef pkg + non-empty custom text file → declared commercial — no template match needed', () => {
    brick({ licenseFile: 'LICENSE', licenseContent: 'ACME COMMERCIAL LICENSE\nall rights reserved, custom terms', pkgLicense: 'LicenseRef-Commercial-Acme-1.0' });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('declared');
    expect(r.license).toBe('LicenseRef-Commercial-Acme-1.0');
  });

  it('no LICENSE file at all → undeclared — never silent even if package.json hints MIT', () => {
    brick({ pkgLicense: 'MIT' });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('undeclared');
    expect(r.detail).toMatch(/no license file/i);
  });

  it('LicenseRef declared but LICENSE file missing → undeclared — the file IS the declaration', () => {
    brick({ pkgLicense: 'LicenseRef-Commercial-Acme-1.0' });
    expect(deriveSelfLicense(root).state).toBe('undeclared');
  });

  it('unparseable LICENSE text without LicenseRef → invalid-declaration with specific error', () => {
    brick({ licenseFile: 'LICENSE', licenseContent: 'this is not any known license text at all' });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('invalid-declaration');
    expect(r.detail).toMatch(/unparseable|malformed|not recognized/i);
  });

  it('empty LICENSE file → invalid-declaration malformed', () => {
    brick({ licenseFile: 'LICENSE', licenseContent: '   \n  ' });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('invalid-declaration');
    expect(r.detail).toMatch(/empty|malformed/i);
  });

  it('mismatch pkg Apache-2.0 vs file MIT → invalid-declaration naming both sides', () => {
    brick({ licenseFile: 'LICENSE', licenseContent: MIT_TEXT, pkgLicense: 'Apache-2.0' });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('invalid-declaration');
    expect(r.detail).toMatch(/mismatch/i);
    expect(r.detail).toContain('Apache-2.0');
    expect(r.detail).toContain('MIT');
  });

  it('agreement pkg MIT + file MIT → declared', () => {
    brick({ licenseFile: 'LICENSE', licenseContent: MIT_TEXT, pkgLicense: 'MIT' });
    expect(deriveSelfLicense(root).state).toBe('declared');
  });

  it('invalid SPDX in package.json → invalid-declaration even with a perfect MIT file', () => {
    brick({ licenseFile: 'LICENSE', licenseContent: MIT_TEXT, pkgLicense: 'MIT or apache lol' });
    const r = deriveSelfLicense(root);
    expect(r.state).toBe('invalid-declaration');
    expect(r.detail).toMatch(/package\.json/i);
  });
});

describe('engine visibility — undeclared/invalid states surface to the operator', () => {
  const base = { artifact: 'test-brick', platform: 'any' as const, packages: [{ name: 'a', version: '1.0.0', declaredLicense: 'MIT' }] };

  it("undeclared state lands in the manifest top-level and never blocks the scan", async () => {
    const r = await runEngine({ ...base, selfLicenseState: 'undeclared', selfLicenseDetail: 'no license file in brick root' });
    const manifest = JSON.parse(r.artifacts.manifestJson);
    expect(r.ok).toBe(true);
    expect(manifest.selfLicenseState).toBe('undeclared');
    expect(manifest.selfLicenseDetail).toMatch(/no license file/i);
  });

  it('invalid-declaration is visible with its specific detail, scan still runs MIT-baseline', async () => {
    const r = await runEngine({ ...base, selfLicenseState: 'invalid-declaration', selfLicenseDetail: 'mismatch: package.json Apache-2.0 vs LICENSE file MIT' });
    const manifest = JSON.parse(r.artifacts.manifestJson);
    expect(r.ok).toBe(true);
    expect(manifest.selfLicenseState).toBe('invalid-declaration');
    expect(manifest.packages.length).toBeGreaterThan(0);
  });

  it('notices carry the self-license declaration section when state is non-legacy', async () => {
    const r = await runEngine({ ...base, selfLicenseState: 'undeclared', selfLicenseDetail: 'no license file in brick root' });
    const notices = r.artifacts.noticesMd;
    expect(notices).toMatch(/self-license|self-declared|undeclared/i);
  });

  it('absent state (legacy path) emits no self-license keys — byte-identity invariant', async () => {
    const r = await runEngine({ ...base });
    const manifest = JSON.parse(r.artifacts.manifestJson);
    expect("selfLicenseState" in manifest).toBe(false);
    expect("selfLicenseDetail" in manifest).toBe(false);
  });
});
