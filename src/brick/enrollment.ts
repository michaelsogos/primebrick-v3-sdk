/**
 * brick/enrollment — the wave-3 module-certification machinery
 * (arch-module-certification.md §9): runtime-key certification after proof.
 *
 * The anatomy (ratified Q1=B 2026-12-30): the brick generates its own
 * runtime keypair in-process — the private key NEVER moves anywhere, not
 * once. Only public data travels: the signed brick manifest, the runtime
 * public key, and the certificate the KMS issues after proof. Therefore
 * the bootstrap channel is a plaintext core-NATS subject (ratified Q2=A):
 * confidentiality is never a requirement because nothing secret ever
 * transits; integrity comes from ed25519 signatures, never from transport.
 *
 * THE PLAINTEXT SEAM IS GOVERNED BY CONSTRUCTION: the message codec
 * refuses plaintext by construction (message-codec.ts — "NEVER emit
 * plaintext on the wire"), so this module never touches the codec at all.
 * It speaks raw core-NATS request/reply on the hardcoded subject
 * `service.enroll` — the subject is a constant, not a parameter, so no
 * caller can widen the seam. Everything else on the bus stays encrypted
 * exactly as before.
 *
 * Certificate `brick-runtime-v1` (ratified §9.1): public JSON binding
 * module code + artifact hash + runtime pubkey + mesh generation, signed
 * by the KMS certification key. The KMS certification key is NEVER stored
 * — it is derived mathematically from the mesh root at each use, so a
 * database-credential thief cannot forge certificates nor registry rows.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "@primebrick/dal-pg";
import { ed25519PublicFromSeed, ed25519Sign, ed25519Verify, ed25519FingerprintHex } from "../crypto/ed25519-web.js";
import { hmacSha256Web } from "../crypto/hmac-web.js";
import { bytesToBase64, base64ToBytes, randomBytesWeb } from "../crypto/random-web.js";
import { NatsClient } from "../nats/nats-client.js";
import { extJsonParse, extJsonStringify } from "../json/ext-json.js";
import { logger } from "../lifecycle/logger.js";

// ─── governed seam constants — never parameterizable ────────────────────
export const ENROLL_SUBJECT = "service.enroll";
export const ENROLL_QUEUE = "galahad-enroll";
/** Purpose labels of the mesh-root derivation — changing one byte changes
 *  every key, so they are pinned forever once certificates exist. */
export const CERT_SIGNING_PURPOSE = "brick-cert-signing-v1";
export const REGISTRY_SIGNING_PURPOSE = "trusted-author-registry-v1";

const SPKI_ED25519_PREFIX_LEN = 12; // 302a300506032b6570032100 — RFC 8410 envelope

// ─── wire shapes (snake_case per data-model doctrine) ───────────────────
export interface BrickManifestShape {
  version: number;
  brick: { code: string; name: string; version: string; author: string };
  key_id: string;
  algo: string;
  issued_at: string;
  files: Record<string, string>;
  public_key: string; // spki base64
  signature: string; // ed25519 over canonicalJson of everything except `signature`
}

export interface EnrollmentRequest {
  version: 1;
  module_code: string;
  artifact_hash: string;
  runtime_public_key: string; // spki base64 — public data, may travel plaintext
  manifest: Record<string, unknown>; // the full signed brick-manifest.json
  /** Proof-of-possession (CSR semantics, wave-4): ed25519 signature by the
   *  runtime private key over canonicalJson of everything except this field.
   *  The certificate is issued only to whoever demonstrates possession of
   *  the key being certified — a replayed request certifies a key the
   *  imposter does not own and is therefore worthless to them. */
  pop_signature: string;
}

export interface BrickRuntimeCertificate {
  version: 1;
  cert_type: "brick-runtime-v1";
  module_code: string;
  artifact_hash: string;
  runtime_public_key: string; // spki base64, echoes the request
  key_fingerprint: string; // sha256 hex of the raw runtime pubkey
  mesh_generation: number;
  issued_at: string;
  signature: string; // ed25519 over canonicalJson of everything except `signature`
}

export type EnrollmentResponse =
  | { ok: true; certificate: BrickRuntimeCertificate }
  | { ok: false; error_code: EnrollmentRejectionCode; detail?: string };

export type EnrollmentRejectionCode =
  | "enroll_malformed_request"
  | "enroll_bad_pop"
  | "enroll_bad_manifest"
  | "enroll_untrusted_author"
  | "enroll_not_installed"
  | "enroll_artifact_mismatch"
  | "enroll_registry_corrupt"
  | "enroll_internal_error";

// ─── keypair generation — the private key never leaves the process ──────
/** Derive the full runtime keypair shape from a seed — the single producer
 *  for both fresh generation and persistence adoption (wave-6): the seed IS
 *  the identity, everything else is derived, never trusted from storage. */
export async function runtimeKeypairFromSeed(seed: Uint8Array): Promise<{
  seed: Uint8Array;
  publicKeySpkiBase64: string;
  publicKeyRaw: Uint8Array;
  fingerprint: string;
}> {
  const rawPub = await ed25519PublicFromSeed(seed);
  const spki = new Uint8Array(SPKI_ED25519_PREFIX_LEN + 32);
  spki.set([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00], 0);
  spki.set(rawPub, SPKI_ED25519_PREFIX_LEN);
  return {
    seed,
    publicKeySpkiBase64: bytesToBase64(spki),
    publicKeyRaw: rawPub,
    fingerprint: await ed25519FingerprintHex(rawPub),
  };
}

export async function generateRuntimeKeypair(): Promise<{
  seed: Uint8Array;
  publicKeySpkiBase64: string;
  publicKeyRaw: Uint8Array;
  fingerprint: string;
}> {
  return runtimeKeypairFromSeed(randomBytesWeb(32));
}

// ─── mesh-root derivation — the KMS keys exist only in volatile memory ──
export async function deriveBrickCertSeed(rootMaterial: Uint8Array): Promise<Uint8Array> {
  return hmacSha256Web(rootMaterial, CERT_SIGNING_PURPOSE);
}
export async function deriveRegistrySignSeed(rootMaterial: Uint8Array): Promise<Uint8Array> {
  return hmacSha256Web(rootMaterial, REGISTRY_SIGNING_PURPOSE);
}

// ─── manifest math — artifact identity + author-signature gate ──────────
/** sha256 hex of the canonical unsigned manifest — the artifact identity
 *  pinned in `installed_bricks` at install time. Binds brick code, version
 *  and every file hash in one value. */
export function artifactHashOfManifest(manifest: Record<string, unknown>): string {
  const { signature: _sig, ...unsigned } = manifest;
  return createHash("sha256").update(canonicalJson(unsigned), "utf8").digest("hex");
}

/** Gate-a math: the manifest signature must verify against the embedded
 *  author public key. This is universal offline ed25519 — no KMS involved. */
export async function verifyManifestSignature(manifest: Record<string, unknown>): Promise<boolean> {
  try {
    const { signature, ...unsigned } = manifest as { signature?: unknown; public_key?: unknown; [k: string]: unknown };
    const publicKey = (unsigned as { public_key?: unknown }).public_key;
    if (typeof signature !== "string" || typeof publicKey !== "string") return false;
    if ((unsigned as { algo?: unknown }).algo !== "sig:v1") return false;
    const spki = new Uint8Array(base64ToBytes(publicKey));
    if (spki.length !== SPKI_ED25519_PREFIX_LEN + 32) return false;
    const rawPub = spki.subarray(spki.length - 32);
    const sig = new Uint8Array(base64ToBytes(signature));
    const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
    return await ed25519Verify(rawPub, message, sig);
  } catch {
    return false;
  }
}

/** Extract the author fingerprint bound inside a manifest — sha256 hex of
 *  the raw embedded public key. Matches the primebrick-brick keygen output
 *  the author publishes out-of-band. */
export async function authorFingerprintOfManifest(manifest: Record<string, unknown>): Promise<string | null> {
  try {
    const publicKey = (manifest as { public_key?: unknown }).public_key;
    if (typeof publicKey !== "string") return null;
    const spki = new Uint8Array(base64ToBytes(publicKey));
    if (spki.length !== SPKI_ED25519_PREFIX_LEN + 32) return null;
    return await ed25519FingerprintHex(spki.subarray(spki.length - 32));
  } catch {
    return null;
  }
}

// ─── certificate math — emission (KMS side) + offline verification ──────
export async function signCertificate(
  unsigned: Omit<BrickRuntimeCertificate, "signature">,
  certSeed: Uint8Array,
): Promise<BrickRuntimeCertificate> {
  const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
  const sig = await ed25519Sign(certSeed, message);
  return { ...unsigned, signature: bytesToBase64(sig) };
}

/** Offline mathematical verification — the verifier needs NOTHING but the
 *  certificate and the KMS certification public key (derived independently
 *  from the mesh root). No KMS roundtrip, no transport trust. */
export async function verifyCertificateOffline(
  cert: BrickRuntimeCertificate,
  kmsRawPublicKey: Uint8Array,
): Promise<boolean> {
  try {
    const { signature, ...unsigned } = cert;
    const sig = new Uint8Array(base64ToBytes(signature));
    const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
    return await ed25519Verify(kmsRawPublicKey, message, sig);
  } catch {
    return false;
  }
}

// ─── registry-row signatures — DB rows die if hand-forged ───────────────
export async function signRowContent(
  contentFields: Record<string, unknown>,
  registrySeed: Uint8Array,
): Promise<string> {
  const message = new Uint8Array(Buffer.from(canonicalJson(contentFields), "utf8"));
  const sig = await ed25519Sign(registrySeed, message);
  return bytesToBase64(sig);
}

export async function verifyRowContent(
  contentFields: Record<string, unknown>,
  rowSignature: string,
  registryRawPublicKey: Uint8Array,
): Promise<boolean> {
  try {
    const sig = new Uint8Array(base64ToBytes(rowSignature));
    const message = new Uint8Array(Buffer.from(canonicalJson(contentFields), "utf8"));
    return await ed25519Verify(registryRawPublicKey, message, sig);
  } catch {
    return false;
  }
}

// ─── proof-of-possession — CSR semantics (wave-4) ───────────────────────
/** Sign the proof-of-possession: ed25519 by the runtime private key over
 *  canonicalJson of the unsigned request. The seed never leaves the caller. */
export async function signEnrollmentPop(
  unsigned: Omit<EnrollmentRequest, "pop_signature">,
  runtimeSeed: Uint8Array,
): Promise<string> {
  const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
  const sig = await ed25519Sign(runtimeSeed, message);
  return bytesToBase64(sig);
}
/** Verify the proof-of-possession against the very key being certified —
 *  the raw ed25519 key extracted from the request's own spki envelope. */
export async function verifyEnrollmentPop(req: EnrollmentRequest): Promise<boolean> {
  try {
    const { pop_signature, ...unsigned } = req;
    if (typeof pop_signature !== "string") return false;
    const spki = new Uint8Array(base64ToBytes(req.runtime_public_key));
    if (spki.length !== SPKI_ED25519_PREFIX_LEN + 32) return false;
    const rawPub = spki.subarray(spki.length - 32);
    const sig = new Uint8Array(base64ToBytes(pop_signature));
    const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
    return await ed25519Verify(rawPub, message, sig);
  } catch {
    return false;
  }
}
/** The ONE construction path for enrollment requests — enforcement by
 *  construction: no caller can build a valid unsigned-or-forgotten-pop
 *  request because the pop is not optional in the shape this returns. */
export async function buildEnrollmentRequest(
  manifest: Record<string, unknown>,
  keypair: { seed: Uint8Array; publicKeySpkiBase64: string },
): Promise<EnrollmentRequest> {
  const unsigned: Omit<EnrollmentRequest, "pop_signature"> = {
    version: 1,
    module_code: (manifest.brick as { code: string }).code,
    artifact_hash: artifactHashOfManifest(manifest),
    runtime_public_key: keypair.publicKeySpkiBase64,
    manifest,
  };
  const pop = await signEnrollmentPop(unsigned, keypair.seed);
  return { ...unsigned, pop_signature: pop };
}

// ─── service-payload proof — registration/heartbeat signing (wave-4) ────
/** Sign a service payload with the runtime private key: ed25519 over
 *  canonicalJson of the payload itself. The certificate travels beside the
 *  signature so the verifier needs nothing but the mesh-derived KMS pubkey —
 *  offline mathematical verification, zero roundtrips. The payload is signed
 *  verbatim: every volatile field (health, checks, timestamps) is covered
 *  exactly as sent, so mutation of any bit after signing kills the proof. */
export async function signServicePayload(
  payload: Record<string, unknown>,
  runtimeSeed: Uint8Array,
): Promise<string> {
  const message = new Uint8Array(Buffer.from(canonicalJson(payload), "utf8"));
  const sig = await ed25519Sign(runtimeSeed, message);
  return bytesToBase64(sig);
}
/** Verify a service-payload proof: the signature must verify against the
 *  raw runtime key bound in the presented certificate. This is ONE of the
 *  two verification legs — the verifier must ALSO verify the certificate
 *  itself against the KMS certification key (verifyCertificateOffline);
 *  a valid signature under a forged certificate is worthless. */
export async function verifyServicePayloadProof(
  payload: Record<string, unknown>,
  payloadSignature: string,
  certificate: BrickRuntimeCertificate,
): Promise<boolean> {
  try {
    const spki = new Uint8Array(base64ToBytes(certificate.runtime_public_key));
    if (spki.length !== SPKI_ED25519_PREFIX_LEN + 32) return false;
    const rawPub = spki.subarray(spki.length - 32);
    const sig = new Uint8Array(base64ToBytes(payloadSignature));
    const message = new Uint8Array(Buffer.from(canonicalJson(payload), "utf8"));
    return await ed25519Verify(rawPub, message, sig);
  } catch {
    return false;
  }
}

// ─── the plaintext seam — client side ────────────────────────────────────
/** Raw core-NATS request on the hardcoded enrollment subject. NEVER routed
 *  through the message codec: nothing secret transits by design, so the
 *  codec's encryption is neither needed nor available (the uncertified
 *  brick has no bus keys yet — that circularity is exactly why this seam
 *  exists). */
export async function enrollmentRequest(
  payload: EnrollmentRequest,
  timeoutMs = 10000,
  natsUrl?: string,
): Promise<EnrollmentResponse | null> {
  const nc = await NatsClient.getConnection(natsUrl);
  const body = new Uint8Array(Buffer.from(extJsonStringify(payload), "utf8"));
  try {
    const reply = await nc.request(ENROLL_SUBJECT, body, { timeout: timeoutMs });
    const parsed = extJsonParse<EnrollmentResponse>(Buffer.from(reply.data).toString("utf8"));
    return parsed;
  } catch {
    // timeout or transport failure — null means "no answer", distinct from
    // a typed rejection: the caller can tell dead-KMS apart from refused.
    return null;
  }
}

// ─── the plaintext seam — server side (galahad) ──────────────────────────
/** Raw core-NATS subscription with a per-service queue group: exactly one
 *  galahad instance serves each enrollment request. The handler receives
 *  the parsed request (or null when malformed JSON) and MUST return the
 *  typed response — this wrapper serializes and publishes the reply. */
export async function enrollmentSubscribe(
  handler: (req: EnrollmentRequest | null) => Promise<EnrollmentResponse>,
  natsUrl?: string,
): Promise<void> {
  const nc = await NatsClient.getConnection(natsUrl);
  nc.subscribe(ENROLL_SUBJECT, {
    queue: ENROLL_QUEUE,
    callback: (err, msg) => {
      if (err) {
        logger.error("enrollment subscription error", { tags: ["core", "certification"], error: err });
        return;
      }
      void (async () => {
        let parsed: EnrollmentRequest | null = null;
        try {
          parsed = extJsonParse<EnrollmentRequest>(Buffer.from(msg.data).toString("utf8"));
        } catch {
          parsed = null;
        }
        let response: EnrollmentResponse;
        try {
          response = await handler(parsed);
        } catch (e) {
          logger.error("enrollment handler failure — failing closed", {
            tags: ["core", "certification"],
            error: e instanceof Error ? e.message : String(e),
          });
          response = { ok: false, error_code: "enroll_internal_error" };
        }
        if (msg.reply) {
          nc.publish(msg.reply, new Uint8Array(Buffer.from(extJsonStringify(response), "utf8")));
        }
      })();
    },
  });
  logger.done(`enrollment channel listening on plaintext subject ${ENROLL_SUBJECT} (queue ${ENROLL_QUEUE})`, {
    tags: ["core", "certification"],
  });
}
