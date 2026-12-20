export interface ExportFieldMapping {
  [key: string]: string;
}

export type ExportFileType = 'xlsx' | 'csv' | 'html';

export interface ExportFieldMetadata {
  /** Export type vocabulary — meta-derived, never dev-declared for facts the
   *  meta already knows:
   *  - `date`/`datetime` — an INSTANT: wall-converted in xlsx/html
   *    (record-iana or default zone), verbatim ISO-UTC in csv.
   *  - `dateonly` — a CIVIL calendar date (`type:"date"` in meta): never an
   *    instant, never zone-shifted in ANY format; csv carries `YYYY-MM-DD`
   *    verbatim, xlsx a face-value date cell, html the locale calendar date.
   *  - `boolean` — csv/html canonical lowercase `true`/`false` (ratified:
   *    never localized); xlsx a typed boolean cell (Excel localizes itself).
   *  - `currency`/`percentage` — from `uom` linkage; the canonical value is
   *    the raw number (percentage is a fraction: 0.2 = 20%). */
  type: 'string' | 'number' | 'date' | 'datetime' | 'currency' | 'percentage' | 'boolean' | 'dateonly';
  precision?: number | 'seconds';
  timezoneField?: string;
  currencyField?: string;
  /** Dev pattern override (Fase 3a — ratified F6/F7): LDML datetime subset
   *  with optional `:{zone}` suffix. When present the pattern wins over every
   *  meta-derived rendering in all three formats — the dev defines THEIR
   *  exporter. Validated at export construction: malformed patterns are loud
   *  errors, never silent degradation. */
  pattern?: string;
}

export interface ExportMetadata {
  fields: {
    [fieldName: string]: ExportFieldMetadata;
  };
}

export interface ExportTranslations {
  [key: string]: string;
}

export interface ExportEntity {
  singular: string;
  plural: string;
}

export interface ExportConfig {
  locale: string;
  defaultTimezone: string;
  entity: ExportEntity;
  translations: ExportTranslations;
  fieldMapping: ExportFieldMapping;
  metadata: ExportMetadata;
  data: AsyncIterable<Record<string, unknown>> | Array<Record<string, unknown>>;
  /** Columns appended AFTER the template layout, in order — the engine's
   *  generic dynamic-column mechanism (FLE secured export appendix is the
   *  caller-visible use). Each entry is a fieldMapping key: the column gets
   *  the next free position right of the template's rightmost tag, the
   *  header resolves through the usual `col_<key>` translation contract,
   *  and the value formatting follows `metadata.fields` exactly like a
   *  template column. Templates must NEVER carry `{#<appendix field>}`
   *  tags — a collision is an explicit construction error, not a silent
   *  duplication. */
  appendix_columns?: string[];
  /** csv dialect overrides — defaults are the ratified canonical dialect
   *  (comma delimiter, `"` quoting, CRLF record terminators, UTF-8 BOM).
   *  Declared here explicitly, never hardcoded in the writer. */
  csv?: {
    delimiter?: string;
    bom?: boolean;
    line_ending?: "crlf" | "lf";
  };
}

export interface ExportOutputPaths {
  excelOutputPath: string;
  csvOutputPath: string;
}

export interface ExportOutputStreams {
  excelStream: NodeJS.WritableStream;
  csvStream: NodeJS.WritableStream;
}
