/**
 * Microservice bootstrap builder — eliminates ~140 lines of boilerplate
 * that every Primebrick microservice must replicate in `src/index.ts`.
 *
 * The SDK is DB-agnostic (zero deps on DB drivers), so DAL init is injected
 * via a callback. All service-specific adapters (config repository, auth config
 * port, API key port, health check port) are provided by the consumer as
 * factories that receive context as it is built.
 *
 * Orchestration order (strict — each step depends on the previous):
 *   1. ENV validation (requireEnv)
 *   2. DAL init (consumer callback — creates pg.Pool)
 *   3. ConfigLoader (reads config table via ConfigRepositoryPort)
 *   4. Auth config (initAuthConfig + loadAuthConfig via AuthConfigPort)
 *   5. Auth dependency wiring (consumer setters)
 *   6. NATS connection (URL from config table)
 *   7. ServiceRegistrar (register + heartbeat via NATS)
 *   8. HTTP server (createHttpServer + HealthCheck)
 *   9. GracefulShutdown (cleanup: registrar, NATS, DAL, HTTP)
 *  10. onReady callback (consumer business logic — NATS subscriptions, etc.)
 *
 * @example
 * ```typescript
 * import "dotenv/config";
 * import "reflect-metadata";
 * import { createMicroservice } from "@primebrick/sdk";
 * import { initDal, getDal } from "./db/dal.js";
 * import { ConfigRepositoryAdapter, HealthCheckAdapter } from "./adapters/index.js";
 * import { MyAuthConfigPort, MyApiKeyPort } from "./adapters/auth-ports-adapter.js";
 * import { compositeRouteHandler } from "./server/composite-route.js";
 *
 * const ctx = await createMicroservice({
 *   serviceName: "my-service",
 *   serviceDescription: "My microservice",
 *   icon: "mail",
 *   iconType: "icon",
 *   envSchema: {
 *     DATABASE_URL: { required: true, description: "PostgreSQL connection string" },
 *     DB_SCHEMA: { required: false, default: "my_service", description: "Database schema" },
 *     DATABASE_URL: { required: true, description: "PostgreSQL connection string" },
 *     DB_SCHEMA: { required: false, default: "my_service", description: "Database schema" },
 *   },
 *   },
 *   initDal,
 *   configRepositoryAdapter: () => new ConfigRepositoryAdapter(),
 *   authConfigPort: (configLoader) => new MyAuthConfigPort(configLoader),
 *   apiKeyPort: () => new CachingApiKeyPort(new NatsApiKeyPort(3000), () => getSdkCachePort()),
 *   healthCheckPort: () => new HealthCheckAdapter(getDal().getPool()),
 *   routeHandler: compositeRouteHandler,
 *   endpoints: { webhook: "/webhook" },
 *   authDependencySetters: [(cfg, apiKeyPort) => { /* wire auth *\/ }],
 *   onReady: async (ctx) => { /* subscribe to NATS, etc. *\/ },
 * });
 * ```
 */

import { logger } from "../lifecycle/logger.js";
import { SecretVaultReader, MESSAGE_KEY_MATERIAL_REF, VAULT_SUBJECTS, type SqlPoolPort } from "../secrets/secret-vault.js";
import { bootVaultSecrets, type VaultSecretDeclaration } from "./vault-boot.js";
import { RedisMeshRootStore } from "../kms/redis-mesh-root-store.js";
import { syncMeshFromInfra, anchorExistsPg, maxAnchorGenerationPg } from "../kms/mesh-client-sync.js";
import { getRedisClient } from "../cache/redis-client.js";
import { MessageKeyProvider, setMessageKeyProvider } from "../nats/message-key-provider.js";
import type { IncomingMessage, ServerResponse, Server } from "node:http";
import { fileExists } from "../fs-bun/fs-bun.js";
import { joinPath } from "../path/path-utils.js";
import { composeRouteHandlers, type RouteHandler } from "../http/rpc-router.js";
import { mergeBuiltinNav, builtinNavContributions } from "../http/builtin-entities.js";
import { deriveEntityNav, potUnassignedNavLeaves } from "../http/derive-entity-nav.js";
import { entityEventPayloadSchema } from "../nats/entity-events.js";
import type { EntityRouteDecl } from "../http/service-routes.js";
import type { FieldsecurityDeclaration } from "../service/fieldsecurity-declaration.js";
import { docsPackRouteHandler } from "../docs-pack/serve-docs-pack.js";
import { readBrickManifest, startEnrollmentLoop } from "../brick/runtime-identity.js";
import { docsPackStale, emitServiceDocs } from "../docs-gen/emit.js";
import { setAuditFailureReporter } from "@primebrick/dal-pg";
import { ANOMALY_REPORT_SUBJECT } from "../http/mass-export-detection.js";
import { currentServiceCode } from "../service/service-identity.js";
import {
  ConfigLoader,
  ServiceRegistrar,
  GracefulShutdown,
  NatsClient,
  createHttpServer,
  resolveHttpBindHost,
  HealthCheck,
  requireEnv,
  assertDbEnv,
  assertValidSchemaList,
  type DbEnv,
  initAuthConfig,
  invalidateAuthConfig,
  loadAuthConfig,
  getAuthConfig,
  type EnvSchema,
  type ConfigRepositoryPort,
  type AuthConfigPort,
  type ApiKeyPort,
  type HealthCheckPort,
  type HealthCheckResult,
  type AuthConfig,
  type HealthCheckFn,
  installConsoleBridge,
  initTelemetry,
  restartTelemetry,
  shutdownTelemetry,
  flushLogsSync,
  setLogOptions,
  fetchSharedConfig,
  subscribeConfigChanged,
  setSharedConfig,
  getSharedConfig,
  initCacheFromSharedConfig,
  setSdkCachePort,
  configureInternalClient,
  detectPackageIdentity,
  resolveServiceCode,
  setCurrentServiceCode,
  buildUserAgent,
  logModuleStartup,
  isFactoryRouteHandler,
  brandRouteHandler,
} from "../index.js";
import type { TelemetryConfig } from "../telemetry/otel.js";
import type { ModuleNavDeclaration, ModuleEventsDecl } from "@primebrick/core";
import type { TelemetrySharedConfig } from "../config/shared-config.js";
import {
  runDbMigrationStep,
  rerunMigrations,
  makeRunOnceInit,
  type DbMigrationBootOptions,
  type ServiceDbMigrationOptions,
  type MigrationBootState,
} from "./db-migration-step.js";
import { makeDbMigrationRouteHandler, MIGRATION_ROUTE_PREFIX } from "../http/migration-routes.js";
import { snapshotCallables } from "../nats/callable-registry.js";
import {
  mountPartitionMaintenanceJob,
  type PartitionMaintenanceJob,
} from "./partition-maintenance-job.js";
import {
  mountSequenceReviveJob,
  type SequenceReviveJob,
} from "./sequence-revive-job.js";
import { mountSelfVerifyJob } from "./self-verify.js";
import { readLicensingSummary } from "../service/licensing-summary.js";
import { effectiveModuleCode } from "../service/nav-declaration.js";

// ─── Options ───────────────────────────────────────────────────────────────

export interface MicroserviceOptions {
  /** Service name for logging and health endpoint (e.g. "emailsender"). */
  serviceName: string;
  /**
   * Owned PG schema list — declaration order, `[0]` = the primary/owned
   * schema. This is the service's schema identity AS CODE (typically the
   * service's `OWNED_SCHEMAS` const): it feeds the service_registry
   * ownership claim, the entity schema-domain assert, and the migration
   * boot step. It is deliberately NOT env-configurable — a mutated schema
   * silently bifurcates the database.
   */
  schemas: readonly string[];
  /** Vault secrets the service consumes (arch-vault-kms — custody migration
   *  M10). Drives just-in-time migration out of the service's own
   *  config_entries (plaintext is erased after sealing) and fail-closed
   *  boot enforcement: a missing required secret kills the boot. Services
   *  read values at runtime via getVaultSecrets().require(key) — never via
   *  ConfigLoader, never via env. */
  vaultSecrets?: readonly VaultSecretDeclaration[];
  /** Human-readable name shown in service registry (e.g. "Email Sender"). */
  serviceDisplayName?: string;
  /** Service description for service registry. */
  serviceDescription?: string;
  /** Icon name for service registry (e.g. "mail"). */
  icon?: string;
  /** Icon type for service registry. */
  iconType?: "url" | "base64" | "icon";
  /** Whether the service is behind a scaler (default false). */
  isBehindScaler?: boolean;
  /** Service version — if omitted, reads from package.json in CWD. */
  serviceVersion?: string;

  /** Environment variable schema — validated via requireEnv. */
  envSchema: EnvSchema;

  /**
   * DAL init callback — called first, before everything else.
   * The SDK is DB-agnostic so the consumer provides this.
   * Typically reads DATABASE_URL / DB_SCHEMA from env and calls getDal().
   */
  initDal: () => void | Promise<void>;

  /**
   * Optional DB startup banner — called right after `initDal`, rendered
   * via `logModuleStartup` (`PostgreSQL 18.4 connected (url)`). Keeps the
   * SDK DB-agnostic: the service supplies a probe, e.g.
   * `dbBanner: () => pgServerBanner(getDal().getPool(), process.env.DATABASE_URL!)`.
   */
  dbBanner?: () => Promise<{ name: string; version?: string | null; url: string }>;

  /**
   * DAL close callback — called during graceful shutdown.
   * The SDK is DB-agnostic so the consumer provides this.
   * Typically `async () => { await getDal().close(); }`.
   */
  dalClose: () => Promise<void>;

  /**
   * Lazy accessor for the consumer-owned pg pool — REQUIRED, enforced by
   * construction: the fabric message-key provider reads vault material
   * through direct DAL (never NATS), so every microservice must expose
   * its pool. Typically `() => getDal().getPool()`. Lazy because initDal
   * has not run yet when the options object is built.
   */
  dalPool: () => SqlPoolPort;

  /**
   * Factory for ConfigRepositoryPort — called after initDal.
   * Reads config rows from the microservice's config table.
   */
  configRepositoryAdapter: () => ConfigRepositoryPort;

  /**
   * Factory for AuthConfigPort — called after ConfigLoader is created.
   * Receives the ConfigLoader so it can read auth-related config keys.
   */
  authConfigPort: (configLoader: ConfigLoader) => AuthConfigPort;

  /**
   * Factory for ApiKeyPort — called after auth config is loaded.
   * Optional — only needed if the microservice uses API key auth (e.g. webhooks).
   * Standard wiring: `new CachingApiKeyPort(new NatsApiKeyPort(3000), () => getSdkCachePort())`
   * — microservices NEVER read `public.api_keys` directly; resolution goes
   * through the governed BE route `auth.apikey.byHash`. The factory runs
   * before the SDK cache port is set, so pass `getSdkCachePort` lazily.
   */
  apiKeyPort?: () => ApiKeyPort;

  /**
   * Factory for HealthCheckPort — called after initDal.
   * Adapts the DB pool to the SDK's HealthCheckPort interface.
   */
  healthCheckPort: () => HealthCheckPort;

  /**
   * Custom route handler — MUST be produced by an approved factory
   * (`makeRpcRouter`, `makeOpenApiHandler`, `composeRouteHandlers`).
   * Arbitrary handlers are rejected at startup: the middleware chain
   * (auth → RBAC → validation → RFC 7807) is not optional.
   * If omitted, only the /health endpoint is served.
   */
  routeHandler?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;

  /**
   * Override the docs-pack dir served/declared by this service.
   * Default: `<service cwd>/dist/docs-pack` — produced by `buildDocsPack`
   * in the service's build script.
   */
  docsPackDir?: string;

  /**
   * Paths exempt from the client-identity gate — only for services with a
   * genuinely public surface (e.g. the webhook ingress, whose callers are
   * external providers). Everything else is gated by default.
   */
  identityExemptPaths?: RegExp[];
  /**
   * Internal provenance mode — defaults to "enforce" (internal-only services).
   * The BE edge passes "verify-if-present": browser traffic is unsigned by
   * nature, but cleartext identity injection is rejected and signed internal
   * traffic is verified. Never set "off" outside tests.
   */
  internalProvenance?: "enforce" | "verify-if-present" | "off";

  /**
   * Auth dependency setters — called after auth config is loaded.
   * Each setter receives (authConfig, apiKeyPort?) and typically wires
   * auth dependencies into route handlers (e.g. setAuthDependencies(cfg, apiKeyPort)).
   */
  authDependencySetters?: Array<(cfg: AuthConfig, apiKeyPort?: ApiKeyPort) => void>;

  /**
   * Service-specific endpoints (relative paths, e.g. { webhook: "/webhook" }).
   * The health endpoint is added automatically.
   * Full URLs are built as `${baseUrl}${path}` for the service registry.
   */
  endpoints?: Record<string, string>;

  /**
   * Module navigation self-declaration — the wiring that lets THIS module
   * own its FE pages. Persisted verbatim in `service_registry.endpoints.nav`
   * via `service.register`; the BE merges it into `/modules/:code/meta`,
   * `/modules` (route_prefixes) and the routes census. Declaring pages
   * inside another module's static nav registry is the anti-pattern this
   * replaces: each module presents its own nav.
   *
   * `route_prefixes` resolve the active module (longest match wins — a
   * page under a shared prefix like `/system/jobs` belongs to THIS module,
   * not to the module owning `/system`). `component_url` route fields are
   * self-described by the service (e.g. `/svc/<code>/api/v1/module-assets/…`).
   */
  nav?: ModuleNavDeclaration;

  /**
   * Module emitted-event self-declaration — `events.emits` lists the NATS
   * subjects THIS service publishes as domain events (wildcards allowed).
   * Persisted verbatim in `service_registry.endpoints.events`, served on
   * `/modules` — the decoupled vocabulary subject-pickers (job rules,
   * triggers) resolve options from. Subscriptions stay internal and are
   * never declared.
   */
  events?: ModuleEventsDecl;

  /**
   * ROOT LEVEL this module is part of (`service_registry.part_of`) —
   * 'system' for platform services, 'crm' for the CRM domain, … Combined
   * with the service code it derives the module's FE route prefix
   * `/{part_of}/{code}`; the BE rejects registration whose declared
   * route_prefixes/nav/routes live outside it. No default — a module
   * states its level explicitly.
   */
  partOf: string;

  /**
   * DEFAULT-MODULE claim for the module's root level — `true` declares
   * this service as the landing module of `partOf` (app select → this
   * module → its nav[0].href). At most one holder per root: the BE keeps
   * the existing winner on conflict (claim stored as `false`, warn-logged,
   * registration still succeeds). Declaring `false`/omitting never
   * downgrades an admin-set flag.
   */
  isDefault?: boolean;

  /**
   * i18n key for the module's localized display name — sent as `label_key`
   * in service.register and resolved by every UI surface (breadcrumbs,
   * app launcher, module menus) against this service's own translation
   * namespace. Fallback when absent/unresolved: the raw `name`.
   */
  labelKey?: string;

  /**
   * Custom health checks beyond DB — added to the HealthCheck constructor.
   * NATS check is added automatically if not provided.
   */
  customHealthChecks?: Record<string, () => Promise<HealthCheckResult>>;

  /**
   * Database migration boot step — runs immediately after `initDal`, before
   * ConfigLoader and any other table read. When set, the service owns its
   * schema patches (`db-meta/patches` + signed MANIFEST.json) and applies
   * them before registration. A critical failure boots the service in
   * DEGRADED mode: only `/health` + the db-migration admin routes answer,
   * domain traffic gets 503, heartbeat reports `db_migration.ok=false`.
   * `schemas` is injected from the top-level `schemas` option (the service
   * cannot declare a divergent list); `schema` defaults to the primary.
   */
  dbPatches?: ServiceDbMigrationOptions;

  /**
   * Partition/retention maintenance — the shared system job produced by
   * dal-pg's `makePartitionMaintenanceJob(entityRegistry)`.
   * `needed=false` (no `@Partition`/`@AuditTrail`/`@Retention` surface)
   * mounts nothing and materializes no trigger. When set and needed, the
   * `<svc>.partition_maintenance` callable is mounted inside the deferred
   * on-ready init (post-NATS, post-migrations) and the system trigger is
   * declared through the governed materialize route.
   */
  partitionMaintenance?: PartitionMaintenanceJob;

  /**
   * Shared sequence-revive job wiring — produced by dal-pg's
   * `makeSequenceReviveJob()`. The builtin `sequences` table mounts
   * unconditionally, so the `<svc>.sequence_revive` callable mounts on
   * every dal-backed service inside the deferred on-ready init
   * (post-NATS, post-migrations); the system trigger is declared
   * through the governed materialize route. The revive ALGORITHM lives
   * once in dal-pg (`dal.sequenceRevive`) — the service only hosts the
   * executor.
   */
  sequenceRevive?: SequenceReviveJob;

  /**
   * Callback fired after everything is wired (NATS subscriptions, business
   * logic init, etc.). Receives the full MicroserviceContext.
   * SKIPPED entirely when the service booted degraded (migration failure).
   */
  onReady?: (ctx: MicroserviceContext) => Promise<void>;
}

// ─── Context ───────────────────────────────────────────────────────────────

export interface MicroserviceContext {
  /** Validated environment variables (from requireEnv). */
  env: Record<string, string | undefined>;
  /** ConfigLoader instance (config loaded from DB). */
  configLoader: ConfigLoader;
  /** NatsClient singleton (connected). */
  natsClient: typeof NatsClient;
  /** ServiceRegistrar instance (registered + heartbeat started). */
  registrar: ServiceRegistrar;
  /** HealthCheck instance (wired with DB + custom checks). */
  healthCheck: HealthCheck;
  /** HTTP server instance (listening on configured port). */
  server: Server;
  /** GracefulShutdown instance (cleanup handlers installed). */
  shutdown: GracefulShutdown;
  /** Auth config (loaded from DB via AuthConfigPort). */
  authConfig: AuthConfig;
  /** API key port (if provided). */
  apiKeyPort?: ApiKeyPort;
  /** Service version (from package.json or option). */
  serviceVersion: string;
  /** Base URL (from `service_base_url` config key). */
  baseUrl: string;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Read service version from the deployed package.json — resolved by
 * walking up from the entry file (`detectPackageIdentity`), so it is
 * cwd-independent and always the same package as the service identity.
 */
export function readServiceVersion(): string {
  return detectPackageIdentity().version ?? "0.0.0";
}

// ─── Builder ───────────────────────────────────────────────────────────────

/**
 * Bootstrap a Primebrick microservice with minimal boilerplate.
 *
 * Orchestrates: env validation → DAL init → config load → auth config →
 * NATS connect → service register → HTTP server → graceful shutdown → onReady.
 *
 * Returns a MicroserviceContext with all wired components for the consumer
 * to use in service-specific logic (NATS subscriptions, custom endpoints, etc.).
 *
 * @throws if any critical step fails (DAL init, NATS connect). Non-critical
 *         steps (config load, auth config load) log warnings and continue.
 */
export async function createMicroservice(
  options: MicroserviceOptions,
): Promise<MicroserviceContext> {
  // 0. Async console bridge — timestamps + trace_id on every log line
  //    from the very first message. Safe under vitest (auto-skipped).
  installConsoleBridge();
  // Lane-instancing (drive R7.1f, user-ratified D1/D2 2026-12-23): a dev
  // lane runs its own service instances beside the shared fleet. The lane
  // container carries PRIMEBRICK_LANE=<lane>; the service code composes to
  // `<name>-<lane>` HERE, once, before any consumption — registration,
  // logging, telemetry, heartbeat all inherit the lane identity downstream.
  // The gateway routes /svc/<name>-<lane> by exact code with zero gateway
  // changes (lancelot proxy-service.ts findAllByCode). Absent the env the
  // behavior is byte-identical to before — production never sets it.
  if (process.env.PRIMEBRICK_LANE) {
    options = { ...options, serviceName: `${options.serviceName}_${process.env.PRIMEBRICK_LANE}` };
  }
  logger.info(`Starting ${options.serviceName} microservice...`, { tags: ["core"] });

  // 1. Environment validation — loud preflight: a missing .env file or
  //    missing required vars must never die silently (the logger is not
  //    guaranteed to be wired/flushed this early, so write to stderr
  //    directly AND throw for the caller's catch).
  let env: Record<string, string | undefined>;
  let dbEnv: DbEnv;
  let schemas: readonly string[];
  try {
    // Closed-set contract: DATABASE_URL is the ONLY env var a service may
    // consume (DATABASE_SCHEMA is rejected — schema identity is code).
    // Any violation crashes the boot.
    dbEnv = await assertDbEnv();
    env = requireEnv(options.envSchema);
    // The declared schema list is service identity — validate it with the
    // same strictness as the env contract (boot crash on malformed names).
    schemas = assertValidSchemaList(options.schemas);
  } catch (error) {
    const envFile = joinPath(process.cwd(), ".env");
    const missing = (error as Error).message;
    const fileHint = (await fileExists(envFile))
      ? `.env found at ${envFile} — the following keys are missing or empty in the environment:`
      : `NO .env file at ${envFile} — create it from .env.example (or export the vars).`;
    process.stderr.write(
      `\n[FATAL] ${options.serviceName} — environment validation failed\n` +
        `        ${fileHint}\n` +
        `        ${missing.replace(/\n/g, "\n        ")}\n\n`,
    );
    throw error;
  }

  // Resolved migration boot options — `schemas` is injected from the
  // service's declared schema list (single source; services cannot
  // declare it on dbPatches), `schema` defaults to the primary unless the
  // service overrides it explicitly.
  const dbPatches: DbMigrationBootOptions | undefined = options.dbPatches && {
    schemas: () => schemas,
    schema: () => schemas[0]!,
    ...options.dbPatches,
  };

  // 2. DAL init (consumer callback — DB-agnostic; may be async when the
  // service wires dal event emission — `wireEntityEventEmission` awaits
  // the ENTITY_EVENTS stream ensure).
  await options.initDal();
  // Warm every declared entity's dal service — `DomainService.svc` is
  // lazy, but the ref-display registry resolves join targets at query
  // time; warming here makes it complete before the first request,
  // never hit-order-dependent. Plain `EntityServiceLike` facades carry
  // no `svc` getter — the access is a harmless no-op.
  const warmable = options.routeHandler as
    | { entityDecls?: { service?: { svc?: unknown } }[] }
    | undefined;
  for (const d of warmable?.entityDecls ?? []) {
    try {
      void d.service?.svc;
    } catch {
      // registry stays cold for this decl — ref cells degrade to uuid
    }
  }
  if (options.dbBanner) {
    try {
      const banner = await options.dbBanner();
      logModuleStartup(banner.name, banner.version, banner.url);
    } catch {
      logger.warn("Database banner probe failed (connection up? /health will report)", { tags: ["core"] });
    }
  }

  // 2.5 Database migration — BEFORE any table read (ConfigLoader included).
  //     The engine reads its own mode from <schema>.config_entries; if a
  //     patch touched preloaded state, post-apply reads see fresh data by
  //     construction (ConfigLoader has not run yet).
  const migrationState: MigrationBootState = dbPatches
    ? await runDbMigrationStep(dbPatches)
    : { result: null, degraded: false, lastError: null, appliedCount: 0 };

  // 2.6 Fabric message-key provider (WP-A6) — the vault reader goes through
  //     direct DAL, NEVER NATS. Boot refresh is tolerant: on a fresh database
  //     the BE may not have provisioned the vault yet — the reactive
  //     debounced self-heal in the provider (plus the rotation-hint
  //     subscription wired after the NATS connect) closes the gap on first
  //     traffic instead of walling the boot.
  // wave-5 custody: the reader carries a live mesh RAM view — raw rows pass
  // through unchanged (graduation window), wrapped rows open in memory and
  // never anywhere else. The store is empty at this point (Redis is not up
  // yet): it fills at the post-cache sync below, and the provider re-reads
  // then — the boot-tolerant refresh already absorbs the gap.
  const fabricKeyMeshStore = new RedisMeshRootStore();
  const vaultReader = new SecretVaultReader({ pool: options.dalPool(), schema: "system", meshStore: fabricKeyMeshStore });
  const messageKeyProvider = new MessageKeyProvider(() => vaultReader.readGenerations(MESSAGE_KEY_MATERIAL_REF));
  try {
    await messageKeyProvider.refresh();
  } catch (error) {
    logger.warn("fabric message-key material not readable yet — reactive self-heal will retry on first traffic", {
      tags: ["core"],
      error,
    });
  }
  setMessageKeyProvider(messageKeyProvider);

  // Deferred boot init — assigned once ctx exists (step 10). Any recovery
  // path that unlatches degraded (admin route or heartbeat auto-retry)
  // completes the skipped onReady + callable re-register here; on failure
  // it retries on the next heartbeat. `recoveryInFlight` serializes ticks.
  let deferredOnReady: (() => Promise<void>) | undefined;
  let recoveryInFlight = false;
  // Reentrancy guard: true while the BOOT itself is executing the deferred
  // init closure. The closure's callable-census re-register health-checks,
  // the healthcheck runs this recovery path, and the clean-state path awaits
  // deferredOnReady — without the guard that await is the promise the boot
  // is already inside: a circular self-wait, the boot frozen silent forever
  // (2026-12-31 security-lane forensics — fleet-wide zero-heartbeat death).
  // While the boot drives the init, recovery has nothing to finish: the boot
  // IS the completion. Degraded boots never set this — the heartbeat-driven
  // recovery there keeps starting/completing the skipped init as designed.
  let bootInitInFlight = false;
  const attemptMigrationRecovery = async () => {
    if (recoveryInFlight || !dbPatches || !deferredOnReady || bootInitInFlight) {
      return;
    }
    recoveryInFlight = true;
    try {
      if (migrationState.degraded) {
        const actor = `auto-remediation:${options.serviceName}`;
        const flipped = await dbPatches.engine.retryFailedPatches(
          dbPatches.pool(),
          dbPatches.schema?.() ?? schemas[0]!,
          actor,
        );
        if (flipped > 0) {
          logger.warn(`db-migration: auto-remediation reset ${flipped} failed patch(es) to pending`, {
            tags: ["db-migration"],
          });
        }
        const result = await rerunMigrations(dbPatches, migrationState, actor);
        if (result.degraded) return;
        logger.done(
          "db-migration: auto-remediation cleared degraded state — completing boot init",
          { tags: ["db-migration"] },
        );
      }
      // Clean state (recovered just now or earlier): finish any pending
      // init — no-op once completed.
      await deferredOnReady();
    } catch (error) {
      logger.warn("db-migration: auto-remediation/init attempt failed — will retry on next heartbeat", {
        tags: ["db-migration"],
        error,
      });
    } finally {
      recoveryInFlight = false;
    }
  };

  // 3. ConfigLoader (reads config table via ConfigRepositoryPort)
  const configLoader = new ConfigLoader(options.configRepositoryAdapter());
  try {
    const loaded = await configLoader.load();
    logger.done(`Module configuration loaded — ${Object.keys(loaded).length} keys found (${schemas[0]}.config_entries)`, { tags: ["core"] });
  } catch (error) {
    logger.error("Failed to load config (non-fatal — table may be empty)", { tags: ["core"], error: error });
  }

  // 4. Auth config initialization
  const authConfigPort = options.authConfigPort(configLoader);
  initAuthConfig(authConfigPort);
  try {
    await loadAuthConfig();
    logger.done("Auth settings resolved", { tags: ["core"] });
  } catch (error) {
    logger.error("Failed to load auth config (non-fatal — config table may be empty)", { tags: ["core"], error: error });
  }

  // 5. Auth dependency wiring
  let apiKeyPort: ApiKeyPort | undefined;
  let authConfig: AuthConfig;
  try {
    authConfig = getAuthConfig();
    if (options.apiKeyPort) {
      apiKeyPort = options.apiKeyPort();
    }
    if (options.authDependencySetters) {
      for (const setter of options.authDependencySetters) {
        setter(authConfig, apiKeyPort);
      }
    }
  } catch (error) {
    logger.error("Failed to wire auth dependencies (non-fatal)", { tags: ["core"], error: error });
    authConfig = getAuthConfig();
  }

  // 6. NATS connection (URL from config table)
  const natsUrl = configLoader.require("nats_url");
  try {
    await NatsClient.getConnection(natsUrl);
  } catch (error) {
    logger.error("Failed to connect to NATS", { tags: ["core"], error: error });
    process.exit(1);
  }

  // 6a. Audit-chain failure detection (arch-conformity-center SLICE-C WAVE C1,
  //     ratified 2027-01-01): the dal write-path catch sites report audit write
  //     failures through the process-wide hook — here the hook gains its
  //     transport. Detection rides the same machine-door as mass-export
  //     (bedivere.anomaly.report), shape identical by design: every brick
  //     booting through this composition inherits the detection with zero
  //     per-brick code. The reporter is fire-and-forget inside fire-and-forget:
  //     a bus failure must never reach the write path it observes.
  setAuditFailureReporter((report) => {
    void NatsClient.publish(ANOMALY_REPORT_SUBJECT, {
      anomaly_type: "AUDIT_WRITE_FAILURE",
      severity: "HIGH",
      evidence: {
        schema: report.table_schema,
        table: report.table_name,
        entity_class: report.entity_class,
        action: report.action,
        error_code: report.error_code,
        error_message: report.error_message,
        suppressed_count: report.suppressed_count,
      },
      subject: `${report.table_schema}.${report.table_name}`,
      service_code: currentServiceCode(),
      detected_at: report.occurred_at,
    }).catch((err) => {
      logger.warn("audit-failure anomaly report publish failed — alarm lost, write unaffected", {
        tags: ["core", "security"],
        security_event: "audit_failure_report_publish_failed",
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  // 6a-bis. Brick certification (wave-4): if the artifact carries a signed
  //         brick-manifest.json, start the self-healing enrollment loop —
  //         the keypair is born in-process, enrollment runs in background and
  //         NEVER blocks boot; registration/heartbeat proofs appear at the
  //         tick after the certificate lands. Unsigned artifacts simply
  //         never certify — observe-mode by construction, never an error.
  const brickManifest = readBrickManifest(process.cwd());
  const enrollmentLoop = brickManifest
    ? startEnrollmentLoop({ manifest: brickManifest, natsUrl, moduleTag: options.serviceName })
    : undefined;
  if (!brickManifest) {
    logger.info("no brick-manifest.json in the artifact — the service runs uncertified (observe-mode)", {
      tags: ["core", "certification"],
    });
  }
  // 6b. Shared config + telemetry (BE-owned config, distributed via NATS).
  //     Telemetry init is non-fatal: a bad config must never crash a service.
  const serviceVersionEarly = options.serviceVersion ?? readServiceVersion();
  const applyTelemetry = (t: TelemetrySharedConfig | undefined): void => {
    const cfg: TelemetryConfig = {
      enabled: t?.enabled ?? false,
      otlp_endpoint: t?.otlp_endpoint,
      otlp_headers: t?.otlp_headers,
      sampler: t?.sampler,
      sampler_arg: t?.sampler_arg,
      capture_payloads: t?.capture_payloads,
      capture_payload_cap_bytes: t?.capture_payload_cap_bytes,
    };
    void restartTelemetry(cfg, options.serviceName, serviceVersionEarly);
    // Logger identity stays package.json-derived (logger.ts) — never
    // override `service` here or the tag would flip mid-boot.
    setLogOptions({
      level: t?.log_level,
      format: t?.log_format,
    });
  };
  // Internal HTTP client (B11): all service-to-service fetches go through
  // `internalFetch` — identity headers are injected automatically and can
  // never be forgotten or overridden by the caller. MUST run before any
  // callNats (config.get, service.register): the BE's provenance verification readsads
  // the provenance headers of every call.
  // Resolve service coordinates EARLY — the identity closure below captures
  // serviceCode; every callNats (config.get, secret.get, register)
  // invokes it, so these must be initialized before the first NATS call.
  // serviceCode is STATIC identity: package.json "service_code" or the
  // `primebrick-<code>` name derivation — never runtime-editable config.
  // A `service_code` config row survives only as a drift tripwire: when it
  // disagrees with the static identity, boot fails loudly.
  const selfIdentity = detectPackageIdentity();
  const baseServiceCode = resolveServiceCode(selfIdentity, configLoader.get("service_code"));
  // Lane-instancing (drive R7.1f): the lane suffix applies to the resolved
  // service CODE as well — registration, heartbeat, nav module_code, every
  // downstream consumer carries the lane identity. Applied AFTER the drift
  // tripwire on purpose: the config row speaks about the artifact's static
  // identity, while the lane suffix is runtime instance identity — the two
  // facts never drift against each other.
  const serviceCode = process.env.PRIMEBRICK_LANE
    ? `${baseServiceCode}_${process.env.PRIMEBRICK_LANE}`
    : baseServiceCode;
  setCurrentServiceCode(serviceCode);

  // Entity-nav derivation + builtin nav mount — the SAME entity decls
  // that built the routes derive the module's navigation leaves
  // (derive-entity-nav: relation → never a leaf, dict → settings sibling,
  // standard → list+create from declared permissions, nav:false opt-out);
  // builtin contributions (dal-pg sequences today) then merge LAST inside
  // their sibling. Same invariant as the route mount: module-authored
  // collisions are a boot error. Builtin entities suppress derivation
  // through their own nav channel — never double-leafed.
  const brandedNav = options.routeHandler as
    | (RouteHandler & { entityDecls?: EntityRouteDecl[] })
    | undefined;
  const builtinOwned = new Set(
    builtinNavContributions(schemas)
      .map((c) => c.entity)
      .filter((e): e is string => e !== undefined),
  );
  // Nav derivation consumes the EFFECTIVE module code, never the
  // lane-suffixed instance code: the suffix qualifies the instance
  // (registration, heartbeat, event subjects), while nav leaves, label
  // keys and self-rootedness are the module surface — a lane instance
  // inherits its root module's surface wholesale (nav-declaration's
  // effectiveModuleCode is the same algebra the enrollment gate applies).
  const navModuleCode = effectiveModuleCode(serviceCode, options.partOf);
  const mergedNav = mergeBuiltinNav(
    deriveEntityNav(brandedNav?.entityDecls ?? [], options.nav, {
      module_code: navModuleCode,
      suppress_entities: builtinOwned,
    }),
    schemas,
  );
  // The catch-all potting — the FINAL step of the nav pipeline, applied to
  // the fully merged tree so no authoring, derivation or builtin contribution
  // can leave a loose leaf at the module root (user-ratified doctrine
  // 2026-12-20: "la 2° colonna serve a definire cartelle di navigazione, mai
  // leaf" — unassigned leaves land in the operational catch-all, the
  // calderone sibling of settings). Self-rootedness is derived with the same
  // collapsed-prefix algebra the entity derivation uses.
  const nav =
    mergedNav && mergedNav.nav.length > 0
      ? {
          ...mergedNav,
          nav: potUnassignedNavLeaves(mergedNav.nav, {
            module_code: navModuleCode,
            default_operational_group: mergedNav.default_operational_group,
            self_rooted: mergedNav.route_prefixes[0] === `/${navModuleCode}`,
          }),
        }
      : mergedNav;

  // Docs emit — the service documents itself from THIS options object
  // (nav + the route handler's .entityDecls/.spec brands), never a
  // parallel docs config: a route/entity added to the service is in the
  // docs by construction. Three modes on one code path:
  //   `--emit-docs`        unconditional emit → exit — every service's
  //                        `generate:docs` is literally this command.
  //   `--emit-docs --check` fresh emit diffed vs committed generated/ —
  //                        the release-close freshness gate (exit 1 on drift).
  //   normal boot           emit only when generation inputs are newer
  //                        than the pack — the `docs_pack` capability is
  //                        always backed by a fresh pack in dev, and the
  //                        pack is assembled before registration.
  const docsPackDir = options.docsPackDir ?? joinPath(process.cwd(), "dist", "docs-pack");
  const emitFlag = process.argv.includes("--emit-docs");
  const emitCheck = process.argv.includes("--check");
  const branded = options.routeHandler as
    | (RouteHandler & { entityDecls?: EntityRouteDecl[]; spec?: Record<string, unknown>; fieldsecurity?: FieldsecurityDeclaration })
    | undefined;
  if (emitFlag || emitCheck || (await docsPackStale(process.cwd(), docsPackDir))) {
    const emitResult = await emitServiceDocs({
      service_root: process.cwd(),
      service_code: serviceCode,
      ...(nav ? { nav } : {}),
      ...(branded?.entityDecls ? { entity_decls: branded.entityDecls } : {}),
      ...(branded?.spec ? { spec: branded.spec } : {}),
      own_schemas: [...schemas],
      pack_dir: docsPackDir,
      check: emitCheck,
    });
    if (emitFlag || emitCheck) {
      await options.dalClose();
      process.exit(emitCheck && emitResult.drift.length ? 1 : 0);
    }
  }

  // Advertise truth composition (arch-dynamic-port-fabric): the registered
  // base_url is DEPLOYMENT truth, not service truth — two instances of the
  // same service share the config row yet MUST advertise distinct reachable
  // addresses. Derivation order:
  //   (1) PRIMEBRICK_ADVERTISE_URL — orchestrator-injected deployment truth.
  //       Boot-construction env, same sanctioned class as DATABASE_URL: the
  //       container cannot learn its host-published port mapping from inside,
  //       so whoever created the container declares it. Absent in production
  //       shapes, where intra-fabric self-addressing is derivable.
  //   (2) the shared config row `service_base_url` (legacy static shape —
  //       being migrated away per the dynamic-port doctrine).
  const baseUrl = process.env.PRIMEBRICK_ADVERTISE_URL ?? configLoader.require("service_base_url");
  const serviceVersion = options.serviceVersion ?? readServiceVersion();
  // Internal identity is observability metadata only — the User-Agent stamps
  // name+version+runtime for logs and traces. No key material is ever
  // transmitted: trust on internal hops is proof-of-possession (HTTP signing
  // provenance / NATS sealed envelope), never a shared secret on the wire.
  // The client-shield registry, key enrollment, and rotating-secret engine
  // are gone (arch-internal-trust-and-transports, WP-5).
  configureInternalClient(() => ({
    "User-Agent": buildUserAgent(selfIdentity, serviceCode),
  }));

  // Vault rotation hints (WP-A6) — metadata-only broadcast on the DEDICATED
  // subject: the correct consumer reaction is a direct-DAL re-read, never a
  // secret.get fetch. Unqueued broadcast: every instance must refresh its
  // key window. Hint loss is irrelevant by construction — the provider's
  // reactive debounced self-heal re-reads on the first message that meets
  // a generation it does not know.
  await NatsClient.subscribe(VAULT_SUBJECTS.ROTATED, async (payload) => {
    const hint = payload as { scope?: string; name?: string };
    if (hint.scope === MESSAGE_KEY_MATERIAL_REF.scope && hint.name === MESSAGE_KEY_MATERIAL_REF.name) {
      await messageKeyProvider.refresh();
      // the certificate pins the mesh generation at issuance — re-certify
      // the same boot key against the new generation (wave-4 self-heal)
      enrollmentLoop?.reenroll();
    }
  });

  try {
    // The BE registers its `config.get` responder after NATS connect — a
    // microservice that starts concurrently can hit the race where no
    // responder exists yet. Retry briefly before degrading to no-config.
    let shared = await fetchSharedConfig(NatsClient);
    for (let attempt = 0; attempt < 4 && !shared?.redis_url && !shared?.telemetry; attempt++) {
      await new Promise((r) => setTimeout(r, 2000));
      shared = await fetchSharedConfig(NatsClient);
    }
    // Tri-state fetch: `null` is failure, never configuration. The boot
    // degrades to no-config exactly as before — but the adaptive reconcile
    // wired below heals it autonomously within a minute, never requiring
    // a restart or a config write (the measured 29h detection outage).
    const bootConfigDegraded = shared === null;
    shared ??= {};
    // Deployment-shaped override: a service-local `redis_url` row in the
    // service's OWN config_entries wins over the BE-shared global. The
    // dev-hybrid topology is the driver — the BE's loopback truth is correct
    // for host processes and unreachable inside a dev container (loopback is
    // the container itself). Production never provisions the local row, so
    // the global stays the single point where sharing is genuine.
    const localRedisUrl = configLoader.get("redis_url");
    if (localRedisUrl) shared = { ...shared, redis_url: localRedisUrl };
    setSharedConfig(shared);
    const globalKeys = [
      shared.redis_url ? "redis_url" : null,
      shared.telemetry ? "telemetry" : null,
    ].filter((k): k is string => k !== null);
    logger.done(
      `Global configuration received from BE — ${globalKeys.length} keys found (${globalKeys.join(", ") || "none"})`,
      { tags: ["core"] },
    );
    await initTelemetry(
      {
        enabled: shared.telemetry?.enabled ?? false,
        otlp_endpoint: shared.telemetry?.otlp_endpoint,
        otlp_headers: shared.telemetry?.otlp_headers,
        sampler: shared.telemetry?.sampler,
        sampler_arg: shared.telemetry?.sampler_arg,
      },
      options.serviceName,
      serviceVersionEarly,
    );
    setLogOptions({
      level: shared.telemetry?.log_level,
      format: shared.telemetry?.log_format,
    });
    // Redis cache (best-effort) — reuses the shared config just fetched.
    // Sets the SDK cache-port holder so adapters can call getSdkCachePort().
    let { cachePort, redisInfo } = await initCacheFromSharedConfig(
      NatsClient,
      console,
      shared,
    );
    setSdkCachePort(cachePort, redisInfo);

    // wave-5 custody — mesh sync for the fabric-key reader as soon as the
    // Redis rendezvous is reachable. Write-capable ports: the collective-
    // memory watchdog (30s self-heal, anti-regression republication) keeps
    // the view convergent for the service lifetime with zero hint wiring.
    // Tolerant by construction: no Redis/no mesh yet = raw rows still read
    // fine, wrapped rows retry at the next watchdog tick.
    try {
      const redis = getRedisClient();
      if (redis) {
        const pool = options.dalPool();
        // Boot-infra seam mirroring vault-boot (same sanctioned class, allowlisted):
        // PG-metadata existence probes for the mesh custody chain, never entity reads.
        const execute = async (sql: string, params: unknown[]) => {
          const r = await pool.query(sql, params);
          return { rows: r.rows };
        };
        await syncMeshFromInfra(fabricKeyMeshStore, {
          redisGet: async (key) => redis.get(key),
          anchorExists: () => anchorExistsPg(execute),
          redisSetNx: async (key, value) => (await redis.set(key, value, { NX: true })) !== null,
          maxAnchorGeneration: () => maxAnchorGenerationPg(execute),
        });
        await messageKeyProvider.refresh().catch(() => {});
      }
    } catch (error) {
      logger.warn("fabric-key mesh sync degraded at boot — watchdog/cadence convergence applies", {
        tags: ["core"],
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Config-plane refresh — ONE implementation shared by the broadcast
    // fast-path (config.changed) and the adaptive reconcile below. The
    // broadcast is a hint, never the truth: it travels publishEphemeralLossy
    // by contract, the same doctrine the vault rotation hints and the KMS
    // mesh self-heal watchdog declare — a service that misses the hint must
    // heal independently. Returns whether the shared fetch succeeded (the
    // reconcile cadence driver). A failed fetch NEVER touches the holder:
    // the last known-good configuration survives (the config.changed wipe
    // debt — a total replacement built on a failed download silently drops
    // every security/telemetry/cache key until the next restart), and the
    // degradation is visible as a structured security_event.
    const refreshConfigPlanes = async (): Promise<boolean> => {
      // Local config_entries may also have changed — reload the cache and
      // re-resolve auth config so gateway/secret changes take effect
      // without a restart. A local reload failure must not block the shared
      // plane's healing: the planes are independent, each degrades visibly.
      try {
        await configLoader.load();
        invalidateAuthConfig();
        await loadAuthConfig();
      } catch (err) {
        logger.error("failed to reload local/auth config", { tags: ["core"], error: err });
      }
      const fresh = await fetchSharedConfig(NatsClient);
      if (fresh === null) {
        logger.warn("shared config refresh failed — keeping last known-good configuration", {
          tags: ["core"],
          security_event: "shared_config_refresh_failed",
        });
        return false;
      }
      // Anti-regression guard (security-lane TASK 25, ratifica A+D 2026-12-29):
      // the holder is TOTAL REPLACEMENT, so applying a stale serve silently
      // reverts every config family — measured in dev fleet: divergent
      // in-memory replicas answering config.get in the shared queue made
      // bricks oscillate for minutes. Once a versioned baseline exists, a
      // snapshot carrying an older version — or no version at all — is
      // positive proof of a stale serve: reject it, keep last known-good,
      // and report degraded so the reconcile cadence speeds the healing.
      // Equal version is accepted (idempotent — the serving replica agrees
      // with our content). Before the first versioned baseline everything
      // is accepted: boot in a legacy fleet must still converge, and the
      // first versioned answer then wins monotonically.
      // Wire-type normalization: ext-json decodes integral values as bigint
      // (measured live 2026-12-29 — "Invalid mix of BigInt and other type in
      // addition" killed the broadcast handler). The version is a NUMBER in
      // the contract — coercion happens once at the deserialization boundary,
      // never sprinkled at usage points.
      const asVersionNumber = (v: unknown): number | undefined =>
        typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : undefined;
      fresh.config_version = asVersionNumber(fresh.config_version);
      const currentVersion = asVersionNumber(getSharedConfig().config_version);
      const freshVersion = fresh.config_version;
      if (currentVersion !== undefined && (freshVersion === undefined || freshVersion < currentVersion)) {
        logger.warn("stale shared config serve rejected — keeping newer configuration already applied", {
          tags: ["core"],
          security_event: "shared_config_stale_rejected",
          current_version: currentVersion,
          served_version: freshVersion ?? null,
        });
        return false;
      }
      const localRedisOverride = configLoader.get("redis_url");
      const freshEffective = localRedisOverride ? { ...fresh, redis_url: localRedisOverride } : fresh;
      setSharedConfig(freshEffective);
      applyTelemetry(freshEffective.telemetry);
      // If redis_url was missed at startup (BE race) or has been added
      // since, bring the cache online without a restart.
      if (!cachePort && freshEffective.redis_url) {
        const boot = await initCacheFromSharedConfig(NatsClient, console, freshEffective);
        cachePort = boot.cachePort;
        redisInfo = boot.redisInfo;
        setSdkCachePort(cachePort, redisInfo);
      }
      return true;
    };

    // Hot-reload: BE broadcasts config.changed on config writes. The
    // broadcast is a hint to re-fetch — but config.get is served by a shared
    // queue where replicas may hold divergent in-memory snapshots (measured
    // in dev fleet, security-lane TASK 25): the first fetch can hit a stale
    // replica. The brick KNOWS fresher truth exists (the broadcast itself,
    // and its version when the publisher carries it), so it retries on a
    // time budget: 20s at ~350ms cadence — measured need, not theory: in the
    // mixed dev fleet (1 fresh serve in a 5-member lottery) an 8-attempt
    // budget lost the lottery 17% of the time per write; 20s of retries
    // pushes failure past 99.99% even there, while in a healthy homogeneous
    // fleet the first attempt succeeds and the loop costs nothing. The
    // target is the advertised version when present, otherwise "anything
    // strictly newer than the pre-broadcast baseline" — correct because
    // every config write bumps the global max(updated_at). Overlapping
    // writes during the retry merge their advertised target, since versions
    // are monotonic and content is total — converging to the highest covers
    // them all. Legacy broadcasts (no version, versionless serves) degrade
    // to baseline-establishment; the reconcile loop remains the final
    // healing channel in every case.
    let broadcastRefreshInFlight = false;
    let overlapTarget: number | undefined;
    await subscribeConfigChanged(NatsClient, async (payload) => {
      const asNum = (v: unknown): number | undefined =>
        typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : undefined;
      const advertised = asNum(payload?.config_version);
      if (broadcastRefreshInFlight) {
        // A write landed while a previous convergence is still retrying —
        // merge its version into the running target instead of dropping it:
        // versions are monotonic and the snapshot is total, so converging
        // to the highest advertised version covers both writes.
        if (advertised !== undefined) {
          overlapTarget = overlapTarget === undefined ? advertised : Math.max(overlapTarget, advertised);
        }
        return;
      }
      broadcastRefreshInFlight = true;
      try {
        const baseline = asNum(getSharedConfig().config_version);
        let target = advertised ?? (baseline !== undefined ? baseline + 1 : undefined);
        const deadline = Date.now() + 20_000;
        let converged = false;
        let attempts = 0;
        while (Date.now() < deadline) {
          attempts++;
          if (overlapTarget !== undefined) {
            target = target === undefined ? overlapTarget : Math.max(target, overlapTarget);
            overlapTarget = undefined;
          }
          try {
            await refreshConfigPlanes();
          } catch (err) {
            logger.error("failed to apply config.changed", { tags: ["core"], error: err });
          }
          const now = typeof getSharedConfig().config_version === "bigint"
            ? Number(getSharedConfig().config_version)
            : getSharedConfig().config_version;
          if (target !== undefined) {
            // exact convergence proof: the applied snapshot carries a version
            // at least as new as the write that triggered the broadcast.
            if (now !== undefined && now >= target) { converged = true; break; }
          } else {
            // No version knowledge at all (legacy broadcast + no versioned
            // baseline yet — the transition-fleet shape — note baseline is
            // necessarily undefined here, or target would exist): the
            // broadcast still guarantees a write happened, so the extra
            // attempts are not wasted — the sound stop signal is the
            // establishment of a versioned baseline itself, since a versioned
            // serve in the self-healing fleet is the fresh truth modulo a
            // milliseconds-wide reload race the next attempt closes.
            if (now !== undefined) { converged = true; break; }
          }
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
        if (converged) {
          logger.info("config.changed applied — fresh configuration converged", {
            tags: ["core"], attempts,
            config_version: getSharedConfig().config_version as number | undefined,
          });
        } else {
          logger.warn("config.changed convergence exhausted — the serve-side queue never answered fresh; relying on reconcile", {
            tags: ["core"],
            security_event: "config_changed_convergence_exhausted",
            attempts, target_version: target ?? null,
          });
        }
      } finally {
        broadcastRefreshInFlight = false;
      }
    });

    // Adaptive reconcile — the healing channel independent of the lossy
    // broadcast, the same anatomy as the KMS mesh self-heal watchdog
    // (mesh-client-sync.ts): loss-while-alive heals within one interval
    // instead of waiting for a hint that may never come. Degraded probes
    // fast (30s — a boot-race degradation heals inside a minute), healthy
    // settles slow (5min — aligned with the detection sweep cadence). The
    // timer is unref'd: it never holds the process open.
    const CONFIG_RECONCILE_HEALTHY_MS = 5 * 60_000;
    const CONFIG_RECONCILE_DEGRADED_MS = 30_000;
    let reconcileInFlight = false;
    const scheduleConfigReconcile = (degraded: boolean): void => {
      const timer = setTimeout(
        () => {
          void (async () => {
            if (reconcileInFlight) {
              scheduleConfigReconcile(degraded);
              return;
            }
            reconcileInFlight = true;
            let ok = false;
            try {
              ok = await refreshConfigPlanes();
            } catch (err) {
              logger.error("config reconcile failed", { tags: ["core"], error: err });
            } finally {
              reconcileInFlight = false;
              scheduleConfigReconcile(!ok);
            }
          })();
        },
        degraded ? CONFIG_RECONCILE_DEGRADED_MS : CONFIG_RECONCILE_HEALTHY_MS,
      );
      timer.unref();
    };
    scheduleConfigReconcile(bootConfigDegraded);
  } catch (error) {
    logger.error("init failed (non-fatal)", { tags: ["core"], error: error });
  }

  // 6c/6d. Mesh sync + VaultSecretLoader (arch-vault-kms binding #8): after
  // Redis cache init — the mesh rendezvous is Redis, the root is unreachable
  // before it — and before service wiring. The loader migrates declared
  // secrets out of config_entries just-in-time, enforces required presence
  // fail-closed (throwing here propagates to main() → exit 1, the NATS
  // precedent), and wires the vault.rotated hint for rotation convergence.
  await bootVaultSecrets({
    pool: options.dalPool(),
    ownSchema: schemas[0],
    serviceName: options.serviceName,
    secrets: options.vaultSecrets ?? [],
    nats: NatsClient,
  });

  // 7. ServiceRegistrar — serviceCode/baseUrl/serviceVersion resolved above.
  const healthCheckPort = options.healthCheckPort();
  const licensing = await readLicensingSummary(process.cwd());

  // Build endpoints: merge service-specific + automatic health
  const registrarEndpoints: Record<string, unknown> = {
    health: `${baseUrl}/health`,
  };
  if (options.endpoints) {
    for (const [key, path] of Object.entries(options.endpoints)) {
      registrarEndpoints[key] = `${baseUrl}${path}`;
    }
  }
  // Module nav self-declaration — verbatim object (not a URL path): the BE
  // merges endpoints.nav into module meta + routes census.
  if (nav) {
    registrarEndpoints.nav = nav;
  }

  // Module emitted-event self-declaration — verbatim object riding the same
  // channel as nav: persisted in service_registry.endpoints.events, served
  // on /modules. Domain subject pickers resolve options from the census.
  // Entity-domain events AUTO-DECLARE: every served entity emits
  // `events.<code>.<entity>.>` by construction (dal-pg repo write path +
  // wireEntityEventEmission) — explicit `options.events.emits` merge on
  // top; the census offers the subjects to trigger forms without any
  // hand-maintained vocabulary.
  {
    const autoEmits = (branded?.entityDecls ?? []).map((d) => ({
      subject: `events.${serviceCode}.${d.entityName}.>`,
      // Humanized pickers by construction: the label reuses the entity's
      // OWN `.singular` key (e.g. "Cliente"), the schema types the
      // before/after/delta snapshots from meta columns, and `entity`
      // marks where the snapshot lives in the payload.
      label_key: `${d.meta?.entities_ns ?? "system"}.entities.${d.meta?.translation_key ?? d.entityName}.singular`,
      payload_schema: entityEventPayloadSchema(d.meta),
      entity: { entity: d.entityName },
    }));
    const declared = (options.events?.emits ?? []) as { subject: string }[];
    const seen = new Set(declared.map((e) => e.subject));
    const emits = [...autoEmits.filter((e) => !seen.has(e.subject)), ...declared];
    if (emits.length || options.events) {
      registrarEndpoints.events = { ...options.events, emits };
    }
  }

  // Entity self-declaration — the entity names this service owns, derived
  // from the SAME entityDecls that produce its CRUD routes. Persisted in
  // service_registry.endpoints.entities and served on /modules: the FE
  // resolves entity→service (ref-sheet drill-through, api base prefixes)
  // from the discovery document — never a hand-maintained map.
  if (branded?.entityDecls?.length) {
    registrarEndpoints.entities = branded.entityDecls.map((d) => d.entityName);
  }

  // Field-security census — same construction source as endpoints.entities.
  // Facts only (entity + secured column names); the BE derives the governed
  // fieldsecurity.{entity}.{column}.{read|export} permission family.
  if (branded?.fieldsecurity) {
    registrarEndpoints.fieldsecurity = branded.fieldsecurity;
  }

  // Docs pack dir — shared between the registrar (capability) and the
  // auto-mounted serving route below (computed once, at the emit step).
  // Build health check function for registrar heartbeats
  const registrarHealthCheckFn: HealthCheckFn = async () => {
    const dbOk = await healthCheckPort.ping();
    // Self-heal: while degraded, every heartbeat retries the failed
    // migrations — a successful run unlatches the 503 gate (live-read) and
    // completes the skipped onReady init: a reboot without shutdown.
    if (dbOk) await attemptMigrationRecovery();
    const natsOk = NatsClient.isConnected();
    return {
      // A degraded service is not healthy for domain traffic even when the
      // DB itself answers — status never reaches `online`.
      http_healthy: dbOk && !migrationState.degraded,
      checks: {
        db: { ok: dbOk },
        nats: { ok: natsOk },
        // Live-read: a successful admin retry flips this without restart.
        db_migration: {
          ok: !migrationState.degraded,
          ...(migrationState.degraded
            ? { error: migrationState.lastError ?? "critical patch failure" }
            : {}),
        },
      },
    };
  };

  const registrar = new ServiceRegistrar(
    NatsClient,
    {
      serviceCode,
      baseUrl,
      endpoints: registrarEndpoints,
      partOf: options.partOf,
      isDefault: options.isDefault,
      labelKey: options.labelKey,
      service_version: serviceVersion,
      name: options.serviceDisplayName,
      description: options.serviceDescription,
      is_behind_scaler: options.isBehindScaler ?? false,
      icon: options.icon,
      icon_type: options.iconType,
      // API gateway endpoint — shown as a log tag on register/heartbeat.
      // Required module config: it is also the identity of the only public
      // ingress this service talks to; a missing value is a misconfigured
      // module, not an optional nicety.
      gatewayUrl: configLoader.require("be_base_url"),
      // Docs pack lives next to the service entry (dist/docs-pack at the
      // service root) — present → docs_pack capability auto-declared.
      docsPackDir,
      // Schema ownership claim — the service's declared schema list
      // (code constant, step 1). The BE enforces one-module-one-schema.
      schemas: [...schemas],
      // Static code provenance — the BE re-derives `derived` codes and
      // rejects mismatches; `override` = explicit package.json service_code.
      codeSource: selfIdentity.service_code ? "override" : "derived",
      ...(licensing ? { licensing } : {}),
      // wave-4: the closure reads the enrollment holder — certification
      // appears at the tick after landing, never blocking boot
      identityProvider: enrollmentLoop ? () => enrollmentLoop.current() : undefined,
    },
    registrarHealthCheckFn,
  );

  // 8. HTTP server + HealthCheck
  // Build custom health checks — include NATS check automatically
  const customChecks: Record<string, () => Promise<HealthCheckResult>> = {
    nats: async () => {
      const ok = NatsClient.isConnected();
      return { ok, ...(ok ? {} : { error: "NATS connection is not alive" }) };
    },
    ...(options.customHealthChecks ?? {}),
  };

  const healthCheck = new HealthCheck(healthCheckPort, customChecks);
  const httpPort = parseInt(configLoader.require("http_port"), 10);
  // Deterministic bind: 0.0.0.0 production / 127.0.0.1 dev — no opt-in.

  // Route-handler enforcement — the service surface is closed-by-design:
  // only factory-produced handlers (makeRpcRouter / makeOpenApiHandler /
  // composeRouteHandlers) may be mounted. Anything else means a route
  // bypassed the mandatory middleware chain — fail the boot, loudly.
  // Auto-mount the docs-pack route when a built pack exists — the same
  // manifest that makes the registrar declare `docs_pack`. Services never
  // wire this by hand; building the pack is the only opt-in.
  let routeHandler: RouteHandler | undefined = options.routeHandler;
  if (await fileExists(joinPath(docsPackDir, "manifest.json"))) {
    routeHandler = routeHandler
      ? composeRouteHandlers(routeHandler, docsPackRouteHandler(docsPackDir))
      : docsPackRouteHandler(docsPackDir);
  }

  // db_patch system module — always mounted when migrations are configured
  // (status surface for the FE admin page, and the ONLY reachable surface
  // when the service is degraded).
  if (dbPatches) {
    const migrationHandler = makeDbMigrationRouteHandler(
      dbPatches,
      migrationState,
      async () => {
        await deferredOnReady?.();
      },
    );
    routeHandler = routeHandler
      ? composeRouteHandlers(migrationHandler, routeHandler)
      : migrationHandler;
  }

  if (routeHandler && !isFactoryRouteHandler(routeHandler)) {
    throw new Error(
      `createMicroservice(${options.serviceName}): routeHandler was not produced by an ` +
        `approved route factory. Mount routes via makeRpcRouter([...RpcRoute]) ` +
        `(or composeRouteHandlers of factory-produced handlers) — arbitrary ` +
        `(req, res, url) => boolean functions are rejected.`,
    );
  }

  // Degraded gate — a critical migration failure must never serve domain
  // traffic. Everything except the remediation surface answers 503. The
  // flag is read live per request: a successful remediation (admin route
  // or heartbeat auto-recovery) reopens traffic without a restart.
  if (dbPatches && routeHandler) {
    const inner = routeHandler;
    routeHandler = brandRouteHandler(async (req, res, url) => {
      if (!migrationState.degraded || url.pathname.startsWith(MIGRATION_ROUTE_PREFIX)) {
        return inner(req, res, url);
      }
      res.writeHead(503, { "content-type": "application/problem+json" });
      res.end(
        JSON.stringify({
          type: "https://primebrick.io/errors/db_migration_failed",
          title: "Service Unavailable",
          status: 503,
          detail: `service '${options.serviceName}' is degraded — a database migration failed; an admin can remediate via ${MIGRATION_ROUTE_PREFIX}`,
          internal_code: "DB_MIGRATION_FAILED",
        }),
      );
      return true;
    });
  }

  const server = await createHttpServer({
    port: httpPort,
    healthCheck,
    serviceName: options.serviceName,
    serviceVersion,
    serviceUrl: baseUrl,
    routeHandler,
    identityExemptPaths: options.identityExemptPaths,
    internalProvenance: options.internalProvenance ?? "enforce",
  });

  // 8b. Register AFTER the HTTP server is listening — the BE discovers
  // this service's entities by fetching its OpenAPI spec the moment the
  // register lands; registering before listen() would always race it.
  // register() is a req/reply handshake with 5s retry — it resolves only
  // when the BE acks. No ack = no heartbeats = the service is dead to
  // the system.
  try {
    await registrar.register();
  } catch (error) {
    logger.error("Failed to register service", { tags: ["core"], error: error });
  }
  // NOTE: registrar.startHeartbeat() fires at the END of boot (before
  // `return ctx`) — never here. The first heartbeat is immediate, and its
  // healthcheck drives migration auto-recovery, which requires
  // `deferredOnReady` already assigned: firing here raced the remaining
  // boot steps and silently killed the self-heal (2026-12-31 forensics —
  // the race flipped as boot gained steps, extraction stopped observing
  // remediation entirely).

  // Mesh census (S7) — the passive heartbeat-fed census the pin-chain
  // publish resolution reads. Wired HERE, universally: heartbeats are the
  // mesh's own presence signal, the subscription is one cheap core-NATS
  // fanout copy, and the brick never touches any database for it. Started
  // after the registrar construction because both live on the same governed
  // connection and key material — decode ordering is boot ordering.
  {
    const { startMeshCensus } = await import("../service/mesh-census.js");
    await startMeshCensus().catch((error) =>
      logger.warn(`mesh census start failed (pin affinity resolution degrades to canonical): ${error?.message ?? error}`, { tags: ["core"] }),
    );
  }

  // 9. GracefulShutdown
  const shutdown = new GracefulShutdown(options.serviceName);
  shutdown.addCleanup(async () => { enrollmentLoop?.stop(); });
  shutdown.addCleanup(async () => { registrar.stopHeartbeat(); });
  shutdown.addCleanup(async () => { await registrar.unregister(); });
  shutdown.addCleanup(async () => { await NatsClient.close(); });
  shutdown.addCleanup(async () => { await options.dalClose(); });
  shutdown.addCleanup(async () => { await shutdownTelemetry(); });
  shutdown.addCleanup(async () => { flushLogsSync(); });
  shutdown.addCleanup(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  shutdown.install();

  // 10. onReady callback (consumer business logic) — in degraded mode it
  // is DEFERRED, not lost: subscribers and domain init must not run against
  // a schema whose migrations failed. The deferred init below runs on a
  // successful remediation (admin route or heartbeat auto-recovery) — a
  // reboot without shutdown. Promise-memoized: concurrent unlatch paths
  // share one in-flight init; failure clears it so the next tick retries.
  const ctx: MicroserviceContext = {
    env,
    configLoader,
    natsClient: NatsClient,
    registrar,
    healthCheck,
    server,
    shutdown,
    authConfig,
    apiKeyPort,
    serviceVersion,
    baseUrl,
  };

  deferredOnReady = makeRunOnceInit(async () => {
    if (options.onReady) await options.onReady(ctx);
    // Shared maintenance job — mounted before the census below so its
    // callable is registered in the same payload-schema sweep. Gated by
    // metadata (`needed`): a service with no maintained surface gets no
    // callable and no trigger.
    // Lane-instancing doctrine: a lane instance never mounts background
    // jobs. The lane shares the database and the NATS bus with the machine
    // world — the module's operational machinery (maintenance, revives,
    // sweeps) must run exactly once in that shared world, owned by the
    // machine instance; a lane duplicate would double-fire triggers and
    // steal work non-deterministically. Lane instances exist for
    // HTTP/browser regression — the day a lane must test job behavior, the
    // doctrine grows lane-scoped subjects first.
    const laneInstanced = !!process.env.PRIMEBRICK_LANE;
    if (laneInstanced) {
      logger.info("lane instance — background jobs stay unmounted (the machine instance owns the shared world's operational machinery)", { tags: ["jobs"] });
    }
    if (!laneInstanced && options.partitionMaintenance?.needed) {
      await mountPartitionMaintenanceJob(options.partitionMaintenance);
    } else if (!laneInstanced && options.partitionMaintenance) {
      logger.info(
        "partition_maintenance: no maintained surface in entity registry — job not declared",
        { tags: ["jobs"] },
      );
    }
    // Shared sequence-revive job — same mount contract: the callable is
    // registered in the same payload-schema census; `needed` gates on
    // sequence-surface ownership.
    if (!laneInstanced && options.sequenceRevive?.needed) {
      await mountSequenceReviveJob(options.sequenceRevive);
    } else if (!laneInstanced && options.sequenceRevive) {
      logger.info(
        "sequence_revive: no sequence surface in entity registry — job not declared",
        { tags: ["jobs"] },
      );
    }
    // Self-verification (arch-conformity-center SLICE-C WAVE C4, 2027-01-01):
    // DELIBERATELY outside the laneInstanced gate. The lane-job doctrine
    // exists for WRITE jobs — a lane duplicate would steal work
    // non-deterministically. The sweep is read-only physical SQL and its
    // findings collapse at the intake dedup (actor machine:<module code> —
    // service-level, identical across fleet/lane/HA replicas), so duplicate
    // firing is harmless by construction; and the lane instance is the ONLY
    // place lane code ever runs in dev — gating it out would make the
    // verification untestable in the very lane that builds it. The durable
    // exactly-one-fire semantics plus the intake dedup are two independent
    // collapse mechanisms; either alone suffices.
    try {
      await mountSelfVerifyJob(schemas);
    } catch (err) {
      logger.warn(
        `self_verify: mount failed — verification absent, brick unaffected: ${err instanceof Error ? err.message : err}`,
        { tags: ["jobs"] },
      );
    }
    // Callable census — makeNatsRoutes subscriptions run inside onReady,
    // AFTER the initial register() (NATS routes need a live connection).
    // Any route declared with payload_schema was collected by the
    // callable registry; a second register carries endpoints.callables
    // to the gateway so rule/scheduling pickers see real, subscribed
    // destinations.
    const callables = snapshotCallables();
    if (callables.length > 0) {
      registrarEndpoints.callables = { callables };
      await registrar.register();
    }
  });

  if (!migrationState.degraded) {
    bootInitInFlight = true;
    try {
      await deferredOnReady();
    } finally {
      bootInitInFlight = false;
    }
  } else {
    logger.error(
      `Service '${options.serviceName}' booted DEGRADED (db migration failed) — domain routes 503, init deferred. Remediate via ${MIGRATION_ROUTE_PREFIX}/* (admin) or wait for heartbeat auto-recovery.`,
      { tags: ["core", "db-migration"], error: migrationState.lastError },
    );
  }

  // Heartbeat loop starts LAST: the first heartbeat is immediate and its
  // healthcheck drives migration auto-recovery, which requires
  // `deferredOnReady` assigned (and, on the healthy path, already invoked
  // by the boot itself). Firing it earlier wasted the one heartbeat inside
  // the extraction/measurement window — and in production postponed the
  // self-heal by a full interval for no reason.
  registrar.startHeartbeat();

  return ctx;
}
