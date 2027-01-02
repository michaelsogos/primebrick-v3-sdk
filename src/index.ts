/**
 * @primebrick/sdk — Shared microservice infrastructure for Primebrick v3.
 *
 * DB-agnostic via port interfaces (dependency inversion).
 * Depends only on @primebrick/core (env-neutral shared contracts), which it
 * re-exports so consumers get the canonical types through this package.
 *
 * Modules:
 * - ports: ConfigRepositoryPort, ServiceRegistryPort, HealthCheckPort
 * - config: ConfigLoader, IConfigEntity
 * - migrations: boot step via dbPatches (engine lives in @primebrick/dal-pg)
 * - service: ServiceRegistrar, IServiceRegistry
 * - lifecycle: GracefulShutdown
 * - nats: NatsClient
 * - http: createHttpServer, HealthCheck
 * - env: validateEnv, requireEnv
 * - sse: createSseWriter, createSseEventBus, bridgeNatsToSse
 */

// Canonical shared contracts — re-exported so consumers (BE/US/…) get
// entity-meta types, list query types, and decimal through this package.
export * from "@primebrick/core";

// Ports (dependency inversion — consumer implements these)
export { type ConfigRepositoryPort } from "./ports/config-repository-port.js";
export { type ServiceRegistryPort } from "./ports/service-registry-port.js";
export { type HealthCheckPort } from "./ports/health-check-port.js";

// Config
export {
  type IConfigEntity,
  type ConfigType,
  type ConfigTypeMoneyConfig,
  type ConfigTypeUrlConfig,
  type ConfigTypePhoneConfig,
  type ConfigValidation,
  type ConfigValidationRules,
  type ValidationRuleMin,
  type ValidationRuleMax,
  type ValidationRuleUrl,
  type ValidationRuleEmail,
  type ValidationRuleRegex,
} from "./config/iconfig-entity.js";
export { ConfigLoader, STATIC_SERVICE_CONFIG_KEYS, assertWritableConfigKey } from "./config/config-loader.js";
export {
  validateConfigValue,
  ConfigValidationError,
  coerceConfigValue,
  serializeConfigValue,
} from "./config/config-validator.js";
export {
  STRING_DERIVED_TYPES,
  NUMERIC_TYPES,
  TYPE_CAPABILITIES,
  typeCapabilities,
  type BoundsKind,
  type WidgetCapability,
  type ValidationCapabilities,
  type TypeCapabilities,
} from "./config/type-capabilities.js";

// Currency helpers (BE/US only — FE has its own independent copy)
export * from "./currency/index.js";

// Migrations — the engine lives in @primebrick/dal-pg (src/migrations/*).
// The old SDK applyPatches/DatabasePort were deleted (breaking): services
// wire `dbPatches` in createMicroservice and use `primebrick-db` CLI.

// Service registration
export { type IServiceRegistry } from "./service/service-registry.js";
export { ServiceRegistrar, type ServiceRegistrarConfig, type HealthCheckFn } from "./service/service-registrar.js";
export {
  detectPackageIdentity,
  resolveServiceCode,
  setCurrentServiceCode,
  currentServiceCode,
  buildUserAgent,
  type PackageIdentity,
} from "./service/service-identity.js";

export {
  validateNavDeclaration,
  accessNamespace,
  effectiveModuleCode,
  entityPaths,
  PAGE_ROUTE_KINDS,
  SINGULAR_NAV_ALLOWLIST,
} from "./service/nav-declaration.js";
export { validateEventsDeclaration } from "./service/events-declaration.js";
export { validateCallablesDeclaration } from "./service/callables-declaration.js";
export { validateEntitiesDeclaration } from "./service/entities-declaration.js";
export {
  deriveFieldsecurityDeclaration,
  fieldsecurityPermissionsForDeclaration,
  validateFieldsecurityDeclaration,
  type FieldsecurityDeclaration,
} from "./service/fieldsecurity-declaration.js";
export {
  deriveDataInventoryDeclaration,
  validateDataInventoryDeclaration,
  type DataInventoryColumn,
  type DataInventoryDeclaration,
} from "./service/datainventory-declaration.js";
export type { CallableDecl } from "./service/callables-declaration.js";
export {
  DOCS_PACK_CAPABILITY,
  DOCS_PACK_SCHEMA_VERSION,
  parseDocsPackPayload,
  type DocsPackManifest,
  type DocsPackFile,
  type DocsPackPayload,
  type DocsPackContentFile,
} from "./docs-pack/manifest.js";
export {
  buildDocsPack,
  type BuildDocsPackOptions,
  type GenerateDocsFn,
  type GenerateDocsContext,
  type GeneratedDoc,
} from "./docs-pack/build-docs-pack.js";
export { computeDocsPackHash } from "./docs-pack/pack-hash.js";
export { docsPackRouteHandler, DOCS_PACK_ROUTE } from "./docs-pack/serve-docs-pack.js";
export { fetchDocsPack } from "./docs-pack/docs-pack-client.js";
export {
  signInternalRequest,
  verifyInternalRequest,
  isSensitiveInternalHeader,
  SIGNING_HEADERS,
  SIGNATURE_SKEW_MS,
  type VerifiedProvenance,
} from "./auth/http-signing.js";
export { verifyEdgeRequest, type EdgeVerifiedRequest } from "./auth/edge-verification.js";
export { isNonceReplay } from "./auth/nonce-cache.js";
export {
  extractHostFacts,
  extractRemoteFacts,
  extractHostRouteSet,
  walkHostPages,
  routeFromHostFile,
  parseRemoteDispatch,
  type ExtractDeps,
} from "./docs-gen/extract-svelte.js";
export {
  assertWithinRoot,
  collectDocRoutes,
  sheetsFromNav,
  normalizeEntityContext,
  scanRouterCaps,
  loadPermValues,
  routeOp,
  scanRoutes,
  collectCensusOptions,
  mergeTranslationScopes,
  foreignEntitiesFromRegistry,
  claimedRoutesFromRegistry,
  type EvaluatedEntityDecl,
  type EntityContext,
  type ScannedRoute,
  type RouterScanResult,
  type CensusOption,
} from "./docs-gen/collect.js";
export { generatePageDocs, type RenderContext, type RenderReport } from "./docs-gen/render.js";
export { reconcileOrder } from "./docs-gen/order.js";
export {
  docsPackStale,
  emitServiceDocs,
  type EmitServiceDocsInput,
  type EmitServiceDocsResult,
} from "./docs-gen/emit.js";
export {
  loadDocsCompilers,
  loadDocsDbContext,
  applyRemoteFacts,
  applyHostFacts,
  printDocsReport,
  type DocsCompilers,
  type DocsDbContext,
  type DocsPgClient,
  type RegistryRow,
  type RemoteDocsFe,
  type HostDocsFe,
} from "./docs-gen/service-docs.js";
export type {
  SvelteCompilerPort,
  SveltePageFacts,
  ExtractedField,
  ExtractedEndpoint,
  ExtractedNavigation,
  ExtractedWidget,
  ShellEntityDecl,
  RemoteDispatchMap,
  DocRoute,
  DocSheet,
  EntityCaps,
} from "./docs-gen/types.js";
export {
  internalFetch,
  configureInternalClient,
  resetInternalClient,
  type InternalIdentityProvider,
} from "./http/internal-client.js";
export {
  SERVICE_SUBJECTS,
  type ServiceHeartbeatPayload,
  type ServiceRegisterPayload,
  type ServiceUnregisterPayload,
  type ServiceDocsPackAnnouncePayload,
  type ServiceStalePayload,
  type ServiceHealthCheck,
  type LicensingSummary,
  type LicensingState,
} from "./service/service-lifecycle-subjects.js";

// Lifecycle
export { GracefulShutdown, type CleanupFn } from "./lifecycle/graceful-shutdown.js";
export { setProcessInterval } from "./lifecycle/process-registry.js";

// NATS
export {
  NatsClient,
  msgHeader,
  buildMsgHeaders,
  MESH_RETENTION_FLOOR_SECS,
  MESH_RETENTION_CAP_SECS,
  WORK_STREAM_DEFAULT_MAX_AGE_SECS,
  assertWithinMeshRetentionEnvelope,
} from "./nats/nats-client.js";
export {
  MessageKeyProvider,
  setMessageKeyProvider,
  getMessageKeyProvider,
  deriveMessageKey,
  MESSAGE_KEY_PART_A,
  type MessageKeyMaterial,
  type MessageKeyMaterialReader,
} from "./nats/message-key-provider.js";
// Envelope primitives — FABRIC MACHINERY ONLY (resealer + codec + test
// fixtures). Business code publishes/consumes through NatsClient; it never
// seals, opens, or rewraps by hand.
export {
  sealEnvelope,
  openEnvelope,
  rewrapEnvelope,
  isEnvelope,
  type MessageEnvelope,
} from "./nats/message-envelope.js";
export { peekEnvelopeGeneration } from "./nats/message-codec.js";
// Field-level encryption crypto core (FLE, M1) — envelope encryption with
// DEK per data subject wrapped by a KMS-held KEK. Consumers wire the query
// executor (never a pg dependency here) and the KMS config at boot; the
// DAL write/read paths consume sessions — business code never seals by hand.
export {
  type KmsProvider,
  VaultTransitKmsProvider,
  KmsUnavailableError,
  KmsOperationError,
  type VaultTransitConfig,
} from "./crypto/kms-provider.js";
export {
  sealFieldValue,
  openFieldValue,
  isFieldCiphertext,
  parseFieldCiphertext,
  ERASED_SENTINEL,
  FIELD_CRYPTO_VERSION,
  FieldIntegrityViolationError,
  FieldCiphertextFormatError,
  type ParsedFieldCiphertext,
} from "./crypto/field-crypto.js";
export {
  cryptoKeysDdl,
  PgCryptoKeyStore,
  type CryptoKeyRow,
  type QueryExecutor,
} from "./crypto/crypto-keys.js";
export {
  FieldCryptoService,
  FieldCryptoSession,
  FieldKeyDestroyedError,
  type FieldCryptoServiceDeps,
} from "./crypto/field-crypto-service.js";
// ed25519 signature primitives — the TypeScript reference implementation of
// the `signature-ed25519` fabric contract (module certification program):
// brick provenance signing, install-time verification, boot challenge-response.
// Byte-exact across languages by contract — verify here what python/rust signed.
export {
  ed25519PublicFromSeed,
  ed25519Sign,
  ed25519Verify,
  ed25519FingerprintHex,
  Ed25519InputError,
} from "./crypto/ed25519-web.js";

// Brick enrollment — wave-3 module certification (arch-module-certification.md
// §9): runtime-key certification after proof. The plaintext core-NATS seam on
// the hardcoded `service.enroll` subject is governed by construction — the
// message codec is never involved because nothing secret ever transits.
export {
  ENROLL_SUBJECT,
  ENROLL_QUEUE,
  CERT_SIGNING_PURPOSE,
  REGISTRY_SIGNING_PURPOSE,
  generateRuntimeKeypair,
  deriveBrickCertSeed,
  deriveRegistrySignSeed,
  artifactHashOfManifest,
  verifyManifestSignature,
  authorFingerprintOfManifest,
  signCertificate,
  verifyCertificateOffline,
  signRowContent,
  verifyRowContent,
  signEnrollmentPop,
  verifyEnrollmentPop,
  buildEnrollmentRequest,
  signServicePayload,
  verifyServicePayloadProof,
  enrollmentRequest,
  enrollmentSubscribe,
  type BrickManifestShape,
  type EnrollmentRequest,
  type EnrollmentResponse,
  type EnrollmentRejectionCode,
  type BrickRuntimeCertificate,
} from "./brick/enrollment.js";
export {
  readBrickManifest,
  startEnrollmentLoop,
  type RuntimeIdentity,
  type RuntimeIdentityHolder,
} from "./brick/runtime-identity.js";
export {
  ENTITY_EVENTS_FILTER,
  ENTITY_EVENTS_MAX_AGE_SECS,
  ENTITY_EVENTS_MAX_MSGS_PER_SUBJECT,
  ENTITY_EVENTS_STREAM,
  ENTITY_EVENT_PAYLOAD_SCHEMA,
  ensureEntityEventsStream,
  entityEventPayloadSchema,
  entityEventSubject,
  makeNatsEntityEventPort,
  makeDomainEventEmitter,
  deriveModuleEventsDecl,
  wireEntityEventEmission,
  type DomainEventEmitInput,
  type DomainEventEmitter,
  type DomainEventParser,
  type DomainEventSource,
  type DomainEventSourceMap,
  type EntityEvent,
  type EntityEventDraft,
  type EntityEventPort,
} from "./nats/entity-events.js";
export {
  makeNatsRoutes,
  makeNatsRequestRoute,
  callNats,
  serviceLaneVerify,
  type CallablePayloadContract,
  type NatsRoute,
  type NatsRequestRoute,
  type NatsRouteContext,
  type NatsRouteVerify,
  type NatsRouterDeps,
} from "./nats/nats-routes.js";
export {
  dueLaneVerify,
  forwardAuthHeaders,
  forwardedActor,
  JOB_SCHEDULE_HEADERS,
  JOB_STREAM_SUBJECTS,
} from "./nats/job-schedule.js";
export {
  declareSystemJobs,
  retractSystemJobs,
  rearmSystemJobs,
  JOB_TRIGGERS_MATERIALIZE_SUBJECT,
  JOB_TRIGGERS_RETRACT_SUBJECT,
  JOB_TRIGGERS_REARM_SUBJECT,
  type SystemJobDecl,
  type MaterializeResult,
  type RetractRearmResult,
} from "./nats/system-jobs.js";
export {
  JOB_RUN_ID_HEADER,
  JOB_SCHEDULE_SUBJECT_HEADER,
  JOB_TRIGGER_ID_HEADER,
  jobResultSubject,
  type JobResultMessage,
} from "./nats/job-contract.js";

export {
  SecretVault,
  SecretVaultReader,
  MESSAGE_KEY_MATERIAL_REF,
  MESSAGE_KEY_MATERIAL_POLICY,
  type VaultSecretRef,
  type VaultEntryPolicy,
  type VaultGenerations,
  type SqlPoolPort,
  type SqlClientPort,
  type SqlQueryResult,
  VAULT_SUBJECTS,
} from "./secrets/secret-vault.js";


// HTTP
export { createHttpServer, resolveHttpBindHost, type HttpServerOptions } from "./http/http-server.js";
export {
  makeRpcRouter,
  parseCookieHeader,
  composeRouteHandlers,
  brandRouteHandler,
  isFactoryRouteHandler,
  ValidationError,
  OAuthError,
  type RpcRoute,
  type RpcRouteContext,
  type RpcRouteTraffic,
  type TrafficKeyContext,
  type RpcRouterDeps,
  type RouteHandler,
} from "./http/rpc-router.js";
export {
  makeRedisTrafficPort,
  readSecurityRateLimitConfig,
  deriveTrafficIpKey,
  TrafficConfigError,
  type TrafficClass,
  type TrafficConsumeInput,
  type TrafficConsumeResult,
  type TrafficPort,
  type SecurityRateLimitConfig,
} from "./http/traffic/rate-limit.js";
export {
  makeEntityRouter,
  parseBracketQuery,
  type EntityRouterConfig,
  type EntityMetaCarrier,
  type EntityServiceLike,
  type EntityActionMeta,
} from "./http/entity-router.js";
export {
  deriveCheckExistsGroups,
  validateCheckExistsFilters,
  type CheckExistsFilter,
} from "./http/check-exists.js";
export {
  entityFieldValidator,
  type EntityFieldValidatorOptions,
} from "./http/entity-field-validator.js";
export {
  streamEntityExport,
  defaultExportColumns,
  exportFieldMetadata,
  ianaHelperFields,
  type EntityExportConfig,
  type EntityExportQuery,
} from "./http/entity-export.js";
export {
  withMassExportDetection,
  reportMassExport,
  massExportThreshold,
  filterKeysOf,
  ANOMALY_REPORT_SUBJECT,
  type MassExportAnomalyReport,
  type MassExportDetectionContext,
  type AnomalySeverity,
} from "./http/mass-export-detection.js";
export {
  exportDataWithTemplate,
  exportDataWithTemplateToStream,
} from "./export/index.js";
export {
  derivePullMetaFrame,
  writeEntityPullStream,
  consumeEntityPull,
  type PullMetaFrame,
  type PullRowFrame,
  type PullEndFrame,
  type PullFrame,
  type ConsumedPull,
} from "./export/pull-stream.js";
export type {
  ExportConfig,
  ExportFieldMetadata,
  ExportFieldMapping,
  ExportFileType,
  ExportOutputPaths,
  ExportOutputStreams,
} from "./export/types.js";
export {
  mapDalError,
  type MappedDalError,
  type Rfc7807Body,
} from "./errors/dal-error-mapper.js";
export { HealthCheck, type HealthCheckResult } from "./http/health-check.js";
export { type HealthResponse } from "./http/health-response.js";
export {
  buildOpenApiSpec,
  entityCrudSpec,
  rpcSpec,
  makeOpenApiHandler,
  operationIdFor,
  type JsonSchema,
  type OpenApiRouteDoc,
  type RpcRouteOpenApi,
  type EntityCrudOp,
  type OpenApiSpecInput,
} from "./http/openapi.js";
export {
  makeServiceRoutes,
  type EntityRouteDecl,
  type ServiceRoutesHandler,
  type ServiceRoutesInput,
} from "./http/service-routes.js";
export {
  deriveEntityNav,
  potUnassignedNavLeaves,
  type DeriveEntityNavOpts,
  type PotUnassignedNavLeavesOpts,
} from "./http/derive-entity-nav.js";
export {
  mergeBuiltinNav,
  builtinNavContributions,
  type BuiltinNavContribution,
} from "./http/builtin-entities.js";

// Lifecycle — startup logging
export { logModuleStartup, logServiceStartup, pgServerBanner, type SqlVersionProbe } from "./lifecycle/startup-logger.js";

// Lifecycle — async structured logger + console bridge
export {
  logger,
  installConsoleBridge,
  setLogOptions,
  getLogOptions,
  setOtelLogSink,
  flushLogsSync,
  type LogLevel,
  type LogFormat,
  type LogMeta,
} from "./lifecycle/logger.js";

// Telemetry — OpenTelemetry init/restart + propagation helpers
export {
  initTelemetry,
  restartTelemetry,
  shutdownTelemetry,
  getTelemetryConfig,
  injectTraceHeaders,
  extractTraceContext,
  extractNatsContext,
  fetchTraced,
  natsCarrier,
  recordCarrier,
  emitSecurityFinding,
  type SecurityFindingSeverity,
  type TelemetryConfig,
} from "./telemetry/otel.js";

// Microservice bootstrap builder — eliminates ~140 lines of boilerplate
export {
  createMicroservice,
  readServiceVersion,
  type MicroserviceOptions,
  type MicroserviceContext,
} from "./microservice/create-microservice.js";

// Shared partition/retention maintenance system job (callable +
// materialize) — produced by dal-pg's makePartitionMaintenanceJob.
export {
  mountPartitionMaintenanceJob,
  type PartitionMaintenanceJob,
} from "./microservice/partition-maintenance-job.js";

// Sequence-revive system job — the `<svc>.sequence_revive` callable +
// system-trigger materialize, produced by dal-pg's makeSequenceReviveJob.
export {
  mountSequenceReviveJob,
  type SequenceReviveJob,
} from "./microservice/sequence-revive-job.js";

// Callable census snapshot — manual booters (the BE owns its registry row
// and never sends service.register) re-assert endpoints.callables after
// mounting, mirroring the createMicroservice double-register.
export { snapshotCallables } from "./nats/callable-registry.js";

// DB migration boot step + db_patch remediation surface (step 2.5)
export {
  runDbMigrationStep,
  type DbMigrationBootOptions,
  type ServiceDbMigrationOptions,
  type DbMigrationEnginePort,
  type MigrationBootState,
  type MigrationRunResultLike,
  type MigrationEngineOptsLike,
} from "./microservice/db-migration-step.js";
export {
  makeDbMigrationRouteHandler,
  MIGRATION_ROUTE_PREFIX,
} from "./http/migration-routes.js";

// Env validation
export { validateEnv, requireEnv, type EnvSchema, type EnvValidationResult } from "./env/env-validator.js";
export { assertDbEnv, assertValidSchemaList, type DbEnv } from "./env/db-env.js";

// Ext-JSON — BigInt-safe JSON serialization/deserialization (BE/US only, NOT for FE)
export {
  extJsonStringify,
  extJsonParse,
  extJsonMiddleware,
  extJsonBodyParser,
} from "./json/ext-json.js";

// Cache — best-effort Redis cache layer (BE/US; DAL is NOT involved)
// The SDK owns the cache abstraction, decorators, key builder, withCache wrapper, and
// the Redis implementation. The DAL is untouched — entity metadata is read via
// Reflect.getMetadata (standard JS reflection API, no import from the DAL).
export {
  type CachePort,
  CacheKeyBuilder,
} from "./cache/cache-port.js";
export {
  Cached,
  CacheKey,
  isEntityCached,
  getEntityCacheTtl,
  getCacheKeyProperty,
} from "./cache/cache-decorators.js";
export {
  withCache,
  type CacheableRepository,
  type CacheLogger,
} from "./cache/cached-repository.js";
export { RedisCachePort } from "./cache/redis-cache-port.js";
export { createRedisClient, closeRedisClient, getRedisClient } from "./cache/redis-client.js";
export { getRedisInfo, type RedisInfo } from "./cache/redis-info.js";
export {
  initCacheFromSharedConfig,
  type CacheBootstrapResult,
} from "./cache/cache-bootstrap.js";
export { createRedisHealthCheck } from "./cache/cache-health.js";
export {
  setSdkCachePort,
  getSdkCachePort,
  getSdkRedisInfo,
  resetSdkCachePort,
} from "./cache/cache-port-holder.js";
export { type CacheEntry, type CacheResponseMeta } from "./cache/cache-entry.js";
export {
  computeETag,
  computeVersionETag,
  wrapCacheEntry,
  etagMatches,
} from "./cache/etag.js";
export {
  CACHE_HEADERS,
  CACHE_CONTROL_CACHED,
  type CacheScope,
} from "./cache/cache-headers.js";

// Shared config — NATS `config.get` protocol for BE→microservice config sharing
export {
  type SharedConfig,
  type TelemetrySharedConfig,
  type ConfigChangedPayload,
  SHARED_CONFIG_SUBJECT,
  CONFIG_CHANGED_SUBJECT,
  subscribeSharedConfig,
  fetchSharedConfig,
  subscribeConfigChanged,
  setSharedConfig,
  getSharedConfig,
} from "./config/shared-config.js";

// Auth — framework-agnostic auth for HTTP + NATS (BE + microservices)
export * from "./auth/index.js";

// SSE — Server-Sent Events infrastructure (BE only)
// Provides the writer, event bus, and NATS bridge for SSE endpoints.
// @see docs/user-guide/sse-standard.mdx for the full SSE development standard.
export { createSseWriter, SSE_HEADERS } from "./sse/sse-writer.js";
export { createSseEventBus } from "./sse/sse-event-bus.js";
export { bridgeNatsToSse, type NatsSseBridgeMapping } from "./sse/nats-sse-bridge.js";
export type {
  SseEvent,
  SseWriter,
  SseEventBus,
  SseEventBusSubscription,
} from "./sse/types.js";

// Presence & collaboration — real-time awareness for shared entities (BE only)
// Provides the presence port, Redis implementation, NATS subject builders, and
// shared types. The BE combines these with the SSE primitives above to expose
// collaboration SSE endpoints. See docs/user-guide/collaboration.mdx.
export * from "./presence/types.js";
export { type PresencePort } from "./presence/presence-port.js";
export { RedisPresencePort } from "./presence/redis-presence-port.js";
export {
  makeMarkerAuditPort,
  type MarkerAuditPort,
  type MarkerAuditParams,
} from "./presence/marker-audit-port.js";
export {
  presenceSubject,
  entityChangedSubject,
  publishPresence,
  publishEntityChanged,
} from "./presence/nats-subjects.js";

// Translations — framework-agnostic i18n service + cache helpers (BE only)
// DB-agnostic: the BE resolves entity metadata (schema, qualified table name)
// and passes it to the service. PG builds the dict via jsonb_object_agg.
export * from "./translations/index.js";

// ── FLE mesh custody (feature-field-security-fle M2) ────────────────────
export { InternalKmsProvider, FleCustodyUnsealedError } from "./kms/internal-kms-provider.js";
export type { MeshRootStore } from "./kms/internal-kms-provider.js";
export { RedisMeshRootStore, KMS_MESH_RENDEZVOUS_KEY } from "./kms/redis-mesh-root-store.js";
export { MeshDekCustody, FleKeyDestroyedError } from "./kms/dek-custody.js";
export { syncMeshFromInfra, anchorExistsPg, maxAnchorGenerationPg, type MeshSyncPorts, type MeshSyncOutcome } from "./kms/mesh-client-sync.js";
export { parseWrappedBlob, buildWrappedBlob, WrappedBlobFormatError } from "./kms/mesh-blob-format.js";
export { encodeMeshWindow, decodeMeshWindow } from "./kms/mesh-payload.js";
export { sweepCryptoKeys, type SweepPorts, type SweepOutcome } from "./kms/sweep-crypto-keys.js";
export { readActiveRotation, schemaHasStaleRows, type ActiveRotation } from "./kms/rotation-state.js";
export { wireRotationSweep, type RotationSweepWiringPorts } from "./kms/rotation-sweep-wiring.js";

// ─── Vault (config-secret custody — arch-vault-kms lane M10-slice) ──────────
export { VaultSecrets, VaultSecretMissingError, vaultSubject } from "./vault/vault-secrets.js";
export type { VaultSecretsDeps, VaultSqlExecutor, VaultDekResolver, VaultEntryRow } from "./vault/vault-secrets.js";
export { setVaultSecrets, getVaultSecrets, peekVaultSecrets } from "./vault/vault-holder.js";
export { newUuidV7 } from "./service/uuid-v7.js";
export { bootVaultSecrets, migrateAndEnforceDeclarations, VAULT_ROTATED_SUBJECT } from "./microservice/vault-boot.js";
export type { VaultSecretDeclaration, VaultBootDeps, VaultBootNatsPort } from "./microservice/vault-boot.js";

export * from "./service/instance-identity.js";
export { runWithPinChain, isPinChainActive } from "./service/pin-context.js";
export { censusHasAffinityInstance, meshCensusSnapshot, startMeshCensus } from "./service/mesh-census.js";
