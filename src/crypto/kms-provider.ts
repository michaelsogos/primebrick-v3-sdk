/**
 * KMS provider — the custody boundary for field-level encryption (FLE, M1).
 *
 * The KEK (key-encryption-key) NEVER exists in the application: it lives
 * inside the KMS. The app only performs `wrap`/`unwrap` API calls — the
 * master material never transits, never sits in env/config/backups, never
 * in memory beyond the single operation. Vendor access is always behind
 * the `KmsProvider` port — never direct vendor calls in consumer code.
 *
 * First provider: HashiCorp Vault transit engine (self-hosted standard,
 * coherent with Primebrick self-hosted deployments; cloud KMS adapters
 * are future drop-ins behind the same port).
 *
 * Dev/prod posture: Vault dev mode restarts EMPTY every time, so transit
 * provisioning is owned here — `ensureReady()` is the idempotent boot-time
 * setup. The same call is safe in prod (server mode): already-provisioned
 * infrastructure is detected, never mutated.
 */

import { extJsonParse, extJsonStringify } from "../json/ext-json.js";
import { base64ToBytes, bytesToBase64 } from "./random-web.js";

/** Port — the contract every KMS backend implements. */
export interface KmsProvider {
  /** Encrypt key material under the KEK. Returns the self-describing
   *  wrapped blob (Vault shape: `vault:v<N>:<base64>`). */
  wrap(plaintextKey: Uint8Array): Promise<string>;
  /** Decrypt a wrapped blob back to raw key material. */
  unwrap(wrappedKey: string): Promise<Uint8Array>;
  /** Rotate the KEK. Old ciphertext stays decryptable (Vault keeps key
   *  versions); new wraps use the new version. */
  rotateKey(): Promise<void>;
  /** Liveness + key accessibility probe. */
  healthCheck(): Promise<boolean>;
}

/** Network/availability failure — the KMS cannot be reached or answered
 *  5xx. Distinct from logical errors because availability drives the
 *  fail-closed degraded behavior. */
export class KmsUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "KmsUnavailableError";
  }
}

/** Logical KMS failure (4xx, malformed response, missing key). */
export class KmsOperationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "KmsOperationError";
  }
}

export interface VaultTransitConfig {
  /** Base URL, e.g. `http://127.0.0.1:8200`. */
  address: string;
  /** Vault token — a platform bootstrap secret (class `DATABASE_URL`),
   *  NEVER in config_entries: config entries ship inside PG backups and
   *  would defeat the custody chain this provider exists for. */
  token: string;
  /** Transit key name — one KEK per deployment in v1. */
  keyName?: string;
  /** Transit mount path. */
  mountPath?: string;
  /** Per-call timeout ms (default 5000). */
  timeoutMs?: number;
}

export class VaultTransitKmsProvider implements KmsProvider {
  private readonly address: string;
  private readonly token: string;
  private readonly keyName: string;
  private readonly mount: string;
  private readonly timeoutMs: number;

  constructor(config: VaultTransitConfig) {
    this.address = config.address.replace(/\/+$/, "");
    this.token = config.token;
    this.keyName = config.keyName ?? "primebrick-fle-kek";
    this.mount = config.mountPath ?? "transit";
    this.timeoutMs = config.timeoutMs ?? 5000;
  }

  private async vaultFetch(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await fetch(`${this.address}/v1/${path}`, {
        method,
        headers: { "X-Vault-Token": this.token, "Content-Type": "application/json" },
        body: body === undefined ? undefined : extJsonStringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new KmsUnavailableError(`vault unreachable at ${this.address}`, { cause: err });
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (extJsonParse(text) as Record<string, unknown>) : {};
    } catch {
      /* non-json error body — surfaced through status below */
    }
    if (res.status >= 500) {
      throw new KmsUnavailableError(`vault ${method} ${path} → ${res.status}`, { cause: text.slice(0, 200) });
    }
    return { status: res.status, json };
  }

  /** Idempotent boot-time provisioning: transit mount enabled + key present.
   *  Safe on every boot — existing infrastructure is detected, never mutated. */
  async ensureReady(): Promise<void> {
    const mounts = await this.vaultFetch("GET", "sys/mounts");
    const mounted = mounts.status === 200 && typeof mounts.json[`${this.mount}/`] === "object";
    if (!mounted) {
      const enable = await this.vaultFetch("POST", `sys/mounts/${this.mount}`, {
        type: "transit",
        description: "primebrick FLE envelope encryption",
      });
      // 204 = created; 400 with "already in use" = lost a provisioning race — fine.
      const already = extJsonStringify(enable.json).includes("already in use");
      if (enable.status !== 204 && !already) {
        throw new KmsOperationError(`cannot enable transit mount → ${enable.status}: ${extJsonStringify(enable.json).slice(0, 200)}`);
      }
    }
    const key = await this.vaultFetch("GET", `${this.mount}/keys/${this.keyName}`);
    if (key.status === 404) {
      const create = await this.vaultFetch("POST", `${this.mount}/keys/${this.keyName}`, { type: "aes256-gcm96" });
      if (create.status !== 204 && create.status !== 200) {
        throw new KmsOperationError(`cannot create transit key → ${create.status}: ${extJsonStringify(create.json).slice(0, 200)}`);
      }
    } else if (key.status !== 200) {
      throw new KmsOperationError(`cannot read transit key → ${key.status}`);
    }
  }

  async wrap(plaintextKey: Uint8Array): Promise<string> {
    const res = await this.vaultFetch("POST", `${this.mount}/encrypt/${this.keyName}`, {
      plaintext: bytesToBase64(plaintextKey),
    });
    const ciphertext = (res.json?.data as Record<string, unknown> | undefined)?.ciphertext;
    if (res.status !== 200 || typeof ciphertext !== "string") {
      throw new KmsOperationError(`vault wrap failed → ${res.status}: ${extJsonStringify(res.json).slice(0, 200)}`);
    }
    return ciphertext;
  }

  async unwrap(wrappedKey: string): Promise<Uint8Array> {
    const res = await this.vaultFetch("POST", `${this.mount}/decrypt/${this.keyName}`, {
      ciphertext: wrappedKey,
    });
    const plaintext = (res.json?.data as Record<string, unknown> | undefined)?.plaintext;
    if (res.status !== 200 || typeof plaintext !== "string") {
      throw new KmsOperationError(`vault unwrap failed → ${res.status}: ${extJsonStringify(res.json).slice(0, 200)}`);
    }
    return base64ToBytes(plaintext);
  }

  async rotateKey(): Promise<void> {
    const res = await this.vaultFetch("POST", `${this.mount}/keys/${this.keyName}/rotate`);
    if (res.status !== 204 && res.status !== 200) {
      throw new KmsOperationError(`vault rotate failed → ${res.status}: ${extJsonStringify(res.json).slice(0, 200)}`);
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.vaultFetch("GET", `${this.mount}/keys/${this.keyName}`);
      return res.status === 200;
    } catch {
      return false;
    }
  }
}
