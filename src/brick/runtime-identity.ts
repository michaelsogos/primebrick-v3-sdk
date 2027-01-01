/**
 * brick/runtime-identity — the wave-4 boot-time credential holder
 * (arch-module-certification.md §11): the brick generates its runtime
 * keypair in-process at boot, enrolls against galahad over the governed
 * plaintext seam, and holds the resulting certificate in volatile memory
 * — never persisted, never traveling. The identity feeds the registration
 * and heartbeat signing: the certificate becomes the continuous credential
 * of the running service.
 *
 * Self-heal doctrine (zero-instance): galahad may be down at cold boot —
 * enrollment never blocks boot and never throws; the loop retries with a
 * fixed cadence until the certificate lands, and re-enrolls when the mesh
 * rotates (the certificate is pinned to the mesh generation at issuance).
 * Every enrollment writes an audit row in galahad, so the loop enrolls
 * exactly once per boot plus once per rotation — never periodic churn.
 */
import { readFileSync, writeFileSync, mkdirSync, linkSync, unlinkSync, renameSync, existsSync, chmodSync, openSync, fsyncSync, closeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { joinPath } from "../path/path-utils.js";
import { extJsonParse, extJsonStringify } from "../json/ext-json.js";
import { logger } from "../lifecycle/logger.js";
import {
  generateRuntimeKeypair,
  runtimeKeypairFromSeed,
  buildEnrollmentRequest,
  enrollmentRequest,
  type BrickRuntimeCertificate,
} from "./enrollment.js";
import { bytesToBase64, base64ToBytes } from "../crypto/random-web.js";

export interface RuntimeIdentity {
  /** The ed25519 seed — sign-only, never serialized, never leaves the process. */
  seed: Uint8Array;
  certificate: BrickRuntimeCertificate;
}

export interface RuntimeIdentityHolder {
  /** Current identity — undefined until the first successful enrollment. */
  current(): RuntimeIdentity | undefined;
  /** Stop the retry loop (shutdown hygiene). */
  stop(): void;
}

const ENROLL_RETRY_MS = 15000;
const MANIFEST_FILENAME = "brick-manifest.json";

/** Read the signed brick manifest from the artifact root — the SAME
 *  convention as the docs pack (process.cwd() is the service root in every
 *  deployment geometry). Returns null when the artifact is unsigned: an
 *  unsigned artifact simply never certifies — observe-mode by construction. */
export function readBrickManifest(cwd: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(joinPath(cwd, MANIFEST_FILENAME), "utf8");
    const parsed = extJsonParse<Record<string, unknown>>(raw);
    if (typeof parsed !== "object" || parsed === null || typeof parsed.brick !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

// ─── wave-6 private-volume persistence ────────────────────────────────────
// The ratified custody doctrine (arch-module-certification §2.6): the runtime
// private key "vive SOLO nel volume di deployment di quella installazione".
// The volume is per-module-per-installation (replicas share it — §2.7 scale-up
// doctrine) and the machinery mounts it at the fixed path below; bricks born
// outside the machinery degrade to the pre-wave ephemeral behavior, loud,
// never fatal (enrollment is never a boot gate).

const BRICK_STATE_DIR_DEFAULT = "/var/lib/primebrick/brick-state";
const IDENTITY_FILENAME = "runtime-identity.json";

export type KeypairPersistence = "generated-fresh" | "adopted-existing" | "ephemeral-fallback";

export interface RuntimeKeypairWithPersistence {
  seed: Uint8Array;
  publicKeySpkiBase64: string;
  publicKeyRaw: Uint8Array;
  fingerprint: string;
  persistence: KeypairPersistence;
}

function bytesToBase64Url(b: Uint8Array): string {
  return bytesToBase64(b).replace(/\+/g, "-").replace(/\//g, "_");
}
function base64UrlToBytes(s: string): Uint8Array {
  return base64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/"));
}

interface PersistedIdentityFile {
  version: number;
  module_code?: string;
  seed_base64url?: string;
  public_key_spki_base64?: string;
  key_fingerprint?: string;
  created_at?: string;
}

function parseIdentityFile(raw: string): { valid: boolean; seed?: Uint8Array; moduleCode?: string } {
  try {
    const parsed = extJsonParse<PersistedIdentityFile>(raw);
    // ext-json revives integers as bigint — the version gate must compare
    // numerically, never by JS type identity (1n !== 1 in a strict compare).
    if (typeof parsed !== "object" || parsed === null || Number(parsed.version) !== 1) return { valid: false };
    if (typeof parsed.seed_base64url !== "string") return { valid: false };
    const seed = base64UrlToBytes(parsed.seed_base64url);
    if (seed.length !== 32) return { valid: false };
    return { valid: true, seed, moduleCode: typeof parsed.module_code === "string" ? parsed.module_code : undefined };
  } catch {
    return { valid: false };
  }
}

/** Write the identity file atomically — temp + fsync + hard-link. The link
 *  is the atomic create-or-fail primitive: the first writer wins, concurrent
 *  first-boot replicas adopt the winner's file (the scale-up race closes by
 *  construction, never by luck). When `overwrite` is set (corrupt recovery)
 *  the rename path replaces instead. */
function persistIdentityFile(file: string, content: string, overwrite: boolean): "written" | "lost-race" | "failed" {
  const temp = `${file}.tmp.${randomBytes(6).toString("hex")}`;
  try {
    // one write handle, fsync before close — fsync on a read-only handle is
    // EPERM on Windows and meaningless everywhere: the durable-write contract
    // binds the data to the fd it was written through.
    const fd = openSync(temp, "w", 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(temp, 0o600);
    if (overwrite) {
      renameSync(temp, file);
      return "written";
    }
    try {
      linkSync(temp, file);
      unlinkSync(temp);
      return "written";
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        unlinkSync(temp);
        return "lost-race";
      }
      throw e;
    }
  } catch {
    try {
      unlinkSync(temp);
    } catch {}
    return "failed";
  }
}

/** Load the persisted runtime identity from the brick private volume, or
 *  generate and persist it on first boot. Never throws: any filesystem
 *  failure degrades to the ephemeral pre-wave behavior with a loud log —
 *  the brick still certifies, it just forgets who it is at every boot. */
export async function loadOrGenerateRuntimeKeypair(opts?: {
  stateDir?: string;
  moduleCode?: string;
}): Promise<RuntimeKeypairWithPersistence> {
  const stateDir = opts?.stateDir ?? process.env.PRIMEBRICK_BRICK_STATE_DIR ?? BRICK_STATE_DIR_DEFAULT;
  const moduleCode = opts?.moduleCode;
  const file = join(stateDir, IDENTITY_FILENAME);

  let overwriteCorrupt = false;
  if (existsSync(file)) {
    try {
      const parsed = parseIdentityFile(readFileSync(file, "utf8"));
      if (parsed.valid && parsed.seed) {
        if (moduleCode !== undefined && parsed.moduleCode !== undefined && parsed.moduleCode !== moduleCode) {
          // a valid identity of a DIFFERENT module: the volume is miswired —
          // never adopt another module's identity, never overwrite it (the
          // evidence survives). Ephemeral + loud is the fail-closed answer.
          logger.error("brick-state volume carries a foreign module identity — miswired volume, running ephemeral", {
            tags: ["core", "certification"],
            error: `volume has '${parsed.moduleCode}', this brick is '${moduleCode}'`,
          });
          return { ...(await generateRuntimeKeypair()), persistence: "ephemeral-fallback" };
        }
        const adopted = await runtimeKeypairFromSeed(parsed.seed);
        return { ...adopted, persistence: "adopted-existing" };
      }
      overwriteCorrupt = true;
      logger.warn("brick-state identity file corrupt — regenerating (the previous identity is lost)", {
        tags: ["core", "certification"],
      });
    } catch {
      overwriteCorrupt = true;
    }
  }

  const fresh = await generateRuntimeKeypair();
  const content = extJsonStringify(
    {
      version: 1,
      module_code: moduleCode,
      seed_base64url: bytesToBase64Url(fresh.seed),
      public_key_spki_base64: fresh.publicKeySpkiBase64,
      key_fingerprint: fresh.fingerprint,
      created_at: new Date().toISOString(),
    },
    2,
  );
  try {
    mkdirSync(stateDir, { recursive: true });
    const outcome = persistIdentityFile(file, content, overwriteCorrupt);
    if (outcome === "written") return { ...fresh, persistence: "generated-fresh" };
    if (outcome === "lost-race") {
      // a concurrent first-boot replica won — adopt the winner's identity:
      // replicas of one module ARE one identity (§2.7 scale-up doctrine).
      const winner = parseIdentityFile(readFileSync(file, "utf8"));
      if (winner.valid && winner.seed) {
        const adopted = await runtimeKeypairFromSeed(winner.seed);
        return { ...adopted, persistence: "adopted-existing" };
      }
    }
  } catch {
    // fall through to the ephemeral degradation
  }
  logger.warn("brick-state volume unavailable or unwritable — runtime identity is EPHEMERAL this boot (pre-wave-6 behavior)", {
    tags: ["core", "certification"],
  });
  return { ...fresh, persistence: "ephemeral-fallback" };
}

/** Start the self-healing enrollment loop. Never throws, never blocks:
 *  the first attempt fires in the background and the holder stays empty
 *  until the certificate lands. Re-enrollment is triggered explicitly
 *  (mesh rotation) by calling the returned `reenroll`. */
export function startEnrollmentLoop(opts: {
  manifest: Record<string, unknown>;
  natsUrl?: string;
  moduleTag: string;
}): RuntimeIdentityHolder & { reenroll: () => void } {
  let identity: RuntimeIdentity | undefined;
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // the keypair is born ONCE per boot — re-enrollment after rotation
  // certifies the SAME key again (fresh generation binding), never a new one
  let keypairPromise: Promise<{
    seed: Uint8Array;
    publicKeySpkiBase64: string;
    publicKeyRaw: Uint8Array;
    fingerprint: string;
  }> | null = null;

  async function attempt(): Promise<void> {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      // wave-6: the keypair persists in the brick private volume — the SAME
      // identity across boots, adopted by every replica of the module. The
      // volume is the custody boundary; absent, the identity is ephemeral
      // (pre-wave behavior) and the log says so, loudly.
      if (!keypairPromise) {
        const moduleCode = (opts.manifest.brick as { code?: string } | undefined)?.code;
        keypairPromise = loadOrGenerateRuntimeKeypair({ moduleCode });
      }
      const keypair = await keypairPromise;
      const request = await buildEnrollmentRequest(opts.manifest, keypair);
      const response = await enrollmentRequest(request, 10000, opts.natsUrl);
      if (response === null) {
        logger.warn("enrollment unanswered — galahad unreachable, retrying in background", {
          tags: ["core", "certification", opts.moduleTag],
        });
        schedule();
        return;
      }
      if (!response.ok) {
        // a typed rejection is a VERDICT, not a transient failure: retrying
        // the identical request would re-audit the same rejection forever.
        // The loop stops — the service runs uncertified and the audit row
        // in galahad already says exactly why.
        logger.error("enrollment rejected — the service runs uncertified", {
          tags: ["core", "certification", opts.moduleTag],
          error: response.error_code,
        });
        return;
      }
      identity = { seed: keypair.seed, certificate: response.certificate };
      logger.done("brick runtime certificate enrolled — registration proof active", {
        tags: ["core", "certification", opts.moduleTag],
      });
    } catch (e) {
      logger.warn("enrollment attempt failed — retrying in background", {
        tags: ["core", "certification", opts.moduleTag],
        error: e instanceof Error ? e.message : String(e),
      });
      schedule();
    } finally {
      inFlight = false;
    }
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => void attempt(), ENROLL_RETRY_MS);
  }

  void attempt();
  return {
    current: () => identity,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    reenroll: () => {
      // mesh rotation: the certificate pins the generation at issuance —
      // re-certify the same boot key against the new generation.
      identity = undefined;
      void attempt();
    },
  };
}
