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
import { readFileSync } from "node:fs";
import { joinPath } from "../path/path-utils.js";
import { extJsonParse } from "../json/ext-json.js";
import { logger } from "../lifecycle/logger.js";
import {
  generateRuntimeKeypair,
  buildEnrollmentRequest,
  enrollmentRequest,
  type BrickRuntimeCertificate,
} from "./enrollment.js";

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
      if (!keypairPromise) keypairPromise = generateRuntimeKeypair();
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
