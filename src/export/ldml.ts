/**
 * ldml — the dev pattern-override engine for export formatting (Fase 3a,
 * ratified F6/F7 2026-12-18, workspace plan feature-export-formatting-engine).
 *
 * The dev declares per-column patterns (`formats.fields.<col>.pattern`) and
 * the pattern is the dev's voice — transversal across csv/xlsx/html, driven
 * by the column's meta-derived type:
 *
 *   - datetime columns: full token set, instant semantics. Zone conversion
 *     happens ONLY where declared (F6 — "nessuna scelta arbitraria e giusta
 *     tranne il default UTC"):
 *       `dd/MM/yyyy HH:mm`              → UTC components, always
 *       `dd/MM/yyyy HH:mm:{Europe/Rome}` → declared IANA conversion
 *       `dd/MM/yyyy HH:mm:{+02:00}`      → declared fixed-offset conversion
 *       `dd/MM/yyyy HH:mm:{iana}`        → per-row conversion from the
 *                                          meta-derived timezoneField sibling
 *   - dateonly columns: civil calendar dates — year/month/day tokens on the
 *     face value; time tokens are a construction error (a civil date has no
 *     hours — never a fake midnight); a zone suffix is meaningless and
 *     rejected the same way.
 *
 * Token subset (closed — anything else is a loud construction error):
 *   yyyy yy · MMMM MMM MM · dd · HH mm ss · literals (punctuation verbatim,
 *   LDML '...' quoting, stray letters rejected as typo-guard)
 *
 * Byte parity with the python port (primebrick_sdk/export_helpers.py) is the
 * conformance contract: this module is the reference implementation.
 */

import { applyTimezone } from './helpers.js';

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

export type LdmlZoneSpec =
  | { kind: 'utc' }
  | { kind: 'iana'; name: string }
  | { kind: 'offset'; minutes: number }
  | { kind: 'record-iana' };

export type LdmlTokenKind =
  | 'year4' | 'year2'
  | 'month2' | 'month-short' | 'month-long'
  | 'day2' | 'hour2' | 'minute2' | 'second2'
  | 'literal';

export interface LdmlToken {
  kind: LdmlTokenKind;
  /** literal text for kind literal */
  text?: string;
}

export interface ParsedLdmlPattern {
  tokens: LdmlToken[];
  zone: LdmlZoneSpec;
  /** the pattern with the zone suffix stripped — the pure LDML part */
  body: string;
}

const TOKEN_TABLE: [string, LdmlTokenKind][] = [
  // longest-first ordering makes the scan greedy-unambiguous
  ['yyyy', 'year4'],
  ['yy', 'year2'],
  ['MMMM', 'month-long'],
  ['MMM', 'month-short'],
  ['MM', 'month2'],
  ['dd', 'day2'],
  ['HH', 'hour2'],
  ['mm', 'minute2'],
  ['ss', 'second2'],
];

const TIME_KINDS = new Set<LdmlTokenKind>(['hour2', 'minute2', 'second2']);

/** Validate an IANA zone name through the same Intl machinery that will
 *  perform the conversion — invalid names fail at construction, never
 *  mid-stream. */
function assertValidIana(name: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
  } catch {
    throw new Error(`invalid IANA timezone "${name}" in export pattern zone suffix`);
  }
}

/** Split the trailing `:{...}` zone suffix off the raw pattern, honoring LDML
 *  quoting — a brace inside '...' literals is content, never syntax. */
function splitZoneSuffix(pattern: string): { body: string; suffix: string | null } {
  let inQuote = false;
  let suffixStart = -1;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "'") {
      // LDML escape: '' is a literal quote — skip both
      if (pattern[i + 1] === "'") { i++; continue; }
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && ch === '{' && pattern[i - 1] === ':' && suffixStart === -1) {
      // candidate only if it closes at the very end
      if (pattern.endsWith('}')) suffixStart = i - 1;
    }
  }
  if (suffixStart === -1) return { body: pattern, suffix: null };
  const inner = pattern.slice(suffixStart + 2, -1);
  return { body: pattern.slice(0, suffixStart), suffix: inner };
}

function parseZoneSpec(suffix: string | null): LdmlZoneSpec {
  if (suffix === null) return { kind: 'utc' };
  if (suffix === 'iana') return { kind: 'record-iana' };
  const offset = /^([+-])(\d{2}):(\d{2})$/.exec(suffix);
  if (offset) {
    const sign = offset[1] === '-' ? -1 : 1;
    const minutes = sign * (parseInt(offset[2], 10) * 60 + parseInt(offset[3], 10));
    return { kind: 'offset', minutes };
  }
  assertValidIana(suffix);
  return { kind: 'iana', name: suffix };
}

/** Parse + validate the dev pattern. Every malformation is a loud
 *  construction error naming the column — never a silent degradation. */
export function parseLdmlPattern(pattern: string, columnKey: string): ParsedLdmlPattern {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error(`export pattern for column "${columnKey}" must be a non-empty string`);
  }
  const { body, suffix } = splitZoneSuffix(pattern);
  const zone = parseZoneSpec(suffix);

  const tokens: LdmlToken[] = [];
  let i = 0;
  let literal = '';
  const flushLiteral = (): void => {
    if (literal.length > 0) {
      tokens.push({ kind: 'literal', text: literal });
      literal = '';
    }
  };
  while (i < body.length) {
    const ch = body[i];
    if (ch === "'") {
      if (body[i + 1] === "'") {
        literal += "'";
        i += 2;
        continue;
      }
      // ICU quoting semantics: inside a quoted section a doubled '' is a
      // literal apostrophe, NOT the close — the quote closes only at a
      // single undoubled '. A naive indexOf-close would eat the escape and
      // lose the apostrophe (measured divergence, fixed in both languages).
      let j = i + 1;
      let segmentClosed = false;
      while (j < body.length) {
        if (body[j] === "'") {
          if (body[j + 1] === "'") {
            literal += "'";
            j += 2;
            continue;
          }
          segmentClosed = true;
          break;
        }
        literal += body[j];
        j++;
      }
      if (!segmentClosed) {
        throw new Error(`export pattern for column "${columnKey}": unterminated quoted literal in "${pattern}"`);
      }
      i = j + 1;
      continue;
    }
    const hit = TOKEN_TABLE.find(([tok]) => body.startsWith(tok, i));
    if (hit) {
      flushLiteral();
      tokens.push({ kind: hit[1] });
      i += hit[0].length;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      throw new Error(
        `export pattern for column "${columnKey}": unknown token letter "${ch}" in "${pattern}" — ` +
        'the supported subset is yyyy yy MMMM MMM MM dd HH mm ss (letters never pass silently: typo-guard)',
      );
    }
    literal += ch;
    i++;
  }
  flushLiteral();
  if (tokens.every((t) => t.kind === 'literal')) {
    throw new Error(`export pattern for column "${columnKey}" carries no date tokens at all — "${pattern}"`);
  }
  return { tokens, zone, body };
}

/** Memoized parse — patterns are immutable strings validated once upfront at
 *  export construction; the consumption layers hit this cache per cell and
 *  never re-tokenize. Keyed by pattern body + zone — collision-free by
 *  construction. */
const parseCache = new Map<string, ParsedLdmlPattern>();
export function cachedParseLdml(pattern: string, columnKey: string): ParsedLdmlPattern {
  let hit = parseCache.get(pattern);
  if (!hit) {
    hit = parseLdmlPattern(pattern, columnKey);
    parseCache.set(pattern, hit);
  }
  return hit;
}

/** Validate the parsed pattern against the column's meta-derived export type.
 *  Returns nothing — throws the construction error. Ratified semantics:
 *  datetime-family only in Fase 3a; time tokens on dateonly are a loud error;
 *  zone suffix on dateonly is meaningless and rejected; `{iana}` requires the
 *  meta-derived timezoneField. */
export function validateLdmlForColumn(
  parsed: ParsedLdmlPattern,
  exportType: string,
  timezoneField: string | undefined,
  columnKey: string,
): void {
  if (exportType !== 'datetime' && exportType !== 'date' && exportType !== 'dateonly') {
    throw new Error(
      `export pattern for column "${columnKey}": datetime-family pattern on type "${exportType}" — ` +
      'the pattern family must match the column type family (datetime patterns apply to datetime/date/dateonly)',
    );
  }
  if (exportType === 'dateonly') {
    const timeToken = parsed.tokens.find((t) => TIME_KINDS.has(t.kind));
    if (timeToken) {
      throw new Error(
        `export pattern for column "${columnKey}": time tokens on a dateonly civil-date column are a construction error — ` +
        'a calendar date has no hours and is never a fake midnight',
      );
    }
    if (parsed.zone.kind !== 'utc') {
      throw new Error(
        `export pattern for column "${columnKey}": a zone suffix on a dateonly civil-date column is meaningless — ` +
        'a calendar date belongs to no timezone',
      );
    }
  }
  if (parsed.zone.kind === 'record-iana' && !timezoneField) {
    throw new Error(
      `export pattern for column "${columnKey}": {iana} requires the meta-derived timezoneField — ` +
      'the column carries no datetime_iana_toggle sibling, so per-row conversion has no source (never silent)',
    );
  }
}

// ---------------------------------------------------------------------------
// culture tables — Intl-derived at runtime, cached per locale (the reference
// implementation source of truth; python mirrors with probe-derived statics)
// ---------------------------------------------------------------------------

interface CultureNames { long: string[]; short: string[] }
const monthNameCache = new Map<string, CultureNames>();

export function monthNames(locale: string): CultureNames {
  const hit = monthNameCache.get(locale);
  if (hit) return hit;
  const longFmt = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' });
  const shortFmt = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
  const long: string[] = [];
  const short: string[] = [];
  for (let m = 0; m < 12; m++) {
    const probe = new Date(Date.UTC(2026, m, 15));
    long.push(longFmt.format(probe));
    short.push(shortFmt.format(probe));
  }
  const names = { long, short };
  monthNameCache.set(locale, names);
  return names;
}

// ---------------------------------------------------------------------------
// zone resolution + component extraction
// ---------------------------------------------------------------------------

/** Parse a temporal input to its instant — naive forms read as UTC, exactly
 *  the canonical-serializer doctrine (never process-local). */
function parseInstant(value: Date | string): Date {
  if (value instanceof Date) return value;
  const trimmed = value.trim();
  const hasOffset = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  const hasTime = /[T ]\d{2}/.test(trimmed);
  return new Date(hasTime && !hasOffset ? `${trimmed}Z` : trimmed);
}

export interface WallComponents {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function componentsOf(date: Date): WallComponents {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

/** Resolve the wall-clock components the pattern renders. Zone resolution is
 *  ENTIRELY dev-declared (F6): naked pattern = UTC; declared suffixes convert;
 *  record-iana reads the row's own sibling (missing sibling value falls back
 *  to the request default zone — the same honest fallback the meta-derived
 *  toggle uses, culture-input never ambient guessing). */
export function resolveWallComponents(
  value: Date | string,
  parsed: ParsedLdmlPattern,
  record: Record<string, unknown>,
  timezoneField: string | undefined,
  defaultTimezone: string,
): WallComponents | null {
  const instant = parseInstant(value);
  if (Number.isNaN(instant.getTime())) return null;
  const zone = parsed.zone;
  if (zone.kind === 'utc') {
    return componentsOf(instant);
  }
  if (zone.kind === 'offset') {
    return componentsOf(new Date(instant.getTime() + zone.minutes * 60000));
  }
  if (zone.kind === 'iana') {
    return componentsOf(applyTimezone(instant, zone.name, defaultTimezone));
  }
  // record-iana — validated upfront that timezoneField exists
  const rowTz = timezoneField ? (record[timezoneField] as string | undefined) : undefined;
  return componentsOf(applyTimezone(instant, rowTz ?? undefined, defaultTimezone));
}

/** Civil-date components — face value, zone-free by construction. */
export function civilComponents(value: Date | string): WallComponents | null {
  const text = value instanceof Date ? value.toISOString() : value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return null;
  return {
    year: parseInt(match[1], 10),
    month: parseInt(match[2], 10),
    day: parseInt(match[3], 10),
    hour: 0, minute: 0, second: 0,
  };
}

// ---------------------------------------------------------------------------
// rendering — csv/html byte-exact in the request culture
// ---------------------------------------------------------------------------

const pad2 = (n: number): string => String(n).padStart(2, '0');

export function renderLdml(tokens: LdmlToken[], wall: WallComponents, locale: string): string {
  const names = monthNames(locale);
  let out = '';
  for (const t of tokens) {
    switch (t.kind) {
      case 'year4': out += String(wall.year).padStart(4, '0'); break;
      case 'year2': out += pad2(wall.year % 100); break;
      case 'month2': out += pad2(wall.month); break;
      case 'month-short': out += names.short[wall.month - 1]; break;
      case 'month-long': out += names.long[wall.month - 1]; break;
      case 'day2': out += pad2(wall.day); break;
      case 'hour2': out += pad2(wall.hour); break;
      case 'minute2': out += pad2(wall.minute); break;
      case 'second2': out += pad2(wall.second); break;
      case 'literal': out += t.text; break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// xlsx conversion — LDML → Excel numFmt with culture pinning (F7 ratified,
//  probe-proven on real Excel: `[$-<locale>]` renders textual months in the
//  pinned culture for EVERY reader; hh without AM/PM is 24h; mm resolves
//  month-vs-minute positionally).
// ---------------------------------------------------------------------------

const EXCEL_TOKEN_MAP: Partial<Record<LdmlTokenKind, string>> = {
  year4: 'yyyy',
  year2: 'yy',
  month2: 'mm',
  'month-short': 'mmm',
  'month-long': 'mmmm',
  day2: 'dd',
  hour2: 'hh',
  minute2: 'mm',
  second2: 'ss',
};

/** numFmt literals: date/time separators pass verbatim (probe-verified);
 *  anything letter-bearing is double-quoted the Excel way. */
function excelLiteral(text: string): string {
  if (/^[\s/.:\-]+$/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

export function ldmlToExcelNumFmt(parsed: ParsedLdmlPattern, locale: string): string {
  let out = '';
  let textual = false;
  for (const t of parsed.tokens) {
    if (t.kind === 'literal') {
      out += excelLiteral(t.text ?? '');
      continue;
    }
    if (t.kind === 'month-short' || t.kind === 'month-long') textual = true;
    out += EXCEL_TOKEN_MAP[t.kind];
  }
  return textual ? `[$-${locale}]${out}` : out;
}

/** One-call convenience for the consumption layers: format a datetime-family
 *  value through the dev pattern to its final byte form (csv/html). */
export function formatPatternValue(
  value: Date | string,
  parsed: ParsedLdmlPattern,
  locale: string,
  record: Record<string, unknown>,
  timezoneField: string | undefined,
  defaultTimezone: string,
): string | null {
  const wall = resolveWallComponents(value, parsed, record, timezoneField, defaultTimezone);
  if (wall === null) return null;
  return renderLdml(parsed.tokens, wall, locale);
}

/** Civil-date variant — face value, never any zone math. */
export function formatPatternCivilValue(
  value: Date | string,
  parsed: ParsedLdmlPattern,
  locale: string,
): string | null {
  const wall = civilComponents(value);
  if (wall === null) return null;
  return renderLdml(parsed.tokens, wall, locale);
}
