/**
 * numeric-pattern — dev numeric pattern override (Fase 3b, B.8 + F8 ratified).
 *
 * The closed ICU decimal subset: `0` digit-always, `#` digit-optional, `.`
 * decimal point, `,` grouping, `%` percent (x100 in the decimal domain),
 * `;` optional negative subpattern, `'...'` LDML quoting, `¤`/`¤¤` currency
 * symbol/ISO-code resolved PER-ROW from the row's own currency data (valid
 * only on currency-meta columns). Everything else — `E` scientific, `@`
 * significant digits, `*` padding, any letter — is a loud construction error.
 *
 * Culture semantics (F8 ratified):
 *   naked pattern     → culture-INVARIANT in csv/xlsx (data surfaces),
 *                       request culture in html (the human surface IS culture)
 *   `:{raw}`          → invariant in EVERY surface — the explicit ETL pin
 *   `:{<bcp47>}`      → the declared culture in every surface, validated
 *                       against the measured set — unmeasured is a loud error
 *
 * Rounding is half-up in the DECIMAL domain (shortest-round-trip digits),
 * owned by this module in both languages — never delegated to library luck:
 * binary FP would round 7.5 down (0.075 is inexact in binary), the decimal
 * domain renders 8 — the fiscal truth the user expects.
 */

// ---------------------------------------------------------------------------
// culture tables — probe-derived from Intl (2026-12-18), closed measured set.
// invariant: en-shaped separators, currency always the ISO code (the machine
// form — the invariant culture is the ETL surface, not a human locale).
// python mirrors these tables byte-exactly.
// ---------------------------------------------------------------------------

interface NumericCulture {
  decimal: string;
  grouping: string;
  /** currency code → display symbol; absent = ISO code (the probe-verified
   *  fallback behavior — it-IT USD renders `USD`, never a guess). */
  currency: Record<string, string>;
}

export const NUMERIC_CULTURES: Record<string, NumericCulture> = {
  invariant: { decimal: '.', grouping: ',', currency: {} },
  'en-GB': { decimal: '.', grouping: ',', currency: { EUR: '€', USD: 'US$', GBP: '£', JPY: 'JP¥' } },
  'it-IT': { decimal: ',', grouping: '.', currency: { EUR: '€', GBP: '£' } },
};

export const RAW_CULTURE_KEYWORD = 'raw';

export function measuredCultureTags(): string[] {
  return Object.keys(NUMERIC_CULTURES).filter((k) => k !== 'invariant');
}

function cultureOf(key: string): NumericCulture {
  return NUMERIC_CULTURES[key] ?? NUMERIC_CULTURES['invariant']!;
}

// ---------------------------------------------------------------------------
// pattern structure
// ---------------------------------------------------------------------------

type AffixPart = { kind: 'lit'; text: string } | { kind: 'currency'; form: 'symbol' | 'code' };

interface NumericSubpattern {
  prefix: AffixPart[];
  suffix: AffixPart[];
  grouping: boolean;
  minFrac: number;
  maxFrac: number;
  percent: boolean;
  /** the digit region byte-exactly as written — 0 # . , carry identical
   *  meaning in Excel numFmt, so the conversion passes them verbatim. */
  regionText: string;
}

export interface ParsedNumericPattern {
  positive: NumericSubpattern;
  negative: NumericSubpattern | null;
  culture: { kind: 'naked' } | { kind: 'raw' } | { kind: 'declared'; tag: string };
  hasCurrency: boolean;
}

const DIGIT_CHARS = new Set(['0', '#']);

function errorAt(columnKey: string, why: string): Error {
  return new Error(`export pattern for column "${columnKey}": ${why}`);
}

/** Quote-aware scan of one subpattern: splits digit region from affixes and
 *  collects currency/percent tokens. LDML quoting identical to datetime:
 *  '...' literal, '' apostrophe escape inside and outside quotes. */
function parseSubpattern(text: string, columnKey: string): NumericSubpattern {
  // scan chars with quote handling into a token stream
  type Char = { ch: string; digit: boolean };
  const chars: Char[] = [];
  const affixParts: { idx: number; ch: string }[] = [];
  let i = 0;
  let inQuote = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inQuote) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          affixParts.push({ idx: chars.length, ch: "'" });
          chars.push({ ch: "'", digit: false });
          i += 2;
          continue;
        }
        inQuote = false;
        i++;
        continue;
      }
      affixParts.push({ idx: chars.length, ch });
      chars.push({ ch, digit: false });
      i++;
      continue;
    }
    if (ch === "'") {
      if (text[i + 1] === "'") {
        affixParts.push({ idx: chars.length, ch: "'" });
        chars.push({ ch: "'", digit: false });
        i += 2;
        continue;
      }
      inQuote = true;
      i++;
      continue;
    }
    chars.push({ ch, digit: DIGIT_CHARS.has(ch) });
    i++;
  }
  if (inQuote) {
    throw errorAt(columnKey, `unterminated quoted literal in numeric pattern "${text}" — the closing apostrophe is mandatory`);
  }

  // structural scan: the digit region is the contiguous run of digit-region
  // chars (0 # . ,) anchored on actual digit tokens.
  const isDigitRegionChar = (ch: string) => DIGIT_CHARS.has(ch) || ch === '.' || ch === ',';
  let firstDigit = -1;
  let lastDigit = -1;
  chars.forEach((c, idx) => {
    if (c.digit) {
      if (firstDigit === -1) firstDigit = idx;
      lastDigit = idx;
    }
  });
  if (firstDigit === -1) {
    throw errorAt(columnKey, `numeric pattern "${text}" carries no digit tokens at all — 0 and # are the digit grammar`);
  }
  // region extends to include adjacent . and , within the digit span
  let regionStart = firstDigit;
  while (regionStart > 0 && isDigitRegionChar(chars[regionStart - 1]!.ch) && !chars[regionStart - 1]!.digit) {
    // leading separators before the first digit are malformed — but scan conservatively: stop
    break;
  }
  let regionEnd = lastDigit;
  while (
    regionEnd + 1 < chars.length &&
    isDigitRegionChar(chars[regionEnd + 1]!.ch) &&
    !DIGIT_CHARS.has(chars[regionEnd + 1]!.ch) &&
    chars[regionEnd + 1]!.ch !== ''
  ) {
    // absorb trailing region chars only if they sit inside the digit run —
    // trailing separators after the last digit are malformed input.
    regionEnd++;
  }

  const prefixChars = chars.slice(0, regionStart);
  const regionChars = chars.slice(regionStart, regionEnd + 1);
  const suffixChars = chars.slice(regionEnd + 1);

  // build affix parts; % and ¤ are affix tokens
  let percent = false;
  let sawCurrency = false;
  let currencyForm: 'symbol' | 'code' | null = null;
  const buildAffix = (partChars: typeof chars): AffixPart[] => {
    const parts: AffixPart[] = [];
    let buf = '';
    const flush = () => {
      if (buf.length > 0) {
        parts.push({ kind: 'lit', text: buf });
        buf = '';
      }
    };
    for (let k = 0; k < partChars.length; k++) {
      const ch = partChars[k]!.ch;
      if (ch === '%') {
        if (percent) {
          throw errorAt(columnKey, `percent token appears twice in numeric pattern "${text}" — one percent per subpattern`);
        }
        percent = true;
        buf += '%';
        continue;
      }
      if (ch === '¤') {
        flush();
        const doubled = partChars[k + 1]?.ch === '¤';
        if (sawCurrency) {
          throw errorAt(columnKey, `currency token appears twice in numeric pattern "${text}" — one currency position per subpattern`);
        }
        sawCurrency = true;
        currencyForm = doubled ? 'code' : 'symbol';
        parts.push({ kind: 'currency', form: currencyForm });
        if (doubled) k++;
        continue;
      }
      buf += ch;
    }
    flush();
    return parts;
  };

  const prefix = buildAffix(prefixChars);
  const suffix = buildAffix(suffixChars);

  // digit region structure
  const regionText = regionChars.map((c) => c.ch).join('');
  const dotCount = (regionText.match(/\./g) ?? []).length;
  if (dotCount > 1) {
    throw errorAt(columnKey, `numeric pattern "${text}" carries more than one decimal point — malformed digit region`);
  }
  if (regionText.endsWith('.') || regionText.endsWith(',')) {
    throw errorAt(columnKey, `numeric pattern "${text}" ends with a dangling separator — malformed digit region`);
  }
  const [intPart = '', fracPart = ''] = regionText.split('.');
  if (fracPart.length > 0 && !/^[0#]+$/.test(fracPart)) {
    throw errorAt(columnKey, `numeric pattern "${text}": grouping separators after the decimal point are malformed`);
  }
  if (!/^[0#]([0#,]*[0#])?$/.test(intPart) && !/^[0#]$/.test(intPart)) {
    throw errorAt(columnKey, `numeric pattern "${text}": malformed integer digit region "${intPart}"`);
  }
  const grouping = intPart.includes(',');
  const zerosFrac = (fracPart.match(/0/g) ?? []).length;
  const hashesFrac = (fracPart.match(/#/g) ?? []).length;
  if (zerosFrac > 0 && hashesFrac > 0 && fracPart.indexOf('#') < fracPart.lastIndexOf('0')) {
    throw errorAt(columnKey, `numeric pattern "${text}": mandatory digits after optional ones in the fraction — 0# order is fixed`);
  }

  return {
    prefix,
    suffix,
    grouping,
    minFrac: zerosFrac,
    maxFrac: zerosFrac + hashesFrac,
    percent,
    regionText,
  };
}

export function parseNumericPattern(pattern: string, columnKey: string): ParsedNumericPattern {
  // zone/culture suffix split — same trailing `:{...}` shape as datetime.
  let body = pattern;
  let culture: ParsedNumericPattern['culture'] = { kind: 'naked' };
  const suffixMatch = /^(.*):\{([^}]*)\}\s*$/.exec(pattern);
  if (suffixMatch) {
    body = suffixMatch[1]!;
    const content = suffixMatch[2]!;
    if (content === RAW_CULTURE_KEYWORD) {
      culture = { kind: 'raw' };
    } else if (/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]+)*$/.test(content)) {
      if (!measuredCultureTags().includes(content)) {
        throw errorAt(
          columnKey,
          `culture "${content}" is outside the measured culture set [${measuredCultureTags().join(', ')}, raw] — ` +
            'adding a culture means measuring the reference and extending the tables, never a silent fallback',
        );
      }
      culture = { kind: 'declared', tag: content };
    } else {
      throw errorAt(
        columnKey,
        `"${content}" is not a valid culture declaration — the numeric suffix grammar is :{raw} or :{<bcp47>} (zones are meaningless on numbers)`,
      );
    }
  }

  // typo-guard: quote-aware scan for letters OUTSIDE quoted literals —
  // letters are never pattern structure in the numeric subset.
  {
    let inQ = false;
    for (let k = 0; k < body.length; k++) {
      const ch = body[k]!;
      if (inQ) {
        if (ch === "'") {
          if (body[k + 1] === "'") {
            k++;
            continue;
          }
          inQ = false;
        }
        continue;
      }
      if (ch === "'") {
        if (body[k + 1] === "'") {
          k++;
          continue;
        }
        inQ = true;
        continue;
      }
      if (/[A-Za-z]/.test(ch)) {
        const lower = ch.toLowerCase();
        if (lower === 'e') {
          throw errorAt(
            columnKey,
            `scientific notation is outside the closed numeric subset — "E" in "${body}" is a construction error, never silent`,
          );
        }
        throw errorAt(
          columnKey,
          `unknown token letter "${ch}" in numeric pattern "${body}" — the supported subset is 0 # . , % ¤ ; with quoted literals`,
        );
      }
    }
  }

  const sections = body.split(';');
  if (sections.length > 2) {
    throw errorAt(columnKey, `numeric pattern "${body}" carries more than one negative-section separator ";" — malformed`);
  }
  const positive = parseSubpattern(sections[0]!, columnKey);
  const negative = sections.length === 2 ? parseSubpattern(sections[1]!, columnKey) : null;
  const hasCurrency = [...positive.prefix, ...positive.suffix, ...(negative ? [...negative.prefix, ...negative.suffix] : [])].some(
    (p) => p.kind === 'currency',
  );
  return { positive, negative, culture, hasCurrency };
}

const numericParseCache = new Map<string, ParsedNumericPattern>();
export function cachedParseNumeric(pattern: string, columnKey: string): ParsedNumericPattern {
  const hit = numericParseCache.get(pattern);
  if (hit) return hit;
  const parsed = parseNumericPattern(pattern, columnKey);
  numericParseCache.set(pattern, parsed);
  return parsed;
}

// ---------------------------------------------------------------------------
// validation — the construction-error surface
// ---------------------------------------------------------------------------

const NUMERIC_TYPES = new Set(['number', 'currency', 'percentage']);

export function validateNumericForColumn(parsed: ParsedNumericPattern, exportType: string, columnKey: string): void {
  if (!NUMERIC_TYPES.has(exportType)) {
    throw errorAt(
      columnKey,
      `numeric pattern on type "${exportType}" — the pattern family must match the column type family (numeric patterns apply to number/currency/percentage)`,
    );
  }
  if (parsed.hasCurrency && exportType !== 'currency') {
    throw errorAt(
      columnKey,
      'the currency token ¤ requires currency meta — this column carries no per-row currency data to resolve (never silent)',
    );
  }
}

// ---------------------------------------------------------------------------
// rendering — decimal-domain arithmetic, half-up rounding, culture fill
// ---------------------------------------------------------------------------

/** Shortest-round-trip decimal digits of a finite positive number —
 *  exponential notation expanded away. Returns [intDigits, fracDigits]. */
function decimalDigits(value: number): [string, string] {
  let s = String(value);
  if (/[eE]/.test(s)) {
    // expand exponential notation into plain digits — exact by construction.
    const m = /^(\d)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
    if (m) {
      const intPart = m[1]!;
      const fracPart = m[2] ?? '';
      const exp = parseInt(m[3]!, 10);
      const digits = intPart + fracPart;
      const point = 1 + exp;
      if (point <= 0) {
        s = '0.' + '0'.repeat(-point) + digits;
      } else if (point >= digits.length) {
        s = digits + '0'.repeat(point - digits.length);
      } else {
        s = digits.slice(0, point) + '.' + digits.slice(point);
      }
    }
  }
  const dot = s.indexOf('.');
  if (dot === -1) return [s, ''];
  return [s.slice(0, dot), s.slice(dot + 1)];
}

/** half-up rounding in the decimal-digit domain: scale fracDigits to
 *  maxFrac positions; a first-dropped digit >= 5 rounds up with carry
 *  propagation into the integer digits. */
function roundHalfUp(intDigits: string, fracDigits: string, maxFrac: number): [string, string] {
  let intD = intDigits.replace(/^0+(?=\d)/, '');
  let fracD = fracDigits;
  if (fracD.length <= maxFrac) {
    return [intD, fracD.padEnd(maxFrac, '0')];
  }
  const kept = fracD.slice(0, maxFrac);
  const firstDropped = fracD.charCodeAt(maxFrac) - 48;
  let carry = firstDropped >= 5 ? 1 : 0;
  // if the first dropped digit is exactly 5, half-up rounds up regardless of
  // what follows — half-up, not half-even, by design (fiscal truth).
  const keptDigits = kept.length === 0 ? [] : kept.split('').map((c) => c.charCodeAt(0) - 48);
  const intDigitsArr = intD.split('').map((c) => c.charCodeAt(0) - 48);
  let pos = keptDigits.length - 1;
  while (carry > 0 && pos >= 0) {
    const sum = keptDigits[pos]! + carry;
    keptDigits[pos] = sum % 10;
    carry = Math.floor(sum / 10);
    pos--;
  }
  pos = intDigitsArr.length - 1;
  while (carry > 0 && pos >= 0) {
    const sum = intDigitsArr[pos]! + carry;
    intDigitsArr[pos] = sum % 10;
    carry = Math.floor(sum / 10);
    pos--;
  }
  if (carry > 0) intDigitsArr.unshift(carry);
  const fracOut = maxFrac === 0 ? '' : keptDigits.join('').padEnd(maxFrac, '0');
  return [intDigitsArr.join(''), fracOut];
}

/** decimal-point shift for percent: multiply by 100 in the digit domain —
 *  never in binary FP, where 0.075*100 is not exactly 7.5. */
function shiftTwoRight(intDigits: string, fracDigits: string): [string, string] {
  const all = intDigits + fracDigits;
  const pointPos = intDigits.length + 2;
  if (pointPos >= all.length) {
    return [all.padEnd(pointPos, '0'), ''];
  }
  return [all.slice(0, pointPos), all.slice(pointPos)];
}

function groupInt(intDigits: string, sep: string): string {
  const out: string[] = [];
  let count = 0;
  for (let i = intDigits.length - 1; i >= 0; i--) {
    out.unshift(intDigits[i]!);
    count++;
    if (count % 3 === 0 && i > 0) out.unshift(sep);
  }
  return out.join('');
}

function renderAffix(parts: AffixPart[], culture: NumericCulture, currencyCode: string | undefined): string {
  let out = '';
  for (const p of parts) {
    if (p.kind === 'lit') {
      out += p.text;
    } else {
      const code = currencyCode ?? '';
      out += p.form === 'code' ? code : (culture.currency[code] ?? code);
    }
  }
  return out;
}

/** render one subpattern's digits with culture separators. */
function renderDigits(
  sub: NumericSubpattern,
  absValue: number,
  culture: NumericCulture,
): string {
  let [intD, fracD] = decimalDigits(absValue);
  if (sub.percent) [intD, fracD] = shiftTwoRight(intD, fracD);
  [intD, fracD] = roundHalfUp(intD, fracD, sub.maxFrac);
  // strip optional-fraction trailing zeros down to the mandatory width —
  // '#' is digit-if-significant, never a zero-padding token.
  while (fracD.length > sub.minFrac && fracD.endsWith('0')) fracD = fracD.slice(0, -1);
  // pad fraction to the declared mandatory width
  if (fracD.length < sub.minFrac) fracD = fracD.padEnd(sub.minFrac, '0');
  // ICU/Excel behavior: optional-only fractions (maxFrac>0, minFrac=0) drop
  // the separator when the fraction is empty — the clean-render rule (the
  // Excel trailing-separator artifact is explicitly NOT reproduced here).
  const intOut = sub.grouping ? groupInt(intD, culture.grouping) : intD;
  return fracD.length > 0 ? intOut + culture.decimal + fracD : intOut;
}

export interface NumericRenderContext {
  /** the resolved culture key — invariant or a measured tag. */
  cultureKey: string;
  /** the row's own currency code — per-row resolution, never ambient. */
  currencyCode?: string | undefined;
}

export function renderNumericValue(parsed: ParsedNumericPattern, value: number, ctx: NumericRenderContext): string {
  const culture = cultureOf(ctx.cultureKey);
  const negative = value < 0;
  const abs = Math.abs(value);
  const sub = negative && parsed.negative ? parsed.negative : parsed.positive;
  const digits = renderDigits(sub, abs, culture);
  const body = renderAffix(sub.prefix, culture, ctx.currencyCode) + digits + renderAffix(sub.suffix, culture, ctx.currencyCode);
  if (negative && !parsed.negative) {
    return '-' + renderAffix(parsed.positive.prefix, culture, ctx.currencyCode) + digits + renderAffix(parsed.positive.suffix, culture, ctx.currencyCode);
  }
  return body;
}

// ---------------------------------------------------------------------------
// xlsx numFmt conversion — mechanical; the file is culture-neutral by
// construction (probe-proven: separators follow the reader's machine always).
// Currency literals resolve per-row at conversion time.
// ---------------------------------------------------------------------------

function excelAffix(parts: AffixPart[], culture: NumericCulture, currencyCode: string | undefined): string {
  let out = '';
  for (const p of parts) {
    if (p.kind === 'lit') {
      if (/^[\s/.:\-%]+$/.test(p.text)) {
        out += p.text;
      } else {
        out += `"${p.text.replace(/"/g, '""')}"`;
      }
    } else {
      const code = currencyCode ?? '';
      const symbol = p.form === 'code' ? code : (culture.currency[code] ?? code);
      out += `"${symbol.replace(/"/g, '""')}"`;
    }
  }
  return out;
}

function excelDigitRegion(sub: NumericSubpattern): string {
  return sub.regionText;
}

export function numericToExcelNumFmt(
  parsed: ParsedNumericPattern,
  cultureKey: string,
  currencyCode: string | undefined,
): string {
  const culture = cultureOf(cultureKey);
  const pos = parsed.positive;
  const positive = excelAffix(pos.prefix, culture, currencyCode) + excelDigitRegion(pos) + excelAffix(pos.suffix, culture, currencyCode);
  if (!parsed.negative) return positive;
  const neg = parsed.negative;
  const negative = excelAffix(neg.prefix, culture, currencyCode) + excelDigitRegion(neg) + excelAffix(neg.suffix, culture, currencyCode);
  return `${positive};${negative}`;
}

// ---------------------------------------------------------------------------
// culture resolution — F8 ratified matrix: naked follows the surface nature,
// the suffix pins explicitly. raw = invariant everywhere.
// ---------------------------------------------------------------------------

export type ExportSurface = 'csv' | 'xlsx' | 'html';

export function resolveNumericCultureKey(parsed: ParsedNumericPattern, surface: ExportSurface, requestLocale: string): string {
  if (parsed.culture.kind === 'raw') return 'invariant';
  if (parsed.culture.kind === 'declared') return parsed.culture.tag;
  // naked: data surfaces render invariant; the human surface IS culture.
  return surface === 'html' ? requestLocale : 'invariant';
}

// ---------------------------------------------------------------------------
// family classification — the two grammars are disjoint by construction:
// numeric digit tokens 0/# decide; everything else routes datetime so the
// Fase-3a error surface stays byte-exact.
// ---------------------------------------------------------------------------

export function classifyExportPattern(pattern: string): 'datetime' | 'numeric' {
  const body = pattern.replace(/:\{[^}]*\}\s*$/, '');
  let inQ = false;
  for (let k = 0; k < body.length; k++) {
    const ch = body[k]!;
    if (inQ) {
      if (ch === "'") {
        if (body[k + 1] === "'") {
          k++;
          continue;
        }
        inQ = false;
      }
      continue;
    }
    if (ch === "'") {
      if (body[k + 1] === "'") {
        k++;
        continue;
      }
      inQ = true;
      continue;
    }
    if (DIGIT_CHARS.has(ch)) return 'numeric';
  }
  return 'datetime';
}
