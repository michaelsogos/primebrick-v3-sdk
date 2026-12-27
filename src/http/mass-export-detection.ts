/**
 * mass-export-detection — the first real-time detector of the security
 * lane (arch-security-detection-alerting-breach-response, design ratified
 * R-D10 2026-12-23): the export chokepoint counts rows WHILE THEY FLOW —
 * zero cost, the loop already iterates them — and when a completed export
 * exceeds the installation threshold it reports a MASS_EXPORT anomaly to
 * bedivere through the `bedivere.anomaly.report` machine door.
 *
 * Ratified invariants — never weakened:
 *  - NEVER blocks: the export always completes, observability is the answer
 *    ("IL TETTO DI RIGHE ASSOLUTAMENTE NO" — verbatim user ratification).
 *    Detection adds zero failure modes to the export path: every detection
 *    error is caught and logged, never thrown into the stream.
 *  - Completion semantics (ratified example: "export customer completato:
 *    2.431 righe, utente X, 42 secondi"): the report fires when the stream
 *    completes with the FINAL row count — truthful evidence, never a guess.
 *  - Threshold is config-governed: `security_mass_export_threshold` in
 *    system.config_entries, BE/lancelot-owned, distributed via the
 *    SharedConfig plane (same shape as rate-limit budgets) — hot-reloaded
 *    by createMicroservice's config.changed subscription. Absent/invalid
 *    config disables detection with a structured security_event — visible
 *    degradation, never a silent skip, never a hardcoded fallback.
 *  - Evidence is a dimensional non-PII snapshot: counts, file_type,
 *    duration, filter FIELD NAMES (never values — a value can be PII).
 *
 * The wire contract (`MassExportAnomalyReport`) is the publisher side of
 * the bedivere machine door; bedivere mirrors it with its zod payload
 * schema (the SDK stays zod-free by doctrine).
 */

import { logger } from "../lifecycle/logger.js";
import { NatsClient } from "../nats/nats-client.js";
import { getSharedConfig } from "../config/shared-config.js";
import { currentServiceCode } from "../service/service-identity.js";

/** Machine-door subject — bedivere owns the anomaly plane; services only
 *  ever publish, never write cross-schema (ratified design R-D10). */
export const ANOMALY_REPORT_SUBJECT = "bedivere.anomaly.report";

export type AnomalySeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

/** Publisher-side wire contract of `bedivere.anomaly.report`. */
export interface MassExportAnomalyReport {
  anomaly_type: "MASS_EXPORT";
  severity: AnomalySeverity;
  evidence: {
    entity: string;
    rows_exported: number;
    file_type: string;
    duration_ms: number;
    /** Filter field NAMES only — values are potential PII and never ride
     *  the evidence plane. */
    filter_keys: string[];
    /** The threshold the detection evaluated against — tuning context for
     *  the operator reading the alarm. */
    threshold: number;
  };
  actor: string | null;
  ip: string | null;
  /** The targeted resource — for mass-export the exported entity. */
  subject: string;
  service_code: string;
  /** ISO instant of the detection fact (stream completion). */
  detected_at: string;
}

/** Detection context assembled at the composition root (the entity export
 *  route): dimensions the request boundary owns and the stream never sees. */
export interface MassExportDetectionContext {
  entityName: string;
  fileType: string;
  actor: string | null;
  ip: string | null;
  filterKeys: string[];
}

/**
 * Extract filter field NAMES from a bracket-parsed export/list query —
 * dimensional evidence for the report. Values are never touched: a filter
 * value can carry PII and the evidence plane is non-PII by ratified design.
 */
export function filterKeysOf(query: Record<string, unknown>): string[] {
  const filters = query.filters;
  if (!Array.isArray(filters)) return [];
  const keys: string[] = [];
  for (const f of filters) {
    const field = (f as { field?: unknown })?.field;
    if (typeof field === "string" && field.length > 0) keys.push(field);
  }
  return keys;
}

let warnedMissingConfig = false;

/**
 * Resolve the live threshold from the SharedConfig plane. `undefined` when
 * the installation carries no row (or the serving gateway is too old to
 * distribute it) — detection stays off and the fact is visible exactly once
 * per process, same fail-open-visible doctrine as rate-limit config.
 */
export function massExportThreshold(): number | undefined {
  const raw = getSharedConfig().security_mass_export_threshold;
  // ext-json wire truth (ratified 2026-12-24 boundary doctrine): integers
  // crossing the fabric arrive as bigint — the SharedConfig plane is such a
  // boundary. Convert with Number() at the boundary, never compare raw.
  const value = typeof raw === "bigint" ? Number(raw) : raw;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (!warnedMissingConfig) {
    warnedMissingConfig = true;
    logger.warn("security mass-export threshold unavailable — detection inactive", {
      security_event: "mass_export_config_unavailable",
    });
  }
  return undefined;
}

/**
 * Fire-and-forget publish of the anomaly report. NEVER throws, NEVER blocks
 * the export path meaningfully: the publish is detached after stream
 * completion and any failure lands in a structured security_event — the
 * export itself is already in the user's hands, as ratified.
 */
export function reportMassExport(
  rowsExported: number,
  durationMs: number,
  threshold: number,
  ctx: MassExportDetectionContext,
): void {
  const report: MassExportAnomalyReport = {
    anomaly_type: "MASS_EXPORT",
    severity: "MEDIUM",
    evidence: {
      entity: ctx.entityName,
      rows_exported: rowsExported,
      file_type: ctx.fileType,
      duration_ms: Math.round(durationMs),
      filter_keys: ctx.filterKeys,
      threshold,
    },
    actor: ctx.actor,
    ip: ctx.ip,
    subject: ctx.entityName,
    service_code: currentServiceCode(),
    detected_at: new Date().toISOString(),
  };
  void NatsClient.publish(ANOMALY_REPORT_SUBJECT, report).catch((err) => {
    logger.warn("mass-export anomaly report publish failed — alarm lost, export unaffected", {
      security_event: "mass_export_report_publish_failed",
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Wrap the export row stream with transparent counting. The wrapper is a
 * pull-based async generator — backpressure identical to the naked stream,
 * zero buffering, zero copies. When the inner stream COMPLETES normally the
 * wrapper evaluates the threshold and fires the report; abandonment
 * (client disconnect) and errors produce no report — completion semantics
 * as ratified. Detection can never break the export: the evaluation is
 * wrapped in its own try/catch so even a detector bug leaves the stream
 * byte-identical.
 */
export function withMassExportDetection(
  inner: AsyncIterable<Record<string, unknown>>,
  ctx: MassExportDetectionContext,
): AsyncIterable<Record<string, unknown>> {
  const threshold = massExportThreshold();
  if (threshold === undefined) return inner;

  async function* counted(): AsyncIterable<Record<string, unknown>> {
    const startedAt = Date.now();
    let rows = 0;
    for await (const row of inner) {
      rows += 1;
      yield row;
    }
    // Completion — strictly above threshold fires ("superiore a 250").
    if (rows > threshold!) {
      try {
        reportMassExport(rows, Date.now() - startedAt, threshold!, ctx);
      } catch (err) {
        logger.warn("mass-export detection evaluation failed — export unaffected", {
          security_event: "mass_export_detection_failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return counted();
}
