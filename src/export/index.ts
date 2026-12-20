import { logger } from "../lifecycle/logger.js";
import { extJsonParse, extJsonStringify } from "../json/ext-json.js";
import ExcelJS from 'exceljs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Handlebars from 'handlebars';
import type {
  ExportConfig,
  ExportOutputPaths,
  ExportOutputStreams,
  ExportFieldMapping,
  ExportFieldMetadata,
  ExportMetadata,
} from './types.js';
import { makeCsvWriter, serializeCsvValue } from './csv-serializer.js';
import { cachedParseLdml, resolveWallComponents, ldmlToExcelNumFmt, formatPatternValue, formatPatternCivilValue } from './ldml.js';
import { cachedParseNumeric, renderNumericValue, resolveNumericCultureKey, numericToExcelNumFmt, classifyExportPattern } from './numeric-pattern.js';
import {
  getExcelDatePattern,
  getExcelDateTimePattern,
  getExcelNumberPattern,
  getExcelCurrencyPattern,
  getExcelPercentagePattern,
  displayDecimalCap,
  currencyDecimalWidth,
  applyTimezone,
  parseCivilDate,
  formatHtmlDate,
  formatHtmlNumber,
  formatHtmlCurrency,
  formatHtmlPercentage,
} from './helpers.js';
import enGB from "./en-GB.json" with { type: "json" };
import itIT from "./it-IT.json" with { type: "json" };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Pre-process HTML template to convert our patterns to Handlebars syntax
 * @param template - HTML template string with {#fieldName} and {?translationKey} patterns
 * @returns Template string converted to Handlebars syntax
 */
function preprocessTemplate(template: string): string {
  // Convert {#fieldName} to {{fieldName}} (but not {{#...}} or {{/...}} which is native Handlebars)
  // Use negative lookbehind to avoid matching inside {{#...}} or {{/...}}
  let processed = template.replace(/(?<!\{)\{#([^}]+)\}(?!\})/g, '{{$1}}');
  
  // Convert {?translationKey} to {{translationKey}}
  processed = processed.replace(/(?<!\{)\{\?([^}]+)\}(?!\})/g, '{{$1}}');
  
  return processed;
}

/**
 * Load translations from i18n file based on locale
 * @param locale - ISO locale string (e.g., 'en-GB', 'it-IT')
 * @returns Translation object
 */
async function loadTranslations(locale: string): Promise<Record<string, string>> {
  const dict = BUNDLED_I18N[locale];
  if (!dict) {
    logger.warn(`Translation file for locale "${locale}" not found, using empty translations`, { tags: ["export"] });
    return {};
  }
  return dict;
}

const BUNDLED_I18N: Record<string, Record<string, string>> = {
  "en-GB": enGB,
  "it-IT": itIT,
};

/**
 * Resolve field name through mapping
 * @param fieldName - Field name from template
 * @param fieldMapping - Mapping object
 * @returns Mapped field name or original
 */
function resolveFieldName(fieldName: string, fieldMapping: ExportFieldMapping): string {
  return fieldMapping[fieldName] || fieldName;
}

/**
 * Resolve translation key through mapping and translations
 * @param translationKey - Translation key from template
 * @param fieldMapping - Mapping object
 * @param translations - Translations object
 * @returns Translated value or original key
 */
function resolveTranslation(
  translationKey: string,
  fieldMapping: ExportFieldMapping,
  translations: Record<string, string>
): string {
  const mappedKey = fieldMapping[translationKey] || translationKey;
  return translations[mappedKey] || translationKey;
}

/**
 * Appendix column mechanics (generic dynamic-column contract — see
 * `ExportConfig.appendix_columns`): every appendix field takes the next
 * free position right of the template's rightmost `{#tag}` column, in
 * declaration order. A template tag naming an appendix field is a
 * construction error — the column would double-render (once positional,
 * once dynamic), so it fails loudly instead of shipping a corrupt layout.
 * Mutates `colMapping`; returns the assigned positions in appendix order.
 */
function applyAppendixColumns(
  colMapping: Record<number, string>,
  appendixColumns: string[] | undefined
): number[] {
  if (!appendixColumns || appendixColumns.length === 0) return [];
  const templateFields = new Set(Object.values(colMapping));
  for (const field of appendixColumns) {
    if (templateFields.has(field)) {
      throw new Error(
        `Invalid template: appendix column "${field}" must never appear as a {#${field}} template tag — appendix columns render dynamically after the template layout`
      );
    }
  }
  const positions = Object.keys(colMapping).map(Number);
  const maxCol = positions.length > 0 ? Math.max(...positions) : 0;
  return appendixColumns.map((field, i) => {
    const pos = maxCol + 1 + i;
    colMapping[pos] = field;
    return pos;
  });
}

/** Minimal HTML entity escaping for engine-generated appendix markup —
 *  values are user data landing in a document, never raw interpolation. */
function escapeHtmlEntities(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * HTML appendix injection — the hand-authored template is a fixed document
 * table with no dynamic-column mechanism, so appendix columns render as a
 * supplementary table appended at the end of the document body. The table
 * reuses the template's global `table`/`thead`/`tbody` styles by
 * construction. Values come from the already-formatted record projection.
 */
function injectHtmlAppendix(
  html: string,
  appendixColumns: string[],
  dataRecords: Array<Record<string, unknown>>,
  translations: Record<string, string>
): string {
  const headerCells = appendixColumns
    .map((field) => `<th>${escapeHtmlEntities(translations[`col_${field}`] ?? field)}</th>`)
    .join('');
  const bodyRows = dataRecords
    .map(
      (record) =>
        `<tr>${appendixColumns.map((field) => `<td>${escapeHtmlEntities(record[field])}</td>`).join('')}</tr>`
    )
    .join('');
  const appendix = `<table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table>`;
  const bodyClose = html.toLowerCase().lastIndexOf('</body>');
  if (bodyClose === -1) return html + appendix;
  return html.slice(0, bodyClose) + appendix + html.slice(bodyClose);
}

/**
 * Build one csv data row from the RAW record — never from the xlsx-oriented
 * typed row array. csv is a data surface (ratified design 2026-12-17): values
 * serialize in canonical machine form through serializeCsvValue, and the
 * datetime values are the record's ORIGINAL instants — applyTimezone never
 * runs in the csv path, so the wall-shifted Dates built for xlsx must not
 * leak here. Column iteration covers appendix positions too (they live in
 * colMapping by the dynamic-position contract).
 */
function buildCsvDataRow(
  record: Record<string, unknown>,
  colMapping: Record<number, string>,
  fieldMapping: ExportFieldMapping,
  metadata: ExportMetadata,
  locale: string,
  defaultTimezone: string,
): string[] {
  const row: string[] = [];
  Object.keys(colMapping).forEach(colNum => {
    const colNumber = parseInt(colNum, 10);
    const fieldName = colMapping[colNumber];
    const mappedFieldName = resolveFieldName(fieldName, fieldMapping);
    const fieldMetadata = metadata.fields[mappedFieldName];
    row[colNumber] = serializeCsvValue(record[mappedFieldName], {
      type: fieldMetadata?.type,
      pattern: fieldMetadata?.pattern,
      locale,
      record: record as Record<string, unknown>,
      timezoneField: fieldMetadata?.timezoneField,
      currencyField: fieldMetadata?.currencyField,
      defaultTimezone,
    });
  });
  return row.slice(1);
}

/**
 * Export data to Excel and CSV using template-based approach (writes to files)
 * @param templatePath - Path to Excel template file
 * @param outputPaths - Output paths for Excel and CSV
 * @param config - Export configuration
 */
export async function exportDataWithTemplate(
  templatePath: string,
  outputPaths: ExportOutputPaths,
  config: ExportConfig
): Promise<void> {
  const {
    locale,
    defaultTimezone,
    entity,
    translations: userTranslations,
    fieldMapping,
    metadata,
    data,
  } = config;

  // Load base translations from i18n file and merge with user translations
  const baseTranslations = await loadTranslations(locale);
  const translations = { ...baseTranslations, ...userTranslations };

  // ----------------------------------------------------
  // PHASE 1: TEMPLATE SCANNING (Fast read)
  // ----------------------------------------------------
  const readerWorkbook = new ExcelJS.Workbook();
  await readerWorkbook.xlsx.readFile(templatePath);
  
  const originalSheet = readerWorkbook.getWorksheet(1);
  if (!originalSheet) {
    throw new Error('Template must have at least one worksheet');
  }

  // Use entity.plural as sheet name
  const targetSheetName = entity.plural
    .replace(/[\\\/?:\[\]*]/g, '') // Remove invalid Excel characters
    .substring(0, 31); // Excel max length

  let dataStartRow = -1;
  const colMapping: Record<number, string> = {};
  const staticRows: Record<number, (string | number | null | undefined)[]> = [];
  const staticRowStyles: Record<number, Record<number, any>> = {};

  // Analyze template structure
  originalSheet.eachRow((row, rowNumber) => {
    let isDataRow = false;
    const rowValues: (string | number | null | undefined)[] = [];
    const rowStyles: Record<number, any> = {};

    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      const val = cell.value?.toString() || '';
      
      // Store cell style from template
      if (cell.style) {
        rowStyles[colNumber] = cell.style;
      }
      
      // 1. Identify vertical loop for data
      if (val.startsWith('{#')) {
        isDataRow = true;
        const fieldName = val.replace('{#', '').replace('}', '');
        colMapping[colNumber] = fieldName;
        rowValues[colNumber] = ''; // Clear tag for final file
      } 
      // 2. Identify scalar translation (e.g., column titles)
      else if (val.startsWith('{?')) {
        const translationKey = val.replace('{?', '').replace('}', '');
        rowValues[colNumber] = resolveTranslation(translationKey, fieldMapping, translations);
      } 
      // 3. Static text or empty cell
      else {
        rowValues[colNumber] = cell.value as string | number | null | undefined;
      }
    });

    if (isDataRow) {
      dataStartRow = rowNumber;
    } else if (dataStartRow === -1) {
      // Store header/logo rows before data
      staticRows[rowNumber] = rowValues;
      staticRowStyles[rowNumber] = rowStyles;
    }
  });

  if (dataStartRow === -1) {
    throw new Error('Invalid template: no vertical loop tag {#field} found');
  }

  // ----------------------------------------------------
  // PHASE 2: STREAMING GENERATION (Excel & CSV)
  // ----------------------------------------------------
  
  // Initialize streaming writer for Excel (constant RAM)
  const excelWriter = new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: outputPaths.excelOutputPath,
    useStyles: true,
    useSharedStrings: true
  });
  const writerSheet = excelWriter.addWorksheet(targetSheetName);

  // Initialize CSV stream — the dialect engine writes through makeCsvWriter
  // (BOM/CRLF/RFC4180 quoting); type serialization is upstream per-cell.
  const csvWriteStream = fs.createWriteStream(outputPaths.csvOutputPath, { encoding: 'utf8' });
  const csvWriter = makeCsvWriter(csvWriteStream, config.csv);

  // 1. Write static rows and translated headers (common to Excel and CSV)
  for (let i = 1; i < dataStartRow; i++) {
    const rowValues = staticRows[i] || [];
    const rowStyles = staticRowStyles[i] || {};
    
    // Write to Excel
    const excelRow = writerSheet.addRow(rowValues);
    
    // Apply cell styles from template
    Object.keys(rowStyles).forEach(colNum => {
      const colNumber = parseInt(colNum, 10);
      const cell = excelRow.getCell(colNumber);
      if (cell && rowStyles[colNumber as keyof typeof rowStyles]) {
        const style = rowStyles[colNumber as keyof typeof rowStyles];
        // Apply individual style properties
        if (style.font) cell.font = { ...style.font };
        if (style.fill) cell.fill = { ...style.fill };
        if (style.border) cell.border = { ...style.border };
        if (style.alignment) cell.alignment = { ...style.alignment };
        if (style.numFmt) cell.numFmt = style.numFmt;
      }
    });
    
    excelRow.commit();
    
    // Write to CSV (skip index 0 which ExcelJS uses as empty)
    csvWriter.writeRow(rowValues.slice(1) as (string | number | null)[]);
  }

  // 2. Massive loop on records (Pure streaming)
  for await (const record of data) {
    const rowData: (string | number | Date | null)[] = [];
    
    // Inject record only in mapped columns from template
    Object.keys(colMapping).forEach(colNum => {
      const colNumber = parseInt(colNum, 10);
      const fieldName = colMapping[colNumber];
      const mappedFieldName = resolveFieldName(fieldName, fieldMapping);
      const fieldMetadata = metadata.fields[mappedFieldName];
      
      let value: string | number | Date | null = record[mappedFieldName] as string | number | Date | null;

      // Apply formatting based on field metadata
      if (fieldMetadata) {
        switch (fieldMetadata.type) {
          case 'date':
          case 'datetime':
            if (value) {
              if (fieldMetadata.pattern) {
                // Dev pattern wins (Fase 3a): the serial bakes the wall-clock
                // of the DECLARED zone resolution — never the ambient toggle.
                const wall = resolveWallComponents(
                  value as Date | string,
                  cachedParseLdml(fieldMetadata.pattern, mappedFieldName),
                  record as Record<string, unknown>,
                  fieldMetadata.timezoneField,
                  defaultTimezone,
                );
                if (wall) {
                  value = new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second));
                }
              } else {
              const timezone = fieldMetadata.timezoneField 
                ? (record[fieldMetadata.timezoneField] as string)
                : undefined;
              value = applyTimezone(value as Date | string, timezone, defaultTimezone);
              }
            }
            break;
          case 'dateonly':
            // Civil calendar date — face-value midnight-UTC, applyTimezone
            // NEVER runs: the day is the value, not an instant.
            if (value) {
              value = parseCivilDate(value as Date | string);
            }
            break;
          case 'boolean':
            // Typed boolean cell — exceljs writes the native type; Excel
            // itself localizes the display for the reader.
            break;
          case 'number':
            // Keep as number, formatting will be applied via numFmt
            break;
          case 'currency':
            // Keep as number, formatting will be applied via numFmt
            break;
          case 'percentage':
            // Keep as number (0.2 for 20%), formatting will be applied via numFmt
            break;
          default:
            // string or other: keep as is
            break;
        }
      }

      rowData[colNumber] = value !== undefined && value !== null ? value : '';
    });

    // Write row to Excel and clear RAM immediately
    const excelRow = writerSheet.addRow(rowData);
    
    // Apply number formats to cells based on metadata
    Object.keys(colMapping).forEach(colNum => {
      const colNumber = parseInt(colNum, 10);
      const fieldName = colMapping[colNumber];
      const mappedFieldName = resolveFieldName(fieldName, fieldMapping);
      const fieldMetadata = metadata.fields[mappedFieldName];
      
      if (fieldMetadata) {
        const cell = excelRow.getCell(colNumber);
        
        switch (fieldMetadata.type) {
          case 'date':
          case 'dateonly':
            cell.numFmt = fieldMetadata.pattern
              ? ldmlToExcelNumFmt(cachedParseLdml(fieldMetadata.pattern, mappedFieldName), locale)
              : getExcelDatePattern(locale);
            break;
          case 'datetime':
            cell.numFmt = fieldMetadata.pattern
              ? ldmlToExcelNumFmt(cachedParseLdml(fieldMetadata.pattern, mappedFieldName), locale)
              : getExcelDateTimePattern(locale);
            break;
          case 'number':
            cell.numFmt = fieldMetadata.pattern
              ? numericToExcelNumFmt(
                  cachedParseNumeric(fieldMetadata.pattern, mappedFieldName),
                  resolveNumericCultureKey(cachedParseNumeric(fieldMetadata.pattern, mappedFieldName), 'xlsx', locale),
                  undefined,
                )
              : getExcelNumberPattern(displayDecimalCap(typeof fieldMetadata.precision === 'number' ? fieldMetadata.precision : undefined));
            break;
          case 'currency': {
            const currencyCode = fieldMetadata.currencyField
              ? (record[fieldMetadata.currencyField] as string)
              : 'EUR';
            cell.numFmt = fieldMetadata.pattern
              ? numericToExcelNumFmt(
                  cachedParseNumeric(fieldMetadata.pattern, mappedFieldName),
                  resolveNumericCultureKey(cachedParseNumeric(fieldMetadata.pattern, mappedFieldName), 'xlsx', locale),
                  currencyCode,
                )
              : getExcelCurrencyPattern(locale, currencyCode, currencyDecimalWidth(currencyCode, typeof fieldMetadata.precision === 'number' ? fieldMetadata.precision : undefined, locale));
            break;
          }
          case 'percentage':
            cell.numFmt = fieldMetadata.pattern
              ? numericToExcelNumFmt(
                  cachedParseNumeric(fieldMetadata.pattern, mappedFieldName),
                  resolveNumericCultureKey(cachedParseNumeric(fieldMetadata.pattern, mappedFieldName), 'xlsx', locale),
                  undefined,
                )
              : getExcelPercentagePattern(displayDecimalCap(typeof fieldMetadata.precision === 'number' ? fieldMetadata.precision : undefined));
            break;
        }
      }
    });
    
    excelRow.commit();

    // Write same row to CSV — from the RAW record, never the tz-shifted
    // xlsx-oriented row array: csv carries canonical machine forms.
    csvWriter.writeRow(buildCsvDataRow(record as Record<string, unknown>, colMapping, fieldMapping, metadata, locale, defaultTimezone));
  }

  // Close and save final files
  csvWriteStream.end();
  await excelWriter.commit();
}

/**
 * Export data to HTML using template-based approach with Handlebars
 * @param templatePath - Path to HTML template file
 * @param outputStream - Output stream for HTML
 * @param config - Export configuration
 */
async function generateHtmlExport(
  templatePath: string,
  outputStream: NodeJS.WritableStream,
  config: ExportConfig
): Promise<void> {
  const {
    locale,
    defaultTimezone,
    translations: userTranslations,
    fieldMapping,
    metadata,
    data,
    appendix_columns,
  } = config;

  // Load base translations from i18n file and merge with user translations
  const baseTranslations = await loadTranslations(locale);
  const translations = { ...baseTranslations, ...userTranslations };

  // Read HTML template
  const templateContent = await fs.promises.readFile(templatePath, 'utf-8');

  // Pre-process template: convert {#} and {?} to Handlebars syntax
  const processedTemplate = preprocessTemplate(templateContent);

  // Compile Handlebars template
  const template = Handlebars.compile(processedTemplate);

  // Collect all data records for Handlebars
  const dataRecords: Record<string, unknown>[] = [];
  for await (const record of data) {
    const formattedRecord: Record<string, unknown> = {};
    
    // Process each field according to metadata
    Object.keys(record).forEach(fieldName => {
      const mappedFieldName = resolveFieldName(fieldName, fieldMapping);
      const fieldMetadata = metadata.fields[mappedFieldName];
      
      let value = record[fieldName];
      
      // Apply formatting based on field metadata
      if (fieldMetadata) {
        // Dev pattern override (Fase 3a) — wins over every default rendering:
        // byte-exact LDML output in the request culture, zone conversion
        // only where the pattern declares it.
        if (fieldMetadata.pattern && value !== null && value !== undefined && value !== '') {
          if (classifyExportPattern(fieldMetadata.pattern) === 'numeric') {
            // Dev numeric pattern wins (Fase 3b) — html is the human surface:
            // naked renders in the REQUEST culture, :{raw} pins invariant
            // even here. ¤ resolves per-row from the row's own currency data.
            if (typeof value === 'number') {
              const parsedNum = cachedParseNumeric(fieldMetadata.pattern, mappedFieldName);
              value = renderNumericValue(parsedNum, value, {
                cultureKey: resolveNumericCultureKey(parsedNum, 'html', locale),
                currencyCode: fieldMetadata.currencyField
                  ? (record[fieldMetadata.currencyField] as string | undefined)
                  : undefined,
              });
            }
          } else {
          const parsed = cachedParseLdml(fieldMetadata.pattern, mappedFieldName);
          const rendered = fieldMetadata.type === 'dateonly'
            ? formatPatternCivilValue(value as Date | string, parsed, locale)
            : formatPatternValue(
                value as Date | string,
                parsed,
                locale,
                record as Record<string, unknown>,
                fieldMetadata.timezoneField,
                defaultTimezone,
              );
          if (rendered !== null) value = rendered;
          }
        } else
        switch (fieldMetadata.type) {
          case 'date':
            value = formatHtmlDate(
              value as Date | string,
              locale,
              fieldMetadata.timezoneField ? (record[fieldMetadata.timezoneField] as string) : undefined,
              defaultTimezone,
              false
            );
            break;
          case 'datetime':
            value = formatHtmlDate(
              value as Date | string,
              locale,
              fieldMetadata.timezoneField ? (record[fieldMetadata.timezoneField] as string) : undefined,
              defaultTimezone,
              true
            );
            break;
          case 'number':
            value = formatHtmlNumber(
              value as number,
              locale,
              displayDecimalCap(typeof fieldMetadata.precision === 'number' ? fieldMetadata.precision : undefined)
            );
            break;
          case 'currency': {
            const currencyCode = fieldMetadata.currencyField
              ? (record[fieldMetadata.currencyField] as string)
              : 'EUR';
            value = formatHtmlCurrency(
              value as number,
              locale,
              currencyCode,
              currencyDecimalWidth(currencyCode, typeof fieldMetadata.precision === 'number' ? fieldMetadata.precision : undefined, locale)
            );
            break;
          }
          case 'percentage':
            value = formatHtmlPercentage(
              value as number,
              locale,
              displayDecimalCap(typeof fieldMetadata.precision === 'number' ? fieldMetadata.precision : undefined)
            );
            break;
          case 'boolean':
            // Canonical lowercase true/false — ratified F1-a: never localized.
            // (Naive String(bool) coincides in JS; the explicit form is the
            // cross-language contract — python str(bool) would diverge.)
            if (value !== null && value !== undefined) {
              value = value === true || value === 'true' ? 'true' : 'false';
            }
            break;
          case 'dateonly':
            // Civil calendar date — formatted in fixed UTC so the locale
            // rendering can never shift the day across a zone boundary.
            if (value) {
              value = formatHtmlDate(
                value as Date | string,
                locale,
                'UTC',
                'UTC',
                false
              );
            }
            break;
          default:
            // string or other: keep as is
            break;
        }
      }
      
      formattedRecord[mappedFieldName] = value;
    });
    
    dataRecords.push(formattedRecord);
  }

  // Prepare context for Handlebars
  const context = {
    data: dataRecords,
    ...translations,
  };

  // Generate HTML
  const html = template(context);

  // Appendix columns — the hand-authored document template carries no
  // dynamic-column mechanism, so they render as a supplementary table at
  // the end of the document body (same column-presence contract).
  const finalHtml = appendix_columns && appendix_columns.length > 0
    ? injectHtmlAppendix(html, appendix_columns, dataRecords, translations)
    : html;

  // Write to output stream
  outputStream.write(finalHtml);
  outputStream.end();
}

/**
 * Export data to Excel, CSV, or HTML using template-based approach (streams to HTTP response)
 * @param templatePath - Path to template file (Excel for xlsx/csv, HTML for html)
 * @param outputStream - Output stream for the requested format
 * @param fileType - File type to export ('xlsx', 'csv', or 'html')
 * @param config - Export configuration
 */
export async function exportDataWithTemplateToStream(
  templatePath: string,
  outputStream: NodeJS.WritableStream,
  fileType: 'xlsx' | 'csv' | 'html',
  config: ExportConfig
): Promise<void> {
  const {
    locale,
    defaultTimezone,
    entity,
    translations: userTranslations,
    fieldMapping,
    metadata,
    data,
    appendix_columns,
  } = config;

  // Load base translations from i18n file and merge with user translations
  const baseTranslations = await loadTranslations(locale);
  const translations = { ...baseTranslations, ...userTranslations };

  // Handle HTML export separately
  if (fileType === 'html') {
    await generateHtmlExport(templatePath, outputStream, config);
    return;
  }

  // ----------------------------------------------------
  // PHASE 1: TEMPLATE SCANNING (Fast read) - Excel/CSV only
  // ----------------------------------------------------
  const readerWorkbook = new ExcelJS.Workbook();
  await readerWorkbook.xlsx.readFile(templatePath);
  
  const originalSheet = readerWorkbook.getWorksheet(1);
  if (!originalSheet) {
    throw new Error('Template must have at least one worksheet');
  }

  // Use entity.plural as sheet name
  const targetSheetName = entity.plural
    .replace(/[\\\/?:\[\]*]/g, '') // Remove invalid Excel characters
    .substring(0, 31); // Excel max length

  let dataStartRow = -1;
  const colMapping: Record<number, string> = {};
  const staticRows: Record<number, (string | number | null | undefined)[]> = [];
  const staticRowStyles: Record<number, Record<number, any>> = {};

  // Analyze template structure
  originalSheet.eachRow((row, rowNumber) => {
    let isDataRow = false;
    const rowValues: (string | number | null | undefined)[] = [];
    const rowStyles: Record<number, any> = {};

    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      const val = cell.value?.toString() || '';
      
      // Store cell style from template
      if (cell.style) {
        rowStyles[colNumber] = cell.style;
      }
      
      // 1. Identify vertical loop for data
      if (val.startsWith('{#')) {
        isDataRow = true;
        const fieldName = val.replace('{#', '').replace('}', '');
        colMapping[colNumber] = fieldName;
        rowValues[colNumber] = ''; // Clear tag for final file
      } 
      // 2. Identify scalar translation (e.g., column titles)
      else if (val.startsWith('{?')) {
        const translationKey = val.replace('{?', '').replace('}', '');
        rowValues[colNumber] = resolveTranslation(translationKey, fieldMapping, translations);
      } 
      // 3. Static text or empty cell
      else {
        rowValues[colNumber] = cell.value as string | number | null | undefined;
      }
    });

    if (isDataRow) {
      dataStartRow = rowNumber;
    } else if (dataStartRow === -1) {
      // Store header/logo rows before data
      staticRows[rowNumber] = rowValues;
      staticRowStyles[rowNumber] = rowStyles;
    }
  });

  if (dataStartRow === -1) {
    throw new Error('Invalid template: no vertical loop tag {#field} found');
  }

  // ----------------------------------------------------
  // PHASE 2: STREAMING GENERATION
  // ----------------------------------------------------
  
  if (fileType === 'xlsx') {
    // Load template into regular workbook to preserve styles
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(templatePath);
    
    const sheet = workbook.getWorksheet(1);
    if (!sheet) {
      throw new Error('Template must have at least one worksheet');
    }
    
    // Use entity.plural as sheet name
    const targetSheetName = entity.plural
      .replace(/[\\\/?:\[\]*]/g, '') // Remove invalid Excel characters
      .substring(0, 31); // Excel max length
    sheet.name = targetSheetName;

    // Detect and save table configuration if exists
    let tableConfig: any = null;
    let tableExists = false;
    try {
      const tables = sheet.getTables();
      // getTables returns a tuple [Table, void], so we need to handle it
      const table = Array.isArray(tables) ? tables[0] : tables;
      if (table && typeof table === 'object' && 'name' in table) {
        const tableObj = table as any;
        tableConfig = {
          name: tableObj.name,
          displayName: tableObj.displayName,
          headerRow: tableObj.headerRow,
          style: tableObj.style,
          theme: tableObj.theme,
          showFirstColumn: tableObj.showFirstColumn,
          showLastColumn: tableObj.showLastColumn,
          showRowStripes: tableObj.showRowStripes,
          showColumnStripes: tableObj.showColumnStripes,
        };
        tableExists = true;
        // Remove the table to avoid corruption when inserting rows
        sheet.removeTable(tableObj.name);
      }
    } catch (e) {
      // No table or error reading table config - continue without table
    }

    // Find and replace template tags with data
    let dataStartRow = -1;
    const colMapping: Record<number, string> = {};

    sheet.eachRow((row, rowNumber) => {
      let isDataRow = false;
      
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const val = cell.value?.toString() || '';
        
        // 1. Identify vertical loop for data
        if (val.startsWith('{#')) {
          isDataRow = true;
          const fieldName = val.replace('{#', '').replace('}', '');
          colMapping[colNumber] = fieldName;
          cell.value = ''; // Clear tag
        } 
        // 2. Identify scalar translation (e.g., column titles)
        else if (val.startsWith('{?')) {
          const translationKey = val.replace('{?', '').replace('}', '');
          cell.value = resolveTranslation(translationKey, fieldMapping, translations);
        }
      });

      if (isDataRow) {
        dataStartRow = rowNumber;
      }
    });

    if (dataStartRow === -1) {
      throw new Error('Invalid template: no vertical loop tag {#field} found');
    }

    // Appendix columns — dynamic positions right of the template layout;
    // the data loop iterates colMapping generically, so extending it here
    // is the whole value mechanism. Headers land in the row immediately
    // above the data start row, same position contract as template columns.
    const appendixPositions = applyAppendixColumns(colMapping, appendix_columns);
    if (appendixPositions.length > 0) {
      const headerRowObj = sheet.getRow(dataStartRow - 1);
      for (const pos of appendixPositions) {
        headerRowObj.getCell(pos).value = resolveTranslation(`col_${colMapping[pos]}`, fieldMapping, translations);
      }
    }

    // Build column definitions for table if table exists
    const originalColumnNames: string[] = [];
    const tableColumns = tableExists ? Object.keys(colMapping)
      .map(colNum => parseInt(colNum, 10))
      .sort((a, b) => a - b)
      .map(colNum => {
        const rawName = sheet.getRow(dataStartRow - 1).getCell(colNum).value?.toString() || `Column${colNum}`;
        // Store original name before sanitization
        originalColumnNames.push(rawName);
        // Sanitize column name: replace spaces and invalid characters with underscores
        // const sanitizedName = rawName.replace(/[^a-zA-Z0-9]/g, '_');
        // Use original name directly (test)
        const sanitizedName = rawName;
        return {
          name: sanitizedName,
          filterButton: false,
        };
      }) : [];

    logger.info('Table columns:', { tags: ["export"], error: tableColumns.map(c => c.name) });

    // Stream data and insert rows into worksheet
    let rowCount = dataStartRow; // Start from data row (header is at dataStartRow - 1)
    let firstRecord = true;
    let recordCount = 0;
    
    for await (const record of data) {
      const rowData: (string | number | Date | null)[] = [];
      
      // Sort column numbers to ensure correct order
      const sortedColNumbers = Object.keys(colMapping)
        .map(colNum => parseInt(colNum, 10))
        .sort((a, b) => a - b);
      
      sortedColNumbers.forEach((colNumber, index) => {
        const fieldName = colMapping[colNumber as keyof typeof colMapping];
        const mappedFieldName = resolveFieldName(fieldName, fieldMapping);
        const fieldMetadata = metadata.fields[mappedFieldName];
        
        let value: string | number | Date | null = record[mappedFieldName] as string | number | Date | null;

        if (fieldMetadata) {
          switch (fieldMetadata.type) {
            case 'date':
            case 'datetime':
              if (value) {
                if (fieldMetadata.pattern) {
                  // Dev pattern wins (Fase 3a) — see the streaming twin.
                  const wall = resolveWallComponents(
                    value as Date | string,
                    cachedParseLdml(fieldMetadata.pattern, mappedFieldName),
                    record as Record<string, unknown>,
                    fieldMetadata.timezoneField,
                    defaultTimezone,
                  );
                  if (wall) {
                    value = new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second));
                  }
                } else {
                const timezone = fieldMetadata.timezoneField 
                  ? (record[fieldMetadata.timezoneField] as string)
                  : undefined;
                value = applyTimezone(value as Date | string, timezone, defaultTimezone);
                }
              }
              break;
            case 'dateonly':
              // Civil calendar date — face-value midnight-UTC, never shifted.
              if (value) {
                value = parseCivilDate(value as Date | string);
              }
              break;
          }
        }

        // Use 0-based index for rowData array
        rowData[index] = value !== undefined && value !== null ? value : '';
      });

      let newRow;
      if (firstRecord) {
        // Modify the template row in place for the first record
        newRow = sheet.getRow(dataStartRow);
        newRow.values = rowData;
        firstRecord = false;
      } else {
        // Insert new row for subsequent records
        newRow = sheet.addRow(rowData);
        rowCount++;
      }
      recordCount++;
      
      // Copy styles from template row
      const templateRow = sheet.getRow(dataStartRow);
      templateRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        if (cell.style) {
          const newCell = newRow.getCell(colNumber);
          if (newCell) {
            newCell.style = extJsonParse(extJsonStringify(cell.style));
          }
        }
      });

      // Apply number formats AFTER the style copy (the copy would overwrite
      // numFmt — it is part of the cell style). Same derivation consumption
      // as the file-based path: the streaming writer is the production
      // surface and must render the meta-derived types identically.
      Object.keys(colMapping).forEach(colNum => {
        const colNumber = parseInt(colNum, 10);
        const fieldName = colMapping[colNumber];
        const mappedFieldName = resolveFieldName(fieldName, fieldMapping);
        const cellMetadata = metadata.fields[mappedFieldName];
        if (!cellMetadata) return;
        const cell = newRow.getCell(colNumber);
        switch (cellMetadata.type) {
          case 'date':
          case 'dateonly':
            cell.numFmt = cellMetadata.pattern
              ? ldmlToExcelNumFmt(cachedParseLdml(cellMetadata.pattern, mappedFieldName), locale)
              : getExcelDatePattern(locale);
            break;
          case 'datetime':
            cell.numFmt = cellMetadata.pattern
              ? ldmlToExcelNumFmt(cachedParseLdml(cellMetadata.pattern, mappedFieldName), locale)
              : getExcelDateTimePattern(locale);
            break;
          case 'number':
            cell.numFmt = cellMetadata.pattern
              ? numericToExcelNumFmt(
                  cachedParseNumeric(cellMetadata.pattern, mappedFieldName),
                  resolveNumericCultureKey(cachedParseNumeric(cellMetadata.pattern, mappedFieldName), 'xlsx', locale),
                  undefined,
                )
              : getExcelNumberPattern(displayDecimalCap(typeof cellMetadata.precision === 'number' ? cellMetadata.precision : undefined));
            break;
          case 'currency': {
            const currencyCode = cellMetadata.currencyField
              ? (record[cellMetadata.currencyField] as string)
              : 'EUR';
            cell.numFmt = cellMetadata.pattern
              ? numericToExcelNumFmt(
                  cachedParseNumeric(cellMetadata.pattern, mappedFieldName),
                  resolveNumericCultureKey(cachedParseNumeric(cellMetadata.pattern, mappedFieldName), 'xlsx', locale),
                  currencyCode,
                )
              : getExcelCurrencyPattern(locale, currencyCode, currencyDecimalWidth(currencyCode, typeof cellMetadata.precision === 'number' ? cellMetadata.precision : undefined, locale));
            break;
          }
          case 'percentage':
            cell.numFmt = cellMetadata.pattern
              ? numericToExcelNumFmt(
                  cachedParseNumeric(cellMetadata.pattern, mappedFieldName),
                  resolveNumericCultureKey(cachedParseNumeric(cellMetadata.pattern, mappedFieldName), 'xlsx', locale),
                  undefined,
                )
              : getExcelPercentagePattern(displayDecimalCap(typeof cellMetadata.precision === 'number' ? cellMetadata.precision : undefined));
            break;
        }
      });
    }

    // Calculate the actual last data row
    const actualLastRow = firstRecord ? dataStartRow - 1 : rowCount;

    // Create table after data is inserted with correct ref if table existed in template
    if (tableExists && tableColumns.length > 0 && actualLastRow >= dataStartRow) {
      const maxColNumber = Math.max(...Object.keys(colMapping).map(Number));
      
      // Convert column number to letter (1 = A, 2 = B, etc.)
      const columnNumberToLetter = (num: number): string => {
        let letters = '';
        while (num > 0) {
          const remainder = (num - 1) % 26;
          letters = String.fromCharCode(65 + remainder) + letters;
          num = Math.floor((num - 1) / 26);
        }
        return letters;
      };
      
      const endColumnLetter = columnNumberToLetter(maxColNumber);
      const headerRow = dataStartRow - 1;
      const tableRef = `A${headerRow}:${endColumnLetter}${actualLastRow}`;
      logger.info('Creating table with ref:', { tags: ["export"], error: tableRef });
      
      // Create fake rows array to force ExcelJS to calculate correct table height
      const fakeRows = Array.from({ length: actualLastRow - headerRow }, () => []);
      
      const exportTable = sheet.addTable({
        name: tableConfig.name || 'ExportTable',
        ref: tableRef,
        headerRow: true,
        style: {
          theme: tableConfig.style || 'TableStyleMedium9',
          showRowStripes: tableConfig.showRowStripes !== false,
          showColumnStripes: tableConfig.showColumnStripes || false,
        },
        columns: tableColumns,
        rows: fakeRows,
      });
      
      // Commit to force XML metadata save
      exportTable.commit();
      
      // Restore original column names in header cells for display
      // const headerRowObj = sheet.getRow(headerRow);
      // originalColumnNames.forEach((originalName, index) => {
      //   headerRowObj.getCell(index + 1).value = originalName;
      // });
      // headerRowObj.commit();
    }

    // Write to buffer and then to stream
    const buffer = await workbook.xlsx.writeBuffer();
    outputStream.write(Buffer.from(buffer));
    outputStream.end();
  } else {
    // CSV export — the dialect engine writes through makeCsvWriter (BOM/CRLF/
    // RFC4180 quoting); type serialization is upstream per-cell, raw record.
    const csvWriter = makeCsvWriter(outputStream, config.csv);
    // scan template to get static rows
    const readerWorkbook = new ExcelJS.Workbook();
    await readerWorkbook.xlsx.readFile(templatePath);
    const originalSheet = readerWorkbook.getWorksheet(1);
    if (!originalSheet) {
      throw new Error('Template must have at least one worksheet');
    }

    let dataStartRow = -1;
    const staticRows: Record<number, (string | number | null | undefined)[]> = [];
    const colMapping: Record<number, string> = {};

    originalSheet.eachRow((row, rowNumber) => {
      let isDataRow = false;
      const rowValues: (string | number | null | undefined)[] = [];

      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const val = cell.value?.toString() || '';
        
        if (val.startsWith('{#')) {
          isDataRow = true;
          const fieldName = val.replace('{#', '').replace('}', '');
          colMapping[colNumber] = fieldName;
          rowValues[colNumber] = '';
        } 
        else if (val.startsWith('{?')) {
          const translationKey = val.replace('{?', '').replace('}', '');
          rowValues[colNumber] = resolveTranslation(translationKey, fieldMapping, translations);
        } 
        else {
          rowValues[colNumber] = cell.value as string | number | null | undefined;
        }
      });

      if (isDataRow) {
        dataStartRow = rowNumber;
      } else if (dataStartRow === -1) {
        staticRows[rowNumber] = rowValues;
      }
    });

    if (dataStartRow === -1) {
      throw new Error('Invalid template: no vertical loop tag {#field} found');
    }

    // Appendix columns — same dynamic-position contract as xlsx; headers
    // ride the static row immediately above the data start row.
    const appendixPositions = applyAppendixColumns(colMapping, appendix_columns);
    if (appendixPositions.length > 0) {
      const headerRowValues = staticRows[dataStartRow - 1] ?? [];
      for (const pos of appendixPositions) {
        headerRowValues[pos] = resolveTranslation(`col_${colMapping[pos]}`, fieldMapping, translations);
      }
    }

    // Write static rows to CSV
    for (let i = 1; i < dataStartRow; i++) {
      const rowValues = staticRows[i] || [];
      csvWriter.writeRow(rowValues.slice(1) as (string | number | null)[]);
    }

    // Write data rows to CSV — straight from the RAW record through the
    // canonical serializer. applyTimezone never runs in the csv path: csv
    // carries the instant, wall-clock conversion is xlsx/html rendering.
    for await (const record of data) {
      csvWriter.writeRow(buildCsvDataRow(record as Record<string, unknown>, colMapping, fieldMapping, metadata, locale, defaultTimezone));
    }

    outputStream.end();
  }
}
