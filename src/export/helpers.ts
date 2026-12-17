/**
 * Helper functions for Excel format patterns based on locale
 */

/**
 * Get Excel date pattern from locale
 * @param locale - ISO locale string (e.g., 'it-IT', 'en-GB')
 * @returns Excel date format pattern (e.g., 'dd/mm/yyyy')
 */
export function getExcelDatePattern(locale: string): string {
  const testDate = new Date(2026, 4, 3); // 3 Maggio 2026
  
  const parts = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(testDate);

  return parts.map(part => {
    switch (part.type) {
      case 'day': return 'dd';
      case 'month': return 'mm';
      case 'year': return 'yyyy';
      case 'literal': return part.value;
      default: return '';
    }
  }).join('');
}

/**
 * Get Excel datetime pattern from locale (includes time up to seconds)
 * @param locale - ISO locale string (e.g., 'it-IT', 'en-GB')
 * @returns Excel datetime format pattern (e.g., 'dd/mm/yyyy hh:mm:ss')
 */
export function getExcelDateTimePattern(locale: string): string {
  const datePattern = getExcelDatePattern(locale);
  return `${datePattern} hh:mm:ss`;
}

/**
 * Get Excel number pattern based on precision
 * @param precision - Number of decimal places
 * @returns Excel number format pattern (e.g., '#,##0.00')
 */
/** Display cap resolution — ratified F5 quality-preserving standard:
 *  never fewer than 5 decimal digits available, extended by the physical
 *  pg scale when the column stores more. Padding is NEVER added for plain
 *  numbers — quality is preserved, noise never invented. */
export function displayDecimalCap(scale: number | undefined): number {
  return Math.max(5, scale ?? 0);
}

/** ISO 4217 minor units for a currency code — the fiscal decimal width is
 *  a fact of the currency carried by ICU/CLDR, never reimplemented.
 *  Falls back to 2 for unknown codes (matching the platform FE helper). */
export function currencyMinorUnits(currencyCode: string, locale: string = 'en-US'): number {
  try {
    const resolved = new Intl.NumberFormat(locale, { style: 'currency', currency: currencyCode }).resolvedOptions();
    return typeof resolved.maximumFractionDigits === 'number' ? resolved.maximumFractionDigits : 2;
  } catch {
    return 2;
  }
}

/** Money decimal width — ratified F5 Q2: max(fiscal minor units, physical
 *  scale). Never below the fiscal standard, never truncating stored quality. */
export function currencyDecimalWidth(currencyCode: string, scale: number | undefined, locale?: string): number {
  return Math.max(currencyMinorUnits(currencyCode, locale), scale ?? 0);
}

export function getExcelNumberPattern(cap: number): string {
  if (cap === 0) return '#,##0';
  // `#` digits are OPTIONAL in numFmt — quality preserved up to the cap,
  // zero padding noise. Ratified F5 Q1.
  return `#,##0.${'#'.repeat(cap)}`;
}

/**
 * Get Excel currency pattern dynamically using Intl
 * @param locale - ISO locale string (e.g., 'it-IT', 'en-GB')
 * @param currencyCode - ISO currency code (e.g., 'EUR', 'USD', 'GBP')
 * @param precision - Number of decimal places
 * @returns Excel currency format pattern (e.g., '"€"#,##0.00')
 */
export function getExcelCurrencyPattern(locale: string, currencyCode: string, precision: number): string {
  const formatter = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currencyCode,
    minimumFractionDigits: precision
  });

  const parts = formatter.formatToParts(1234.56);
  const currencySymbol = parts.find(p => p.type === 'currency')?.value || currencyCode;
  const isSymbolFirst = parts[0].type === 'currency';
  
  // Money is the ONLY padded surface — fiscal fixed width, ratified F5:
  // trailing zeros carry fiscal meaning here and nowhere else.
  const numberPattern = precision === 0 ? '#,##0' : `#,##0.${'0'.repeat(precision)}`;
  
  return isSymbolFirst 
    ? `"${currencySymbol}"${numberPattern}` 
    : `${numberPattern}"${currencySymbol}"`;
}

/**
 * Get Excel percentage pattern based on precision
 * @param precision - Number of decimal places
 * @returns Excel percentage format pattern (e.g., '0.00%')
 */
export function getExcelPercentagePattern(cap: number): string {
  const decimals = cap > 0 ? '.' + '#'.repeat(cap) : '';
  return `0${decimals}%`;
}

/**
 * Apply timezone to a date value — wall-clock anchoring, process-tz independent.
 *
 * The xlsx serial is tz-naive by format: what the Excel user SEES is the wall
 * clock encoded in it, and the writer downstream (exceljs) serializes the UTC
 * wall of whatever Date it receives. This function therefore returns a
 * UTC-anchored instant whose UTC wall IS the target-zone wall — the only
 * construction that makes the displayed clock correct on every machine.
 *
 * NEVER reparse locale-formatted strings here: `new Date(str)` interprets in
 * the PROCESS zone, so the old implementation corrupted the instant by
 * (target-wall reanchored in process-tz) — correct-by-accident on UTC machines,
 * wrong everywhere else (xlsx-tz lane, 2026-12-16).
 *
 * @param dateValue - Date value to convert
 * @param timezone - Target timezone (IANA format, e.g., 'Europe/Rome')
 * @param defaultTimezone - Fallback timezone if none provided
 * @returns UTC-anchored Date whose UTC wall-clock equals the target-zone wall-clock
 */
export function applyTimezone(dateValue: Date | string, timezone: string | undefined, defaultTimezone: string): Date {
  const tz = timezone || defaultTimezone;

  // Parse the date if it's a string
  const date = typeof dateValue === 'string' ? new Date(dateValue) : dateValue;

  // Wall-clock components in the target zone — hourCycle h23 avoids the
  // midnight-as-24 quirk of some ICU versions.
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZone: tz
  }).formatToParts(date);

  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value);

  // Rebuild as a UTC-anchored instant: process tz never enters the math.
  return new Date(
    Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'))
  );
}

/**
 * Parse a civil calendar date to its face-value midnight-UTC instant.
 * The result is NEVER zone-shifted downstream: a civil date is not an
 * instant, so the xlsx serial carries exactly YYYY-MM-DD 00:00 and every
 * reader sees the same calendar day regardless of their zone.
 * @param dateValue - `YYYY-MM-DD` string (any time part is stripped) or a hydrated Date
 * @returns Midnight-UTC Date of the same calendar day
 */
export function parseCivilDate(dateValue: Date | string): Date {
  if (dateValue instanceof Date) {
    return new Date(Date.UTC(dateValue.getUTCFullYear(), dateValue.getUTCMonth(), dateValue.getUTCDate()));
  }
  return new Date(`${dateValue.slice(0, 10)}T00:00:00.000Z`);
}

/**
 * Format date for HTML using Intl
 * @param dateValue - Date value to format
 * @param locale - ISO locale string (e.g., 'it-IT', 'en-GB')
 * @param timezone - Target timezone (IANA format)
 * @param defaultTimezone - Fallback timezone
 * @param includeTime - Whether to include time portion
 * @returns Formatted date string
 */
export function formatHtmlDate(
  dateValue: Date | string | null | undefined,
  locale: string,
  timezone: string | undefined,
  defaultTimezone: string,
  includeTime: boolean = false
): string {
  if (!dateValue) return '';
  
  const tz = timezone || defaultTimezone;
  const date = typeof dateValue === 'string' ? new Date(dateValue) : dateValue;
  
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: tz
  };
  
  if (includeTime) {
    options.hour = '2-digit';
    options.minute = '2-digit';
    options.second = '2-digit';
  }
  
  return new Intl.DateTimeFormat(locale, options).format(date);
}

/**
 * Format number for HTML using Intl
 * @param value - Number value to format
 * @param locale - ISO locale string
 * @param precision - Number of decimal places
 * @returns Formatted number string
 */
export function formatHtmlNumber(
  value: number | null | undefined,
  locale: string,
  precision: number = 2
): string {
  if (value === null || value === undefined) return '';
  
  // Ratified F5: up to `precision` (the display cap) decimals, zero padding —
  // the caller passes displayDecimalCap(scale), never a fixed width.
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: precision,
    // Ratified GROUP (2026-12-17): grouping-always (useGrouping true = 'always'), never CLDR-sparse —
    // Excel/fiscal/user expectation wins over the it-IT minimumGroupingDigits
    // default. Uniform by construction across every locale; xlsx already
    // groups always by format.
    useGrouping: true
  }).format(value);
}

/**
 * Format currency for HTML using Intl
 * @param value - Number value to format
 * @param locale - ISO locale string
 * @param currencyCode - ISO currency code (e.g., 'EUR', 'USD')
 * @param precision - Number of decimal places
 * @returns Formatted currency string
 */
export function formatHtmlCurrency(
  value: number | null | undefined,
  locale: string,
  currencyCode: string,
  precision: number = 2
): string {
  if (value === null || value === undefined) return '';
  
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currencyCode,
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
    useGrouping: true
  }).format(value);
}

/**
 * Format percentage for HTML using Intl
 * @param value - Number value to format (0.2 for 20%)
 * @param locale - ISO locale string
 * @param precision - Number of decimal places
 * @returns Formatted percentage string
 */
export function formatHtmlPercentage(
  value: number | null | undefined,
  locale: string,
  precision: number = 2
): string {
  if (value === null || value === undefined) return '';
  
  return new Intl.NumberFormat(locale, {
    style: 'percent',
    minimumFractionDigits: 0,
    maximumFractionDigits: precision,
    useGrouping: true
  }).format(value);
}
