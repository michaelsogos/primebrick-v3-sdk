/**
 * NATS subjects and payload types for microservice lifecycle events.
 *
 * Microservices publish these events via NATS. The BE subscribes and
 * persists the state to the `service_registry` table.
 *
 * Flow:
 *   - On startup: microservice publishes `service.register`
 *   - Every 30s: microservice publishes `service.heartbeat`
 *   - On graceful shutdown: microservice publishes `service.unregister`
 *   - On NATS reconnect: microservice publishes immediate `service.heartbeat`
 *
 * The BE also publishes `service.stale` internally (from the stale-detection
 * job) when a service's heartbeat is older than the stale threshold. This is
 * NOT published by microservices — it is a BE-internal event.
 */

export const SERVICE_SUBJECTS = {
  REGISTER: "service.register",
  HEARTBEAT: "service.heartbeat",
  UNREGISTER: "service.unregister",
  STALE: "service.stale",
  /**
   * EXTINCT mechanism (R.50, user-ratified 2026-12-21): nothing in the
   * platform publishes or consumes this subject anymore — convergence
   * after a gateway restart is rendezvous-by-repetition alone (the 30s
   * periodic re-registration, R.48). The constant stays as bus vocabulary
   * so conformance fixtures can publish the legacy frame and measure that
   * new-generation registrars IGNORE it (mixed-fleet strangler window).
   */
  GATEWAY_ONLINE: "service.gateway_online",
  /**
   * Docs-pack hash announcement (R.52) — the channel for pack-serving
   * services that NEVER publish service.register (the backend itself: it
   * IS the registry). Bricks never use it — their hash travels free
   * inside their registration frames; this subject exists solely so the
   * backend can announce on the same pull-on-change contract instead of
   * being polled on a timer.
   */
  DOCS_PACK_ANNOUNCE: "service.docs_pack_announce",
} as const;

/**
 * Hash announcement for non-registering pack servers (R.52) — same
 * pull-on-change semantics as the `docs_pack_hash` field of
 * ServiceRegisterPayload: the AI pulls only when the hash is new or
 * changed. Published on the 30s repetition cadence — rendezvous by
 * repetition covers restarts of either side with zero steady-state cost
 * beyond the tiny frame itself.
 */
export interface ServiceDocsPackAnnouncePayload {
  code: string;
  docs_pack_hash: string;
}

export interface ServiceHealthCheck {
  ok: boolean;
  error?: string;
}

export interface ServiceHeartbeatPayload {
  code: string;
  base_url: string;
  /**
   * Physical replica identity (arch-dynamic-port-fabric S1) — container
   * hostname inside docker, host+boot-suffix on bare metal. Persisted in
   * service_registry.instance_id; tests/consumers use it to force
   * deliverability (pin subjects, proxy pin header). Optional in the type
   * only for mixed-version tolerance — current SDK always sends it.
   */
  instance_id?: string;
  service_version?: string;
  name?: string;
  description?: string;
  author?: string;
  github_repo_url?: string;
  is_behind_scaler: boolean;
  http_healthy: boolean;
  nats_connected: boolean;
  checks: Record<string, ServiceHealthCheck>;
  icon?: string;
  icon_type?: 'url' | 'base64' | 'icon';
  /**
   * Package name from the service's package.json — with `service_version`
   * it forms the canonical identity `{pkg_name}/{version}`
   * (service_registry.pkg_name, log messages).
   */
  pkg_name?: string;
  /**
   * Wave-4 certification proof — present only when the service holds a
   * brick-runtime certificate (signed artifact, enrollment landed). The
   * certificate is the KMS-issued public document; `payload_signature` is
   * ed25519 by the runtime private key over canonicalJson of the payload
   * WITHOUT these two fields. Verification is offline mathematics: cert
   * against the mesh-derived KMS key, signature against the cert's key.
   */
  certificate?: Record<string, unknown>;
  payload_signature?: string;
}

export type LicensingState =
  | "compliant"
  | "compliant-with-obligations"
  | "violations"
  | "undeclared"
  | "invalid-declaration";

/**
 * Boot-time licensing self-declaration summarized from the artifact's
 * pack-time `licensing-manifest.json`. Present only on service.register —
 * registration refreshes the deployed artifact state; heartbeats never repeat it.
 */
export interface LicensingSummary {
  self_license?: string;
  state: LicensingState;
  deps_total: number;
  deps_violations: number;
  deps_asserted: number;
  obligations_count: number;
}

export interface ServiceRegisterPayload extends ServiceHeartbeatPayload {
  endpoints: Record<string, unknown>;
  /**
   * ROOT LEVEL the module belongs to (`part of`) — e.g. 'system' for
   * platform services, 'crm' for the CRM domain. Persisted in
   * `service_registry.part_of`; combined with `code` it derives the
   * module's FE route prefix `/{part_of}/{code}` — every declared
   * route_prefixes entry, nav href and routes entry must live under it
   * (enforced by the BE at registration).
   */
  part_of: string;
  /**
   * DEFAULT-MODULE CLAIM for the service's root level — `true` declares
   * this module as the landing app module of `part_of` (sidebar selects it
   * when the app is chosen → its nav[0].href). The BE applies keep-winner:
   * a claim colliding with a different holder is stored as `false`, never
   * rejected. `false`/absent never downgrades — an admin-set default
   * survives reboots.
   */
  is_default?: boolean;
  /**
   * i18n key for the module's localized display name — resolved by the FE
   * against this service's OWN translation namespace (same contract as
   * nav[].label_key). Persisted in `service_registry.label_key`; every UI
   * surface (breadcrumbs, app launcher, module menus) renders it, falling
   * back to the raw `name` when absent or the key is unresolved.
   */
  label_key?: string;
  /**
   * Capabilities declared in the service's package.json
   * (`"capabilities": [...]`, snake_case lowercase) — e.g.
   * `llm_orchestrator`, `vectorizing_engine`. Persisted by the BE in
   * `service_registry.capabilities` and refreshed at every registration,
   * so the registry always reflects the deployed artifact.
   */
  capabilities?: string[];
  /**
   * Licensing self-declaration evidence summarized at boot from the deployed
   * artifact's pack-time manifest. Absent means the artifact carries no
   * readable licensing manifest — never a registration blocker.
   */
  licensing?: LicensingSummary;
  /**
   * PG schema ownership claim — the service's declared schema list
   * (code constant, validated by `assertValidSchemaList`). The first
   * schema is the owned one.
   * Persisted in `service_registry.schemas`: the BE rejects registration
   * when a claimed schema is owned by a different code, or is one of the
   * platform schemas (the BE's own declared list, e.g.
   * system/public/custom). The claim survives offline/stale rows and is
   * released only by `service.unregister` or admin purge.
   */
  schemas?: string[];
  /**
   * How `code` was resolved (B3 — static service identity):
   * `derived`   — `code === pkg_name` minus the `primebrick-` prefix;
   *               the BE re-derives and rejects on mismatch.
   * `override`  — explicit `"service_code"` declared in the service's
   *               package.json; the BE accepts any valid code.
   * Absent (legacy payloads) is treated as `derived` — a code that does
   * not match its package name must be declared in the artifact.
   */
  code_source?: "derived" | "override";
  /**
   * Docs-pack content hash (R.52) — the pull-on-change key. The brick
   * computes it once per process from `dist/docs-pack/` (content-only:
   * per-file sha256 entries + the openapi artifact, canonically sorted —
   * `generated_at` never participates, so a rebuild without doc edits
   * yields the identical hash) and repeats it in every registration frame
   * at zero marginal cost. The AI pulls the pack ONLY when the announced
   * hash is new or changed — steady state is zero pulls, identical
   * instances cost one pull total, and absent packs declare nothing so
   * they are never even queried.
   */
  docs_pack_hash?: string;
}

export interface ServiceUnregisterPayload {
  code: string;
  base_url: string;
  is_behind_scaler: boolean;
  pkg_name?: string;
  service_version?: string;
}

/**
 * Payload for `service.stale` — published by the BE's stale-detection job
 * when a service's `last_health_check_at` exceeds the stale threshold.
 *
 * This is NOT published by microservices. It is a BE-internal event that
 * allows all BE instances (and their SSE clients) to learn about stale
 * services in real time.
 */
export interface ServiceStalePayload {
  code: string;
  base_url: string;
  is_behind_scaler: boolean;
  /** Status the stale-detection job just assigned: 'stale' or 'offline'. */
  status: string;
  /** ISO 8601 timestamp of the last heartbeat received. */
  last_health_check_at: string;
}

/**
 * Payload shape of the extinct `service.gateway_online` beacon (R.50) —
 * kept for the conformance fixture publishing legacy frames; nothing in
 * the platform emits or consumes it.
 */
export interface ServiceGatewayOnlinePayload {
  /** ISO 8601 timestamp of the gateway boot. */
  at: string;
}
