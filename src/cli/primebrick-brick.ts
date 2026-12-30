#!/usr/bin/env node
/**
 * primebrick-brick — the brick authoring signing tool (wave-2, module
 * certification program: arch-module-certification.md §7).
 *
 *   primebrick-brick keygen  --key-id <id> [--force]
 *       generate the author ed25519 keypair — once in the authoring life.
 *       The private key is written to the canonical custody home (R.46):
 *       outside every repo, outside the wipeable temp. The public key and
 *       the operator fingerprint print to console — the fingerprint is the
 *       string the author publishes out-of-band (site, mail) for the
 *       install-time TOFU comparison.
 *
 *   primebrick-brick sign    --dir <tree> --key-id <id>
 *                            --brick-code <code> --brick-name <name>
 *                            --brick-version <semver> --author <author>
 *       walk the artifact tree recursively, sha256 every file, write
 *       brick-manifest.json binding the author key to every byte of the
 *       tree. Sign the ASSEMBLED package directory — never the dev working
 *       tree: what you sign is what ships.
 *
 *   primebrick-brick verify  --dir <tree>
 *       the mirror: verify the manifest signature against the embedded
 *       public key, re-hash the tree, refuse on any mismatch — modified,
 *       missing, or ADDED files are all tampering. This is what the
 *       install-time verification (wave-7) will run inside the platform.
 *
 * Crypto contract: sig:v1 pinned (DECISIONS 2026-12-30) — ed25519 RFC 8032
 * via the wave-1 contractual primitives (src/crypto/ed25519-web.ts), the
 * signature covers the canonical JSON of everything except `signature`
 * (canonicalJson shared with the migration manifest machinery — one
 * canonicalization truth in the platform). The custody format is byte-
 * identical to primebrick-db keys: same home, same pkcs8-base64 shape —
 * an author key and a migration key differ only in name.
 *
 * Distribution doctrine (ratified 2026-12-30): this tool lives inside the
 * brick authoring dev-kit — it is never distributed standalone. Bricks
 * themselves are docker containers, always.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJson } from "@primebrick/dal-pg";
import { ed25519Sign, ed25519Verify, ed25519PublicFromSeed, ed25519FingerprintHex } from "../crypto/ed25519-web.js";
import { hexToBytes, bytesToHex, base64ToBytes, bytesToBase64 } from "../crypto/random-web.js";

const MANIFEST_FILENAME = "brick-manifest.json";

/** Fixed SPKI DER prefix wrapping a raw 32-byte ed25519 public key (RFC 8410) —
 *  sequence header + algorithm OID + bit-string header: the real interoperable
 *  envelope, byte-identical to crypto.subtle exportKey("spki") and to the
 *  primebrick-db key material. Base64 always starts with MCowBQYDK2VwAyEA. */
const SPKI_ED25519_PREFIX = hexToBytes("302a300506032b6570032100");
/** Fixed PKCS#8 v1 DER prefix — mirror of the wave-1 contract, for seed extraction. */
const PKCS8_ED25519_PREFIX = hexToBytes("302e020100300506032b657004220420");

// ─── canonical custody home (R.46) — same doctrine as primebrick-db ────
// Custody is construction, never a human gesture: keygen writes here,
// sign discovers here. Outside every repo, outside the wipeable temp.
// PRIMEBRICK_KEY_HOME overrides for hermetic test/spec execution.
function canonicalKeyHome(): string {
  return process.env.PRIMEBRICK_KEY_HOME ?? join(homedir(), ".primebrick", "keys");
}
function canonicalKeyPath(keyId: string): string {
  return join(canonicalKeyHome(), `${keyId}.ed25519.pkcs8.b64`);
}

function die(msg: string): never {
  console.error(`primebrick-brick: ${msg}`);
  process.exit(1);
}

function parseFlags(args: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("--")) continue;
    const key = args[i].slice(2);
    if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
      out[key] = args[++i];
    } else {
      out[key] = true;
    }
  }
  return out;
}

function need(flags: Record<string, string | boolean>, name: string): string {
  const v = flags[name];
  if (typeof v !== "string" || v === "") die(`missing --${name}`);
  return v as string;
}

function pkcs8ToSeed(pkcs8: Uint8Array): Uint8Array {
  if (pkcs8.length !== PKCS8_ED25519_PREFIX.length + 32) {
    die(`invalid pkcs8 key material: expected ${PKCS8_ED25519_PREFIX.length + 32} bytes, got ${pkcs8.length}`);
  }
  for (let i = 0; i < PKCS8_ED25519_PREFIX.length; i++) {
    if (pkcs8[i] !== PKCS8_ED25519_PREFIX[i]) die("invalid pkcs8 key material: not an ed25519 v1 envelope");
  }
  return pkcs8.subarray(PKCS8_ED25519_PREFIX.length);
}

function rawPubToSpki(rawPub: Uint8Array): Uint8Array {
  const out = new Uint8Array(SPKI_ED25519_PREFIX.length + rawPub.length);
  out.set(SPKI_ED25519_PREFIX, 0);
  out.set(rawPub, SPKI_ED25519_PREFIX.length);
  return out;
}

async function loadAuthorSeed(keyId: string): Promise<Uint8Array> {
  const keyPath = canonicalKeyPath(keyId);
  if (!existsSync(keyPath)) {
    die(`no key '${keyId}' in the canonical home (${keyPath}) — run keygen first, or import the key`);
  }
  const b64 = readFileSync(keyPath, "utf8").trim();
  return pkcs8ToSeed(new Uint8Array(base64ToBytes(b64)));
}

// ─── tree walking — deterministic, forward-slash relpaths on every OS ───
function walkTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir).sort();
    for (const entry of entries) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = relative(root, full).split(sep).join("/");
        if (rel !== MANIFEST_FILENAME) out.push(rel);
      } else {
        die(`refusing to sign: '${full}' is not a regular file (symlink or special entry) — the artifact tree must be plain files`);
      }
    }
  };
  walk(root);
  return out.sort();
}

function sha256Hex(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// ─── keygen ─────────────────────────────────────────────────────────────
async function cmdKeygen(flags: Record<string, string | boolean>): Promise<void> {
  const keyId = need(flags, "key-id");
  const keyPath = canonicalKeyPath(keyId);
  if (existsSync(keyPath) && flags["force"] !== true) {
    die(`key '${keyId}' already exists at ${keyPath} — overwriting destroys authorship continuity (every update pinned to the old key becomes unverifiable). Pass --force only if you mean it.`);
  }
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privB64 = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey));
  const rawPub = spki.subarray(spki.length - 32);
  mkdirSync(canonicalKeyHome(), { recursive: true });
  writeFileSync(keyPath, privB64 + "\n");
  try { chmodSync(keyPath, 0o600); } catch { /* windows acl — best effort, same as primebrick-db */ }
  const fp = await ed25519FingerprintHex(rawPub);
  console.log(`key_id:      ${keyId}`);
  console.log(`public_key:  ${bytesToBase64(spki)}`);
  console.log(`fingerprint: ${fp}`);
  console.log(`custody:     written to ${keyPath} — never commit it, never copy it into any artifact`);
}

// ─── sign ───────────────────────────────────────────────────────────────
async function cmdSign(flags: Record<string, string | boolean>): Promise<void> {
  const dir = resolve(need(flags, "dir"));
  const keyId = need(flags, "key-id");
  const code = need(flags, "brick-code");
  const name = need(flags, "brick-name");
  const version = need(flags, "brick-version");
  const author = need(flags, "author");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) die(`--dir ${dir} is not a directory`);

  const files: Record<string, string> = {};
  for (const rel of walkTree(dir)) {
    files[rel] = sha256Hex(join(dir, rel));
  }
  if (Object.keys(files).length === 0) die(`--dir ${dir} contains no signable files — assemble the package first`);

  const seed = await loadAuthorSeed(keyId);
  const rawPub = await ed25519PublicFromSeed(seed);

  const unsigned = {
    version: 1,
    brick: { code, name, version, author },
    key_id: keyId,
    algo: "sig:v1",
    issued_at: typeof flags["issued-at"] === "string" ? (flags["issued-at"] as string) : new Date().toISOString(),
    files,
    public_key: bytesToBase64(rawPubToSpki(rawPub)),
  };
  const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
  const sig = await ed25519Sign(seed, message);
  const manifest = { ...unsigned, signature: bytesToBase64(sig) };
  writeFileSync(join(dir, MANIFEST_FILENAME), JSON.stringify(manifest, null, 2) + "\n");

  const fp = await ed25519FingerprintHex(rawPub);
  console.log(`signed:      ${join(dir, MANIFEST_FILENAME)} (${Object.keys(files).length} files)`);
  console.log(`brick:       ${code} ${version} by ${author}`);
  console.log(`key_id:      ${keyId}`);
  console.log(`fingerprint: ${fp}`);
}

// ─── verify ─────────────────────────────────────────────────────────────
async function cmdVerify(flags: Record<string, string | boolean>): Promise<void> {
  const dir = resolve(need(flags, "dir"));
  const manifestPath = join(dir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) die(`${MANIFEST_FILENAME} missing in ${dir} — this tree is not a signed brick package`);

  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (e) {
    die(`${MANIFEST_FILENAME} is malformed JSON — refusing to verify: ${(e as Error).message}`);
  }
  const failures: string[] = [];

  // the signed payload is EVERYTHING except `signature` — public_key included:
  // the key is bound to the payload it signs, a swapped key breaks the signature.
  const { signature, ...unsigned } = manifest as {
    signature?: string;
    public_key?: string;
    [k: string]: unknown;
  };
  const public_key = (unsigned as { public_key?: unknown }).public_key;
  if (typeof signature !== "string" || typeof public_key !== "string") {
    die(`${MANIFEST_FILENAME} lacks signature/public_key fields — malformed or stripped manifest`);
  }

  const spki = new Uint8Array(base64ToBytes(public_key));
  const rawPub = spki.subarray(spki.length - 32);
  const sig = new Uint8Array(base64ToBytes(signature));
  const message = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
  const sigOk = await ed25519Verify(rawPub, message, sig);
  if (!sigOk) failures.push("signature INVALID — the manifest no longer binds to the author key (tampered or re-signed)");

  const declared = (unsigned as { files?: Record<string, string> }).files ?? {};
  const actual = walkTree(dir);
  const actualSet = new Set(actual);
  for (const [rel, expectedHash] of Object.entries(declared)) {
    if (!actualSet.has(rel)) {
      failures.push(`missing file: ${rel} — declared in the manifest but absent from the tree`);
    } else {
      const got = sha256Hex(join(dir, rel));
      if (got !== expectedHash) failures.push(`hash mismatch: ${rel} — content does not match the signed bytes`);
    }
  }
  for (const rel of actual) {
    if (!(rel in declared)) failures.push(`extra file: ${rel} — present in the tree but never signed`);
  }

  if (failures.length > 0) {
    console.error(`primebrick-brick: verification FAILED — ${failures.length} problem(s):`);
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  const brick = (unsigned as { brick?: { code?: string; name?: string; version?: string; author?: string } }).brick ?? {};
  const fp = await ed25519FingerprintHex(rawPub);
  console.log(`verified:    ${brick.code} ${brick.version} by ${brick.author}`);
  console.log(`files:       ${actual.length} — every byte matches the signed manifest`);
  console.log(`key_id:      ${(unsigned as { key_id?: string }).key_id}`);
  console.log(`fingerprint: ${fp}`);
}

// ─── dispatch ───────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  switch (cmd) {
    case "keygen":
      return cmdKeygen(flags);
    case "sign":
      return cmdSign(flags);
    case "verify":
      return cmdVerify(flags);
    default:
      console.error(`usage:
  primebrick-brick keygen  --key-id <id> [--force]
  primebrick-brick sign    --dir <tree> --key-id <id> --brick-code <code> --brick-name <name> --brick-version <semver> --author <author>
  primebrick-brick verify  --dir <tree>`);
      process.exit(1);
  }
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
