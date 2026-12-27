/**
 * pull-stream — the ONE machine-to-machine row channel of the document
 * generation architecture (P8, arch ratificata utente 2026-12-27).
 *
 * Shape: NDJSON over HTTP — every line is one ext-json frame, so wire types
 * (bigint, dates) survive the trip exactly like every other platform payload.
 *
 *   {"frame":"meta", ...}   — FIRST line, always: the export shape the OWNER
 *                             derived (post-FLE column keys in order, labels
 *                             resolved through the owner's own dictionary,
 *                             field metadata, entity labels). Blaise never
 *                             re-derives and never queries the owner's
 *                             dictionaries: the module's translations stay
 *                             inside the module by construction.
 *   {"frame":"row", "data":{...}}  — one per row, unbounded by design
 *   {"frame":"end","rows":N}       — LAST line: the row-count truth
 *
 * The server half (`writeEntityPullStream`) runs INSIDE the owning brick —
 * it consumes the same `service.stream()` contract as list/export and the
 * same derivation as the legacy sync renderer. The client half
 * (`consumeEntityPull`) runs inside Blaise and rebuilds a ready
 * `ExportConfig`: `data` is a lazy async iterator decoding row frames as
 * they arrive — rows are never materialized in memory on either side.
 */

import { extJsonStringify, extJsonParse } from "../json/ext-json.js";
import type { ExportConfig, ExportFieldMetadata, ExportFileType } from "./types.js";
import type { EntityExportQuery, EntityExportConfig } from "../http/entity-export.js";
import { exportFieldMetadata, defaultExportColumns } from "../http/entity-export.js";
import type { EntityMeta } from "@primebrick/core";

export interface PullMetaFrame {
  frame: "meta";
  entity: string;
  file_type: ExportFileType;
  locale: string;
  entity_labels: { singular: string; plural: string };
  translations: Record<string, string>;
  fields: Record<string, ExportFieldMetadata>;
  columns: string[];
  appendix_columns?: string[];
}
export interface PullRowFrame {
  frame: "row";
  data: Record<string, unknown>;
}
export interface PullEndFrame {
  frame: "end";
  rows: number;
}
export type PullFrame = PullMetaFrame | PullRowFrame | PullEndFrame;

function humanize(key: string): string {
  return key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** The owner-side derivation — ONE shape shared with the legacy sync
 *  renderer's semantics: same default column rule, same label resolution
 *  through the injected dictionary, same field metadata, same appendix
 *  census. Everything the renderer needs travels in the meta frame; the
 *  module never exports its dictionary. */
export async function derivePullMetaFrame(
  opts: {
    entityName: string;
    meta: EntityMeta;
    export?: EntityExportConfig;
  },
  query: EntityExportQuery,
): Promise<{ metaFrame: PullMetaFrame; defaultTimezone: string }> {
  const { entityName, meta } = opts;
  const cfg = opts.export ?? {};
  const locale = query.locale || "en-GB";
  const cols = cfg.columns
    ? meta.columns
        .filter((c) => cfg.columns!.includes(c.key))
        .sort((a, b) => cfg.columns!.indexOf(a.key) - cfg.columns!.indexOf(b.key))
    : defaultExportColumns(meta);

  const dict = (await cfg.dictResolver?.(locale).catch(() => null)) ?? {};
  const translations: Record<string, string> = {};
  const fields: Record<string, ExportFieldMetadata> = {};
  for (const c of cols) {
    const derived = exportFieldMetadata(c);
    const devPattern = cfg.formats?.fields?.[c.key]?.pattern;
    fields[c.key] = devPattern !== undefined ? { ...derived, pattern: devPattern } : derived;
    translations[`col_${c.key}`] = dict[c.label_key] ?? humanize(c.key);
  }
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const ens = meta.entities_ns ?? "system";
  const entityLabels = cfg.entityLabels ?? {
    singular: cap(dict[`${ens}.entities.${entityName}.singular`] ?? humanize(entityName)),
    plural: cap(dict[`${ens}.entities.${entityName}.plural`] ?? `${humanize(entityName)}s`),
  };
  const appendix = cols.filter((c) => c.secured === true).map((c) => c.key);

  return {
    metaFrame: {
      frame: "meta",
      entity: entityName,
      file_type: query.file_type,
      locale,
      entity_labels: entityLabels,
      translations,
      fields,
      columns: cols.map((c) => c.key),
      ...(appendix.length > 0 ? { appendix_columns: appendix } : {}),
    },
    defaultTimezone: query.timezone || "Europe/Rome",
  };
}

/** Server half — write the NDJSON pull stream: meta frame, then one row
 *  frame per streamed row, then the end frame. The writable is the raw HTTP
 *  response of the internal door; rows flow as they are produced, never
 *  buffered. */
export async function writeEntityPullStream(
  writable: { write(chunk: string): unknown },
  metaFrame: PullMetaFrame,
  rows: AsyncIterable<Record<string, unknown>>,
): Promise<number> {
  writable.write(extJsonStringify(metaFrame) + "\n");
  let count = 0;
  for await (const row of rows) {
    const frame: PullRowFrame = { frame: "row", data: row };
    writable.write(extJsonStringify(frame) + "\n");
    count += 1;
  }
  const end: PullEndFrame = { frame: "end", rows: count };
  writable.write(extJsonStringify(end) + "\n");
  return count;
}

export interface ConsumedPull {
  meta: PullMetaFrame;
  /** Rebuild the renderer-ready config. `defaultTimezone` is the owner's
   *  wire-level default resolution; callers may override. */
  toConfig: (defaultTimezone?: string) => ExportConfig;
  rows: number | null;
}

/** Client half — decode the pull stream. The meta frame is read EAGERLY
 *  (awaited before return — protocol: first non-empty line, always), so the
 *  caller learns the shape without starting row consumption; row frames
 *  then decode lazily inside the config's `data` iterator. Memory stays
 *  flat regardless of row count, on both sides. */
export async function consumeEntityPull(body: ReadableStream<Uint8Array>): Promise<ConsumedPull> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const readLine = async (): Promise<string | null> => {
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        return line;
      }
      const { done, value } = await reader.read();
      if (done) {
        if (buffer.trim().length === 0) return null;
        const rest = buffer;
        buffer = "";
        return rest;
      }
      buffer += decoder.decode(value, { stream: true });
    }
  };

  let meta: PullMetaFrame | null = null;
  for (;;) {
    const line = await readLine();
    if (line === null) break;
    if (line.trim().length === 0) continue;
    const frame = extJsonParse(line) as PullFrame;
    if (frame.frame !== "meta") {
      throw new Error(`pull-stream: first frame must be meta, got '${frame.frame}' — the door is not honoring the protocol`);
    }
    meta = frame;
    break;
  }
  if (!meta) throw new Error("pull-stream: stream ended without a meta frame");
  const metaFrame = meta;

  let endRows: number | null = null;
  async function* rowIterator(): AsyncIterable<Record<string, unknown>> {
    for (;;) {
      const line = await readLine();
      if (line === null) return;
      if (line.trim().length === 0) continue;
      const frame = extJsonParse(line) as PullFrame;
      if (frame.frame === "row") {
        yield frame.data;
        continue;
      }
      if (frame.frame === "end") {
        endRows = frame.rows;
        return;
      }
      throw new Error("pull-stream: duplicate meta frame — protocol violation");
    }
  }

  const iterator = rowIterator();
  return {
    meta: metaFrame,
    get rows() {
      return endRows;
    },
    toConfig: (defaultTimezone = "Europe/Rome") => {
      const fieldMapping: Record<string, string> = {};
      for (const key of metaFrame.columns) fieldMapping[key] = key;
      return {
        locale: metaFrame.locale,
        defaultTimezone,
        entity: metaFrame.entity_labels,
        translations: metaFrame.translations,
        fieldMapping,
        metadata: { fields: metaFrame.fields },
        data: iterator,
        ...(metaFrame.appendix_columns ? { appendix_columns: metaFrame.appendix_columns } : {}),
      };
    },
  };
}
