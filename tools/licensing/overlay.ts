/**
 * licensing overlay — the curated governance layer.
 *
 * This is NOT metadata cleanup: it is the reviewed record of PrimeBrick's
 * licensing decisions — dual-license elections, nested-binary license tables
 * that npm metadata cannot express, normalizations of nonstandard licenses,
 * and provisional entries tracked to their remediation plans.
 *
 * Matching: exact `name@version` first, then exact `name`, then prefix
 * entries whose `match` ends with `*` (e.g. `@img/sharp-libvips-*`).
 */

export interface NestedComponent {
  name: string;
  license: string;
}

export interface OverlayEntry {
  match: string;
  license?: string;
  provisional?: boolean;
  notes?: string[];
  nested?: NestedComponent[];
  sourceDirections?: string[];
  reason: string;
}

/** Verbatim from `@img/sharp-win32-x64/README.md` (licensing table) — the
 *  prebuilt sharp binaries bundle these libraries; LGPLv3 rows are the ones
 *  carrying copyleft obligations, cairo adds MPL-1.1. */
const SHARP_NESTED: NestedComponent[] = [
  { name: 'aom', license: 'BSD-2-Clause + AOM Patent License 1.0' },
  { name: 'cairo', license: 'MPL-1.1' },
  { name: 'cgif', license: 'MIT' },
  { name: 'expat', license: 'MIT' },
  { name: 'fontconfig', license: 'fontconfig License (BSD-like)' },
  { name: 'freetype', license: 'freetype License (BSD-like)' },
  { name: 'fribidi', license: 'LGPLv3' },
  { name: 'glib', license: 'LGPLv3' },
  { name: 'harfbuzz', license: 'MIT' },
  { name: 'highway', license: 'BSD-3-Clause' },
  { name: 'lcms', license: 'MIT' },
  { name: 'libarchive', license: 'BSD-2-Clause' },
  { name: 'libexif', license: 'LGPLv3' },
  { name: 'libffi', license: 'MIT' },
  { name: 'libheif', license: 'LGPLv3' },
  { name: 'libimagequant', license: 'BSD-2-Clause' },
  { name: 'libnsgif', license: 'MIT' },
  { name: 'libpng', license: 'libpng License' },
  { name: 'librsvg', license: 'LGPLv3' },
  { name: 'libtiff', license: 'libtiff License (BSD-like)' },
  { name: 'libultrahdr', license: 'MIT' },
  { name: 'libvips', license: 'LGPLv3' },
  { name: 'libwebp', license: 'BSD-3-Clause (New BSD)' },
  { name: 'libxml2', license: 'MIT' },
  { name: 'mozjpeg', license: 'zlib / IJG / BSD-3-Clause' },
  { name: 'pango', license: 'LGPLv3' },
  { name: 'pixman', license: 'MIT' },
  { name: 'proxy-libintl', license: 'LGPLv3' },
  { name: 'zlib-ng', license: 'zlib License' },
];

const SHARP_SOURCE_DIRECTIONS = [
  'https://github.com/lovell/sharp-libvips (build scripts producing the prebuilt binaries)',
  'https://github.com/libvips/libvips (upstream libvips source)',
  'Corresponding source for the exact binary versions is available from the sharp-libvips release artifacts per GPLv3 §6d network-distribution directions.',
];

export const LICENSING_OVERLAY: OverlayEntry[] = [
  // ── dual-license elections (governance decisions, never silent) ──
  {
    match: 'jszip',
    license: 'MIT',
    reason: 'dual (MIT OR GPL-3.0-or-later) — MIT branch elected as the distribution license',
  },
  {
    match: 'dompurify',
    license: 'Apache-2.0',
    reason: 'dual (MPL-2.0 OR Apache-2.0) — Apache-2.0 branch elected (notice-only, no weak-copyleft duties)',
  },
  {
    match: 'json-schema',
    license: 'BSD-3-Clause',
    reason: 'dual (AFL-2.1 OR BSD-3-Clause) — BSD-3-Clause branch elected',
  },
  {
    match: 'type-fest',
    license: 'MIT',
    reason: 'dual (MIT OR CC0-1.0) — MIT branch elected as the distribution license',
  },
  {
    match: '@emnapi/runtime',
    license: 'MIT',
    reason: 'registry-declared MIT at exact version (npm view @emnapi/runtime@1.11.3 license = MIT) — package ships no local license metadata',
  },

  {
    match: 'lightningcss-*',
    license: 'MPL-2.0',
    sourceDirections: ['https://github.com/parcel-bundler/lightningcss'],
    reason: 'platform-native binaries share the main package MPL-2.0 license — metadata absent in foreign-platform packages',
  },
  {
    match: 'lightningcss',
    license: 'MPL-2.0',
    sourceDirections: ['https://github.com/parcel-bundler/lightningcss'],
    reason: 'MPL-2.0 weak copyleft — build-time transformer, source directions satisfy notice duties',
  },

  // ── sharp / libvips nested binary surface ──
  {
    match: '@img/sharp-libvips-*',
    license: 'LGPL-3.0-or-later',
    nested: SHARP_NESTED,
    sourceDirections: SHARP_SOURCE_DIRECTIONS,
    reason: 'prebuilt binary bundling 28 third-party libraries — npm metadata carries only the top-level LGPL expression',
  },
  {
    match: '@img/sharp-*',
    license: 'Apache-2.0 AND LGPL-3.0-or-later',
    nested: SHARP_NESTED,
    sourceDirections: SHARP_SOURCE_DIRECTIONS,
    reason: 'sharp binding (Apache-2.0) dynamically linked against LGPL libvips binaries — unmodified, replaceable shared libraries',
  },

  // ── nonstandard licenses normalized ──
  {
    match: 'rgbcolor',
    license: 'MIT',
    reason: '`MIT OR SEE LICENSE IN FEEL-FREE.md` — MIT branch elected; both texts archived',
  },
  {
    match: 'slick',
    license: 'MIT',
    reason: '`MIT (http://mootools.net/license.txt)` — nonstandard label, substantively MIT',
  },
  {
    match: 'parse-cache-control',
    license: 'BSD-3-Clause',
    reason: 'declared generic `BSD`; LICENSE file content is substantively BSD-3-Clause',
  },

  // ── provisional entries tracked to remediation plans ──
  {
    match: 'buffers',
    license: 'MIT',
    provisional: true,
    notes: [
      'PROVISIONAL: license evidence does not exist upstream (repo 404, no license in tarball/registry).',
      'User decision 2026-12-09: treated as virtually-fixed MIT-compatible for distribution classification.',
      'Tracked by licensing-buffers-evidence-remediation.md — must be resolved or eliminated.',
    ],
    reason: 'provisional virtual-fix pending licensing-buffers-evidence-remediation.md',
  },
];

/**
 * node-native packages that physically cannot ship inside a browser artifact
 * (native .node binaries, platform-specific optional deps). Browser closures
 * exclude these roots — their transitive platform binaries become unreachable
 * by construction. Over-inclusion would be compliance-safe but FALSE: the
 * notices document must describe what the artifact actually contains.
 * Pattern semantics: trailing `*` = prefix match, otherwise exact name.
 */
export const NODE_NATIVE_BROWSER_EXCLUDED: string[] = [
  'sharp',
  '@img/*',
  'onnxruntime-node',
  '@tensorflow/tfjs-node',
  'bcrypt',
  'better-sqlite3',
  'lightningcss',
  'lightningcss-*',
];

export function matchesNodeNative(name: string, patterns: string[] = NODE_NATIVE_BROWSER_EXCLUDED): boolean {
  return patterns.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));
}
