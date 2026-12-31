/**
 * Boot-time migration step (createMicroservice step 2.5).
 *
 * Runs AFTER initDal (pool must exist) and BEFORE ConfigLoader/every other
 * table read — the owning service patches its own schema before anything
 * trusts the catalog. Mode comes from `<schema>.config_entries`
 * (key `db_migration.mode`), read by the engine itself — never from env.
 *
 * On critical failure the service keeps booting in DEGRADED mode: it
 * registers, heartbeats `db_migration.ok=false` (BE → `migration_failed`),
 * mounts ONLY the admin remediation routes and 503s everything else.
 *
 * Dependency direction: the SDK cannot import @primebrick/dal-pg — the
 * service injects it via `engine` (structural port, satisfied by the
 * dal-pg migrations exports: `engine: dalMigrations` where
 * `import * as dalMigrations from "@primebrick/dal-pg"`).
 */

import { logger } from "../lifecycle/logger.js";

/** Structural mirror of dal-pg's MigrationRunResult — no dal import. */
export interface MigrationRunResultLike {
  mode: string;
  degraded: boolean;
  applied: string[];
  failed: { patch_name: string; error: string }[];
  pendingReview: string[];
  skipped: string[];
  securityEvents: string[];
}

export interface MigrationEngineOptsLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- port boundary: the concrete pool type lives in dal-pg, which the SDK must not import
  pool: any;
  schema: string;
  patchesDir: string;
  dbMetaDir?: string;
  allowedTrust?: readonly ("release" | "dev")[];
  approvedReviews?: readonly string[];
  actor?: string;
  lockWaitMs?: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- LoggerPort lives in dal-pg
  logger?: any;
}

/**
 * Structural port satisfied by `@primebrick/dal-pg` migrations exports
 * (`import * as dalMigrations from "@primebrick/dal-pg"` → `engine: dalMigrations`).
 * Params are `any` at the boundary: strictFunctionTypes contravariance would
 * otherwise reject the dal signatures, and the concrete types cannot be
 * named here anyway (SDK must not import dal-pg).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- port boundary: dal-pg pool/registry/diff types cannot be named in SDK, and `any` bivariance is required under strictFunctionTypes */
export interface DbMigrationEnginePort {
  runMigrations(opts: MigrationEngineOptsLike): Promise<MigrationRunResultLike>;
  registryStatus(pool: any, schema: string): Promise<unknown[]>;
  retryFailedPatches(pool: any, schema: string, actor?: string): Promise<number>;
  approvePendingReview(
    pool: any,
    schema: string,
    patchName: string,
    actor: string,
    note?: string,
  ): Promise<boolean>;
  resolveManually(
    pool: any,
    schema: string,
    patchName: string,
    actor: string,
    note: string,
  ): Promise<boolean>;
  checkDrift(registry: readonly any[], db: any): Promise<any>;
  isDriftClean(diff: any): boolean;
  /** Boot schema-domain guard — dal-pg `assertEntitySchemaDomain`. Throws on violations. */
  assertEntitySchemaDomain?(entities: readonly unknown[], schemas: readonly string[]): void;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface DbMigrationBootOptions {
  /** dal-pg migrations surface — `import * as m from "@primebrick/dal-pg"` satisfies this. */
  engine: DbMigrationEnginePort;
  /** Live pg pool — evaluated lazily right after `getDal()` ran. */
  pool: () => unknown;
  /**
   * Owned schema list — the full domain, `[0]` = primary. Injected by
   * createMicroservice from the service's declared `schemas` option —
   * services never declare it on `dbPatches` (single source).
   */
  schemas: () => readonly string[];
  /** Registry-owning schema — defaults to `schemas()[0]` (the primary). */
  schema?: () => string;
  /** Directory containing the .sql patch files (usually `<svc>/db-meta/patches`). */
  patchesDir: string;
  /** db-meta dir with MANIFEST.json + keys.json — defaults to dirname(patchesDir). */
  dbMetaDir?: string;
  /** Manifest signature trust levels accepted by this deploy. Default ["release"]. */
  allowedTrust?: readonly ("release" | "dev")[];
  /** Entity registry of this service — enables the post-apply drift check. */
  entityRegistry?: readonly unknown[];
}

/**
 * What a service declares as `createMicroservice({ dbPatches })` — the
 * resolved boot options MINUS the schema fields: `schemas` is injected
 * from the top-level `schemas` option (single source — the service cannot
 * declare a divergent list) and `schema` defaults to the primary.
 */
export type ServiceDbMigrationOptions = Omit<DbMigrationBootOptions, "schemas" | "schema"> & {
  schema?: () => string;
};

export interface MigrationBootState {
  /** null when migrations never ran (option not set). */
  result: MigrationRunResultLike | null;
  /** Boot-time mode actually used. */
  degraded: boolean;
  /** Monotonic flag the heartbeat/health surface reads live. */
  lastError: string | null;
  appliedCount: number;
}

/**
 * Shared remediation core: re-runs the engine and rewrites `state` live —
 * the single mutation point every unlatch path (admin routes, heartbeat
 * auto-recovery) funnels through. `degraded` is the monotonic flag the
 * 503 gate and the heartbeat health check read per-request.
 */
export async function rerunMigrations(
  opts: DbMigrationBootOptions,
  state: MigrationBootState,
  actor: string,
): Promise<MigrationRunResultLike> {
  const result = await opts.engine.runMigrations({
    pool: opts.pool(),
    schema: opts.schema?.() ?? opts.schemas()[0]!,
    patchesDir: opts.patchesDir,
    dbMetaDir: opts.dbMetaDir,
    allowedTrust: opts.allowedTrust ?? ["release"],
    actor,
    logger,
  });
  state.result = result;
  state.appliedCount = result.applied.length;
  state.degraded = result.degraded;
  state.lastError = result.failed[0]?.error ?? null;
  return result;
}

/**
 * Run-once deferred init (onReady + post-onReady boot steps). Promise-
 * memoized: concurrent unlatch paths share one in-flight init; a failure
 * clears the memo so the next caller retries; success latches permanently.
 */
export function makeRunOnceInit(init: () => Promise<void>): () => Promise<void> {
  let completed = false;
  let inFlight: Promise<void> | undefined;
  return () => {
    if (completed) return Promise.resolve();
    inFlight ??= (async () => {
      try {
        await init();
        completed = true;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };
}

export async function runDbMigrationStep(
  opts: DbMigrationBootOptions,
): Promise<MigrationBootState> {
  const state: MigrationBootState = {
    result: null,
    degraded: false,
    lastError: null,
    appliedCount: 0,
  };
  const pool = opts.pool();
  const schemas = opts.schemas();
  const schema = opts.schema?.() ?? schemas[0]!;

  // Schema-domain guard BEFORE any migration/drift work: every registered
  // entity must resolve inside the declared schema list — a cross-schema
  // entity is a code bug, so it crashes the boot (outside try: never
  // degraded-swallowed).
  if (opts.entityRegistry && opts.engine.assertEntitySchemaDomain) {
    opts.engine.assertEntitySchemaDomain(opts.entityRegistry, schemas);
  }

  try {
    const result = await opts.engine.runMigrations({
      pool,
      schema,
      patchesDir: opts.patchesDir,
      dbMetaDir: opts.dbMetaDir,
      allowedTrust: opts.allowedTrust ?? ["release"],
      actor: `boot:${process.pid}`,
      logger,
    });
    state.result = result;
    state.appliedCount = result.applied.length;
    state.degraded = result.degraded;

    if (result.degraded) {
      // Same mutation contract as rerunMigrations: the heartbeat health
      // payload reads lastError live — without it the boot-degraded state
      // reports the generic fallback instead of the real patch error.
      state.lastError = result.failed[0]?.error ?? null;
      logger.error(
        `db-migration: CRITICAL patch failure — service boots degraded, domain routes will 503 until an admin remediates`,
        {
          tags: ["db-migration"],
          error: result.failed.map((f) => `${f.patch_name}: ${f.error}`).join(" | "),
        },
      );
      return state;
    }

    // Post-apply drift verification — visible, never silently ignored.
    if (opts.entityRegistry && opts.entityRegistry.length > 0) {
      const drift = await opts.engine.checkDrift(opts.entityRegistry, pool);
      if (!opts.engine.isDriftClean(drift)) {
        logger.warn("db-migration: post-apply drift remains (see diff)", {
          tags: ["db-migration"],
          drift,
        });
      } else {
        logger.done("db-migration: post-apply drift check clean", { tags: ["db-migration"] });
      }
    }
    return state;
  } catch (error) {
    // Engine throws on security gate failures and lock contention — boot
    // continues degraded so the admin surface can remediate.
    state.degraded = true;
    state.lastError = error instanceof Error ? error.message : String(error);
    logger.error(`db-migration: engine aborted — degraded boot (${state.lastError})`, {
      tags: ["db-migration"],
      error,
    });
    return state;
  }
}
