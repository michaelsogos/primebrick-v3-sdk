/**
 * csv-serializer — the canonical type serialization layer for csv export.
 *
 * csv is a DATA surface (user-ratified design 2026-12-17, workspace plan
 * feature-export-formatting-engine.md): values serialize in the platform's
 * canonical machine forms, never locale-shaped, never zone-converted:
 *
 *   - datetime/date → ISO-UTC `YYYY-MM-DDTHH:mm:ss.sssZ` — the SAME canonical
 *     instant form PG persists, extJson wires, redis holds and the FE
 *     receives. applyTimezone never runs in the csv path: wall-clock
 *     conversion is an xlsx/html rendering concern, csv carries the instant.
 *     Unparseable temporal values pass through verbatim — csv fidelity is
 *     sacred, the data is what it is.
 *   - boolean → `true`/`false` lowercase
 *   - number → JS shortest round-trip form (`1234.5`, `100` — never `100.0`)
 *   - null/undefined → empty cell
 *   - strings → verbatim, always — including values leading with =, +, -, @:
 *     NO injection mangling, ever. The bytes are the data; the risk profile
 *     of opening in a spreadsheet application belongs to the consumer.
 *
 * The layer sits BEFORE the dialect engine (csv-stringify): the engine only
 * ever receives final strings and owns quoting/BOM/record terminators. Byte
 * parity with the python port (stdlib csv + the mirrored serializer) is the
 * conformance contract — every rule here is implemented identically in
 * primebrick-v3-sdk-py export_helpers.py.
 */

/** Canonical ISO-UTC instant form: always exactly 3 millis digits, Z suffix.
 *  Naive date-time inputs (no offset designator) are read as UTC — the
 *  platform's storage zone is UTC by construction. JS would otherwise parse
 *  them as PROCESS-LOCAL (verified empirically 2026-12-17: `new Date(
 *  '2026-06-15T10:00:00')` under TZ=Europe/Rome yields 08:00Z), smuggling
 *  process-tz dependence back into the canonical path. Date-only forms need
 *  no guard: JS already reads them as UTC. */
export function canonicalIsoUtc(value: Date | string): string | null {
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else {
    const trimmed = value.trim();
    const hasOffset = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
    const hasTime = /[T ]\d{2}/.test(trimmed);
    date = new Date(hasTime && !hasOffset ? `${trimmed}Z` : trimmed);
  }
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export interface CsvSerializeHints {
  /** export metadata type of the column — the temporal disambiguator: a
   *  datetime arrives as an ISO STRING in the record, indistinguishable
   *  from plain text without this hint. */
  type?: string;
  /** Dev pattern override (Fase 3a) — when present the datetime-family value
   *  renders through the LDML pattern in the request culture, never the
   *  canonical machine form. Zone conversion is dev-declared in the pattern
   *  itself (F6). Requires locale + record context + defaultTimezone. */
  pattern?: string;
  locale?: string;
  record?: Record<string, unknown>;
  timezoneField?: string;
  /** currency-meta sibling field (Fase 2) — the row's own currency code
   *  source for per-row ¤ resolution in numeric patterns (Fase 3b). */
  currencyField?: string;
  defaultTimezone?: string;
}

/** Serialize ONE value to its canonical csv string form. Pure — zero I/O. */
export function serializeCsvValue(value: unknown, hints?: CsvSerializeHints): string {
  if (value === null || value === undefined) return "";

  if (
    hints?.pattern &&
    (hints.type === "number" || hints.type === "currency" || hints.type === "percentage") &&
    typeof value === "number"
  ) {
    // Dev numeric pattern wins (Fase 3b): culture resolution is F8 — naked
    // renders culture-INVARIANT on this data surface, the suffix pins
    // explicitly; ¤ resolves per-row from the row's own currency data.
    const parsed = cachedParseNumeric(hints.pattern, "");
    return renderNumericValue(parsed, value, {
      cultureKey: resolveNumericCultureKey(parsed, "csv", hints.locale ?? "en-GB"),
      currencyCode: hints.currencyField ? (hints.record?.[hints.currencyField] as string | undefined) : undefined,
    });
  }

  if (hints?.pattern && (hints.type === "date" || hints.type === "datetime")) {
    // Dev pattern wins (Fase 3a): byte-exact LDML rendering in the request
    // culture — conversion ONLY where the pattern declares it. Unparseable
    // input keeps the canonical doctrine: verbatim passthrough, never
    // hidden corruption.
    const parsed = cachedParseLdml(hints.pattern, hints.timezoneField ?? "");
    const rendered = formatPatternValue(
      value as Date | string,
      parsed,
      hints.locale ?? "en-GB",
      hints.record ?? {},
      hints.timezoneField,
      hints.defaultTimezone ?? "UTC",
    );
    return rendered ?? String(value);
  }

  if (hints?.pattern && hints.type === "dateonly") {
    const parsed = cachedParseLdml(hints.pattern, "");
    const rendered = formatPatternCivilValue(value as Date | string, parsed, hints.locale ?? "en-GB");
    return rendered ?? String(value);
  }

  if (hints?.type === "date" || hints?.type === "datetime") {
    const canonical = canonicalIsoUtc(value as Date | string);
    // Verbatim passthrough on unparseable temporals — never data corruption,
    // never a hidden transformation: the bytes carry what the record carried.
    if (canonical !== null) return canonical;
    return String(value);
  }

  if (hints?.type === "dateonly") {
    // A civil calendar date — YYYY-MM-DD, never an instant. Strings pass
    // verbatim; a hydrated Date is stripped to its UTC calendar day (never
    // zone-shifted, never midnight-instant-ized — ratified F2-a).
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return String(value);
  }

  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

// ---------------------------------------------------------------------------
// dialect engine — csv-stringify wrapper
// ---------------------------------------------------------------------------

import { cachedParseLdml, formatPatternValue, formatPatternCivilValue } from "./ldml.js";
import { cachedParseNumeric, renderNumericValue, resolveNumericCultureKey } from "./numeric-pattern.js";

import { stringify as stringifySync } from "csv-stringify/sync";

export interface CsvDialect {
  delimiter?: string;
  /** UTF-8 BOM at stream start — default TRUE (ratified: Excel reads utf-8
   *  correctly only with the BOM; machine consumers strip or tolerate it). */
  bom?: boolean;
  /** Record terminator — default CRLF (RFC 4180 §2.1). */
  line_ending?: "crlf" | "lf";
}

export const CSV_DIALECT_DEFAULTS: Required<CsvDialect> = {
  delimiter: ",",
  bom: true,
  line_ending: "crlf",
};

export interface CsvWriter {
  /** Write one row of PRE-SERIALIZED string cells — quoting decisions happen
   *  on the final strings, exactly the bytes the consumer receives. */
  writeRow(cells: (string | number | null | undefined)[]): void;
  end(): void;
}

/** Streaming csv writer over the ratified dialect engine. The writer owns
 *  ONLY the dialect — quoting (RFC 4180 minimal), BOM emission once at start,
 *  record terminators. Type serialization is upstream by construction.
 *  Internally row-at-a-time sync stringification: the caller streams rows
 *  one at a time already, so the library's streaming object would add flush
 *  ordering risk for zero gain — same engine, same bytes, synchronous writes. */
export function makeCsvWriter(
  outputStream: NodeJS.WritableStream,
  dialect?: CsvDialect,
): CsvWriter {
  const d = { ...CSV_DIALECT_DEFAULTS, ...(dialect ?? {}) };
  const recordDelimiter = d.line_ending === "crlf" ? "\r\n" : "\n";
  const engineOpts = {
    delimiter: d.delimiter,
    record_delimiter: recordDelimiter as "\r\n" | "\n",
    // The engine's automatic quoting triggers on delimiter/quotechar/
    // record_delimiter only — a BARE LF inside a field would pass unquoted
    // (verified empirically 2026-12-17), breaking naive LF-splitting
    // consumers. quoted_match is additive: LF/CR-bearing fields are always
    // quoted, exactly the pre-existing hand-rolled contract.
    quoted_match: /[\n\r]/,
  };
  if (d.bom) outputStream.write("\uFEFF" as never);
  return {
    writeRow(cells) {
      const line = stringifySync([cells.map((c) => (c === null || c === undefined ? "" : c))], engineOpts);
      outputStream.write(line as never);
    },
    end() {
      // Stateless per-row engine — nothing to flush; the caller owns the
      // underlying stream lifecycle exactly as before.
    },
  };
}
