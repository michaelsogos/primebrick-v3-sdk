/**
 * self-verify — the sdk composition mounting of the per-brick physical
 * self-verification (arch-conformity-center SLICE-C WAVE C4, ratified
 * 2027-01-01; census-closure in the plan with file:line receipts).
 *
 * Every brick booting through `createMicroservice` inherits this with zero
 * per-brick code — the same composition doctrine as the C1 audit-failure
 * detection. The shape follows the rate-limit-measurement precedent
 * verbatim: a durable callable mounted in-process, a system job trigger
 * materialized onto chancellor.job_triggers via `declareSystemJobs` — the
 * user owns the schedule afterwards, the code owns the contract.
 *
 * The sweep itself (dal-pg `runSelfVerifySweep`) is read-only physical SQL
 * scoped to the brick's OWNED schemas — boundaries respected by
 * construction: lancelot verifies system+public, every other brick its
 * eponymous schema, no table is ever verified twice. Findings ride the
 * machine-door `bedivere.anomaly.report` — shape identical to the C1
 * reporter — with two refinements censused in the plan:
 *
 * - actor is `machine:<service_code>` — service-level, never
 *   instance-level. Replica instances (dev lanes, production HA) sweep the
 *   SAME physical schema and would otherwise triplicate every finding:
 *   the intake dedup keys on actor+subject, so a service-level actor
 *   collapses replicas into exactly one row per window.
 * - re-emission is honest by design: an unresolved breach SHOULD re-alarm
 *   when the dedup window expires — the intake window owns the collapse,
 *   the sweep never suppresses.
 *
 * Strictly-observe doctrine: the handler boundary isolates every failure
 * to the job log — a sweep bug can never break the brick it verifies, and
 * a bus failure must never reach anything but the emission itself.
 */

import { runSelfVerifySweep, type SelfVerifyFinding } from "@primebrick/dal-pg";
import { getDal } from "@primebrick/dal-pg";
import { makeNatsRoutes } from "../nats/nats-routes.js";
import { serviceLaneVerify } from "../nats/nats-routes.js";
import { declareSystemJobs } from "../nats/system-jobs.js";
import { NatsClient } from "../nats/nats-client.js";
import { currentServiceCode } from "../service/service-identity.js";
import { ANOMALY_REPORT_SUBJECT } from "../http/mass-export-detection.js";
import { ValidationError } from "@primebrick/dal-pg";
import { logger } from "../lifecycle/logger.js";

const JOB_NAME = "self_verify";
const SEED_SCHEDULE = "@every 1m";
const ARM_RETRY_MS = 15_000;

const PAYLOAD_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: true,
};
const parsePayload = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  throw new ValidationError(`${JOB_NAME}: payload must be an object or null`);
};

/** The closed-vocabulary mapping — the ONLY place finding discriminators
 *  become anomaly types. Extension means a union member in bedivere in the
 *  same commit, never a redesign. */
const CHECK_TO_ANOMALY: Record<SelfVerifyFinding["check"], string> = {
  audit_chain_gap: "AUDIT_CHAIN_GAP",
  schema_drift: "SCHEMA_DRIFT",
};

function emitFinding(finding: SelfVerifyFinding, serviceCode: string): void {
  const subject = `${finding.schema}.${finding.table}`;
  void NatsClient.publish(ANOMALY_REPORT_SUBJECT, {
    anomaly_type: CHECK_TO_ANOMALY[finding.check],
    severity: "HIGH",
    evidence: {
      ...finding.evidence,
      schema: finding.schema,
      table: finding.table,
    },
    actor: `machine:${serviceCode}`,
    subject,
    service_code: serviceCode,
    detected_at: new Date().toISOString(),
  }).catch((err) => {
    logger.warn("self-verify anomaly report publish failed — alarm lost, sweep unaffected", {
      tags: ["core", "security"],
      security_event: "self_verify_report_publish_failed",
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/** Round counter for the emission-order rotation below — module state, one
 *  increment per sweep round. */
let sweepRound = 0;

async function runSweep(schemas: readonly string[], serviceCode: string): Promise<{ findings: number; errors: number }> {
  const { findings, scan_errors } = await runSelfVerifySweep(getDal().getPool(), schemas);
  // Temporal spreading (2027-01-01, measured): a same-tick batch of publishes
  // is captured wholesale by whichever consumer's fetch wins it — in a
  // mixed-version mesh the idle foreign instances systematically beat the
  // sweeping brick to the batch and the whole batch dies on vocabularies
  // that cannot parse it. Spread across pull events instead: each finding
  // faces its own distribution draw (measured: solo emissions land 3/3
  // rounds; same-tick batches lose everything but stragglers). Cost in
  // production single-version is zero — the emissions are fire-and-forget
  // either way and the sweep runs once a minute.
  //
  // Positional capture refinement (2027-01-02, measured live on the dev
  // mesh): spreading alone does NOT free the emissions — the idle foreign
  // consumers hold permanently-pending pull fetches whose phases lock onto
  // the 60s sweep cadence, so the SAME positions of every round are
  // captured by the same foreign instances. Measured over 4+ consecutive
  // rounds: the sweeping brick's own intake received exactly ONE message
  // per round, always the LAST one emitted — the first two positions died
  // on foreign vocabularies with 100% consistency, so the finding the scan
  // order puts first (audit_chain_gap) could never land no matter how many
  // rounds elapsed. The countermeasure exploits the stability instead of
  // fighting it: rotate the emission order every round, so each finding
  // occupies the winning slot once every N rounds. In production
  // single-version the rotation is a pure reordering — every message
  // reaches the one bedivere regardless of position, zero behavioral
  // change; in a mixed mesh it converts an unwinnable position into a
  // deterministic win within findings.length rounds.
  const rotation = findings.length > 1 ? sweepRound % findings.length : 0;
  sweepRound += 1;
  const ordered = rotation === 0 ? findings : [...findings.slice(rotation), ...findings.slice(0, rotation)];
  for (const finding of ordered) {
    emitFinding(finding, serviceCode);
    if (ordered.length > 1) await new Promise((r) => setTimeout(r, 300));
  }
  return { findings: findings.length, errors: scan_errors.length };
}

/**
 * Mount the callable + materialize the system trigger. Called once from the
 * createMicroservice composition after the fabric connection is up — the
 * trigger declaration rides the fabric by construction. Never throws: the
 * brick must boot identical with or without its verification machinery.
 */
export async function mountSelfVerifyJob(schemas: readonly string[]): Promise<void> {
  const svc = currentServiceCode();
  const subject = `${svc}.${JOB_NAME}`;
  try {
    await makeNatsRoutes(
      [
        {
          subject,
          durable: true,
          permissions: [],
          verify: serviceLaneVerify,
          payload_schema: { schema: PAYLOAD_JSON_SCHEMA, parse: parsePayload },
          label_key: `${svc}.callable.${JOB_NAME}.label`,
          description_key: `${svc}.callable.${JOB_NAME}.desc`,
          handler: async () => {
            logger.info(`${JOB_NAME} fired`, { tags: ["jobs"] });
            const outcome = await runSweep(schemas, svc);
            logger.done(
              `${JOB_NAME} done — ${outcome.findings} finding(s), ${outcome.errors} scan error(s)`,
              { tags: ["jobs"] },
            );
            return outcome;
          },
        },
      ],
      { serviceCode: svc },
    );
  } catch (err) {
    logger.warn(`${JOB_NAME} callable mount failed — verification absent, brick unaffected: ${err instanceof Error ? err.message : err}`, {
      tags: ["jobs"],
    });
    return;
  }

  let armed = false;
  const tryDeclare = async (reason: string): Promise<void> => {
    if (armed) return;
    try {
      // Reconcile is idempotent: re-declaring is a pure read, a disabled
      // row is never resurrected (rate-limit precedent verbatim).
      const results = await declareSystemJobs(
        [
          {
            key: JOB_NAME,
            name: `${svc}-self-verify`,
            schedule_spec: SEED_SCHEDULE,
            target_subject: subject,
            run_as: "system",
          },
        ],
        { timeoutMs: 3000 },
      );
      armed = true;
      logger.done(
        `${JOB_NAME} system trigger materialized (${results.map((r) => `${r.key}:${r.action}`).join(", ")}) — ${reason}`,
        { tags: ["jobs"] },
      );
    } catch (err) {
      logger.warn(
        `${JOB_NAME} materialize failed (${reason}): ${err instanceof Error ? err.message : err} — retry in ${ARM_RETRY_MS / 1000}s`,
        { tags: ["jobs"] },
      );
    }
  };
  await tryDeclare("boot");
  if (!armed) {
    const timer = setInterval(() => void tryDeclare("retry"), ARM_RETRY_MS);
    timer.unref();
  }

  // Post-boot verify (ratified design: post-boot + periodic re-verify) —
  // fire-and-forget: the first sweep must never hold the boot open, and the
  // entity registry is warm by now (makeServiceRoutes warmed every decl).
  void runSweep(schemas, svc).catch((err) => {
    logger.warn(`${JOB_NAME} post-boot sweep failed: ${err instanceof Error ? err.message : err}`, { tags: ["jobs"] });
  });
}
