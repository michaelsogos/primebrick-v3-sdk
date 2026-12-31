import { joinPath } from "../path/path-utils.js";

// require-probe (bun-native ESM, R.26 option A): the docs-pack capability
// check is a boot-once existence probe inside the sync constructor — the
// require throw IS the probe, no async conversion of the constructor needed.
declare const require: (id: string) => unknown;
import { NatsClient } from "../nats/nats-client.js";
import { DOCS_PACK_CAPABILITY } from "../docs-pack/manifest.js";
import { computeDocsPackHash } from "../docs-pack/pack-hash.js";
import { callNats } from "../nats/nats-routes.js";
import { detectPackageIdentity } from "./service-identity.js";
import { logger } from "../lifecycle/logger.js";
import {
  SERVICE_SUBJECTS,
  type ServiceRegisterPayload,
  type ServiceHeartbeatPayload,
  type ServiceUnregisterPayload,
  type ServiceHealthCheck,
  type LicensingSummary,
} from "./service-lifecycle-subjects.js";
import { getInstanceId } from "./instance-identity.js";
import { signServicePayload } from "../brick/enrollment.js";
import type { RuntimeIdentity } from "../brick/runtime-identity.js";

export interface ServiceRegistrarConfig {
  serviceCode: string;
  baseUrl: string;
  endpoints: Record<string, unknown>;
  /**
   * Root level this module is part of (e.g. 'system', 'crm') — sent as
   * `part_of` in service.register; the module's FE routes must live under
   * `/{part_of}/{serviceCode}`.
   */
  partOf: string;
  /**
   * Default-module claim for `partOf` — `true` asks the BE to mark this
   * service as its root level's landing module. Keep-winner on conflict;
   * absent/false never downgrades a stored flag.
   */
  isDefault?: boolean;
  /**
   * i18n key for the module's localized display name — sent as `label_key`
   * in service.register; resolved against this service's own translation
   * namespace by every UI surface (fallback: raw `name`).
   */
  labelKey?: string;
  heartbeatIntervalMs?: number;
  /**
   * Wave-4 certification: when provided, every register/heartbeat payload
   * carries the brick-runtime certificate plus the ed25519 proof by the
   * runtime private key. The closure reads a mutable holder — enrollment
   * lands asynchronously after boot (self-heal loop), so certification
   * simply appears at the tick after it lands, never blocking boot.
   */
  identityProvider?: () => RuntimeIdentity | undefined;
  name?: string;
  description?: string;
  author?: string;
  github_repo_url?: string;
  service_version?: string;
  is_behind_scaler?: boolean;
  icon?: string;
  icon_type?: 'url' | 'base64' | 'icon';
  /**
   * API gateway base URL (the BE, e.g. `http://localhost:3001`) — used only
   * as a log tag on lifecycle messages so the target of registration and
   * heartbeats is visible on the service's stdout.
   */
  gatewayUrl?: string;
  /**
   * Absolute path of the built docs pack (e.g. `dist/docs-pack`). When it
   * contains a manifest.json, the `docs_pack` capability is added to the
   * registration automatically — no package.json edit needed.
   */
  docsPackDir?: string;
  /**
   * PG schema ownership claim — the service's declared schema list
   * (code constant, validated by `assertValidSchemaList`, first = owned
   * schema). Sent in
   * `service.register` → persisted in `service_registry.schemas` so the
   * BE can enforce one-module-one-schema (`SCHEMA_OWNERSHIP_CONFLICT`).
   */
  schemas?: string[];
  /**
   * Licensing self-declaration summary read from the deployed artifact's
   * pack-time licensing manifest. Sent only on service.register; absent
   * means no readable manifest and never blocks registration.
   */
  licensing?: LicensingSummary;
  /**
   * How `serviceCode` was resolved: `"override"` when package.json
   * declares an explicit `service_code`, else `"derived"` (package name
   * minus `primebrick-`). Wired by create-microservice — the BE
   * re-derives `derived` codes and rejects mismatches.
   */
  codeSource?: "derived" | "override";
}

/**
 * Health check function — returns the result of local health checks
 * (DB ping, NATS connectivity, etc.). The microservice injects this
 * so the registrar can include health status in heartbeats.
 */
export type HealthCheckFn = () => Promise<{
  http_healthy: boolean;
  checks: Record<string, ServiceHealthCheck>;
}>;

/**
 * Registers a microservice via NATS lifecycle events and maintains
 * a heartbeat.
 *
 * NATS-based: publishes to service.register / service.heartbeat /
 * service.unregister subjects. The BE subscribes and persists to the
 * `service_registry` table. The microservice never touches the DB directly.
 *
 * The healthCheckFn is called on each heartbeat to include the current
 * health status (HTTP + NATS + custom checks).
 */
function docsPackManifestExists(docsPackDir: string): boolean {
  try {
    require(joinPath(docsPackDir, "manifest.json"));
    return true;
  } catch {
    return false;
  }
}

export class ServiceRegistrar {
  private readonly config: Required<ServiceRegistrarConfig>;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pkgName: string;
  private capabilities?: string[];
  // Docs-pack content hash (R.52): computed lazily on first payload build
  // and memoized for the process lifetime — the pack is a build artifact,
  // immutable while the process runs, so re-reading it per frame would be
  // pure waste. `undefined` (absent pack) is memoized too: a pack never
  // materializes mid-process.
  private docsPackHashPromise: Promise<string | undefined> | null = null;

  constructor(
    private readonly nats: typeof NatsClient,
    config: ServiceRegistrarConfig,
    private readonly healthCheckFn?: HealthCheckFn,
  ) {
    // Auto-derive name/version from package.json — the registry row must
    // always carry real identity (it feeds service_registry).
    const pkg = detectPackageIdentity();
    this.pkgName = pkg.name;
    this.capabilities = pkg.capabilities;
    // Auto-capability: a service that ships a built docs pack (dist/docs-pack/
    // manifest.json next to the running entry) declares docs_pack without any
    // manual config — the AI service pulls it on registration.
    if (
      config.docsPackDir &&
      docsPackManifestExists(config.docsPackDir) &&
      !(this.capabilities ?? []).includes(DOCS_PACK_CAPABILITY)
    ) {
      this.capabilities = [...(this.capabilities ?? []), DOCS_PACK_CAPABILITY];
    }
    this.config = {
      heartbeatIntervalMs: 30000,
      is_behind_scaler: false,
      name: pkg.name,
      description: undefined,
      author: undefined,
      github_repo_url: undefined,
      service_version: pkg.version,
      icon: undefined,
      icon_type: undefined,
      ...config,
    } as Required<ServiceRegistrarConfig>;
  }

  /**
   * Register with the BE via NATS request/reply (`service.register` is a
   * correlation-reply endpoint). Stateless by design: retries every 5s until
   * the BE acknowledges — a service that never registers does not exist to
   * the system, so this method only resolves on ack.
   */
  async register(): Promise<void> {
    const payload = await this.buildRegisterPayload();
    const ref = `${this.pkgName}/${this.config.service_version ?? "?"}`;
    const gwTag = this.config.gatewayUrl;
    logger.info(`Registering ${ref} — attempt 1`, { tags: gwTag ? ["core", gwTag] : ["core"] });
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.attemptRegister(payload);
      if (outcome.acked) {
        logger.done(
          `The service ${ref} has been successfully registered after ${attempt} attempt${attempt === 1 ? "" : "s"}`,
          { tags: gwTag ? ["core", gwTag] : ["core"] },
        );
        return;
      }
      if (outcome.kind === "rejected") {
        logger.warn(
          `service.register rejected by BE — ${outcome.error ?? "no ack"} — retrying in 5s`,
          { tags: gwTag ? ["core", gwTag] : ["core"], attempt },
        );
      } else {
        // timeout / no responders (BE down) — keep retrying
        logger.warn(
          `Registering ${ref} — attempt ${attempt + 1} in 5s (${outcome.error ?? "unknown"})`,
          { tags: gwTag ? ["core", gwTag] : ["core"], attempt: attempt + 1 },
        );
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  private getDocsPackHash(): Promise<string | undefined> {
    if (!this.docsPackHashPromise) {
      this.docsPackHashPromise = this.config.docsPackDir
        ? computeDocsPackHash(this.config.docsPackDir)
        : Promise.resolve(undefined);
    }
    return this.docsPackHashPromise;
  }

  /**
   * Wave-4 proof attachment — the ONE seam where certification enters the
   * wire. The payload is signed verbatim BEFORE the proof fields are added;
   * the verifier strips exactly `certificate`+`payload_signature` and
   * verifies the rest byte-for-byte. Absent identity (unsigned artifact or
   * enrollment still in flight) the payload travels unsigned — observe-mode
   * by construction, the gate decision lives in the verifier never here.
   */
  private async attachProof<T extends Record<string, unknown>>(payload: T): Promise<T> {
    const identity = this.config.identityProvider?.();
    if (!identity) return payload;
    const signature = await signServicePayload(payload as Record<string, unknown>, identity.seed);
    return {
      ...payload,
      certificate: identity.certificate as unknown as Record<string, unknown>,
      payload_signature: signature,
    };
  }

  private async buildRegisterPayload(): Promise<ServiceRegisterPayload> {
    const { http_healthy, checks } = await this.runHealthChecks();
    const docsPackHash = await this.getDocsPackHash();
    return this.attachProof({
      code: this.config.serviceCode,
      base_url: this.config.baseUrl,
      instance_id: getInstanceId(),
      endpoints: this.config.endpoints,
      part_of: this.config.partOf,
      is_default: this.config.isDefault,
      label_key: this.config.labelKey,
      service_version: this.config.service_version,
      name: this.config.name,
      description: this.config.description,
      author: this.config.author,
      github_repo_url: this.config.github_repo_url,
      is_behind_scaler: this.config.is_behind_scaler,
      icon: this.config.icon,
      icon_type: this.config.icon_type,
      http_healthy,
      nats_connected: this.nats.isConnected(),
      checks,
      pkg_name: this.pkgName,
      capabilities: this.capabilities,
      schemas: this.config.schemas ?? [],
      code_source: this.config.codeSource,
      ...(this.config.licensing ? { licensing: this.config.licensing } : {}),
      ...(docsPackHash ? { docs_pack_hash: docsPackHash } : {}),
    });
  }

  /**
   * One single registration attempt — never retries. Returns the outcome
   * shape instead of throwing so both the boot retry loop and the periodic
   * re-registration tick can branch without exception plumbing.
   */
  private async attemptRegister(
    payload: ServiceRegisterPayload,
  ): Promise<{ acked: boolean; kind: "rejected" | "unreachable"; error?: string }> {
    try {
      const ack = await callNats<{ registered?: boolean; error?: string }>(
        SERVICE_SUBJECTS.REGISTER,
        payload,
        { timeoutMs: 3000, natsClient: this.nats },
      );
      if (ack?.registered) return { acked: true, kind: "rejected" };
      return { acked: false, kind: "rejected", error: ack?.error ?? "no ack" };
    } catch (error) {
      return { acked: false, kind: "unreachable", error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Periodic re-registration — the rendezvous-by-repetition mechanism
   * (R.48, user-ratified over any durable beacon): every heartbeat interval
   * tick re-fires one single-shot registration on the fixed service.register
   * queue subject. Whoever answers is the live gateway — lancelot or any
   * copy — regardless of its ephemeral HTTP port, because registration never
   * travels over HTTP. A lost cycle is irrelevant by construction: the next
   * tick converges. Success is silent (routine maintenance, every 30s
   * forever); failure logs once per cycle like the heartbeat does.
   */
  private async periodicReregister(): Promise<void> {
    if (this.reregisterInFlight) return;
    this.reregisterInFlight = true;
    const gwTag = this.config.gatewayUrl;
    try {
      const payload = await this.buildRegisterPayload();
      const outcome = await this.attemptRegister(payload);
      if (!outcome.acked) {
        logger.warn(
          `periodic re-registration failed (${outcome.kind}: ${outcome.error ?? "unknown"}) — next tick retries`,
          { tags: gwTag ? ["core", gwTag] : ["core"] },
        );
      }
    } catch (error) {
      logger.warn(
        `periodic re-registration error (${error instanceof Error ? error.message : String(error)}) — next tick retries`,
        { tags: gwTag ? ["core", gwTag] : ["core"] },
      );
    } finally {
      this.reregisterInFlight = false;
    }
  }

  private reregisterInFlight = false;

  async sendHeartbeat(): Promise<void> {
    try {
      const { http_healthy, checks } = await this.runHealthChecks();
      const payload: ServiceHeartbeatPayload = await this.attachProof({
        code: this.config.serviceCode,
        base_url: this.config.baseUrl,
        instance_id: getInstanceId(),
        service_version: this.config.service_version,
        name: this.config.name,
        description: this.config.description,
        author: this.config.author,
        github_repo_url: this.config.github_repo_url,
        is_behind_scaler: this.config.is_behind_scaler,
        icon: this.config.icon,
        icon_type: this.config.icon_type,
        http_healthy,
        nats_connected: this.nats.isConnected(),
        checks,
        pkg_name: this.pkgName,
      });
      await this.nats.publishEphemeralLossy(SERVICE_SUBJECTS.HEARTBEAT, payload);
    } catch (error) {
      logger.error(`Heartbeat error for ${this.config.serviceCode}`, { tags: ["core"], error: error });
    }
  }

  async unregister(): Promise<void> {
    const payload: ServiceUnregisterPayload = {
      code: this.config.serviceCode,
      base_url: this.config.baseUrl,
      is_behind_scaler: this.config.is_behind_scaler,
      pkg_name: this.pkgName,
      service_version: this.config.service_version,
    };
    await this.nats.publishEphemeralLossy(SERVICE_SUBJECTS.UNREGISTER, payload);
    logger.info(`Unregistered ${this.config.serviceCode} via NATS`, { tags: ["core"] });
  }

  /**
   * Start the heartbeat loop. The first heartbeat is sent immediately —
   * the register ack already proved the BE is listening, so there's no
   * reason to wait a full interval before the BE sees fresh health data.
   * Every interval tick also re-fires one single-shot registration
   * (rendezvous by repetition, R.48): the first re-registration lands one
   * full interval after boot — never on the immediate first heartbeat,
   * which would duplicate the registration that just succeeded.
   */
  startHeartbeat(): ReturnType<typeof setInterval> {
    const gwTag = this.config.gatewayUrl;
    void this.sendHeartbeat().then(() => {
      logger.info(`First heartbeat sent to api gateway`, { tags: gwTag ? ["core", gwTag] : ["core"] });
    });
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat();
      void this.periodicReregister();
    }, this.config.heartbeatIntervalMs);
    return this.heartbeatTimer;
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async runHealthChecks(): Promise<{ http_healthy: boolean; checks: Record<string, ServiceHealthCheck> }> {
    if (this.healthCheckFn) {
      return this.healthCheckFn();
    }
    // Default: assume healthy if we can publish (NATS is connected)
    return {
      http_healthy: true,
      checks: {},
    };
  }
}
