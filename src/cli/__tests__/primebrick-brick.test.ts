/**
 * primebrick-brick — end-user contract for the brick signing tool (wave-2,
 * module certification program: arch-module-certification.md §7).
 *
 * The end user is the brick AUTHOR at publishing time: she keygens once in
 * her authoring life, signs the assembled artifact tree, publishes the
 * fingerprint out-of-band. The installer side (wave-7) will run the same
 * verify. The contract encoded here, executable:
 *
 *   1. keygen writes the private key into the canonical custody home
 *      (env-overridable for hermetic tests, R.46 custody by construction)
 *      and prints the public key + 64-char lowercase hex fingerprint;
 *   2. a second keygen on the same key-id is REFUSED — continuity of
 *      authorship is never overwritten by accident;
 *   3. sign walks the artifact tree recursively — nested and hidden files
 *      included — hashes every file sha256, writes brick-manifest.json
 *      carrying the contractual shape, and prints the same fingerprint
 *      (continuity proof the author copies to her channel);
 *   4. the signature in the manifest cryptographically verifies over the
 *      canonical JSON of everything except `signature` — the binding
 *      between the author key and every byte of the tree;
 *   5. the manifest never signs itself;
 *   6. verify exits 0 on the intact tree naming the brick identity;
 *   7. tampering one byte of one signed file → exit non-zero naming it;
 *   8. deleting a signed file → exit non-zero naming it;
 *   9. ADDING an unsigned extra file → exit non-zero naming it (a drop-in
 *      malicious file is tampering exactly like a modified one);
 *  10. tampering the manifest itself → exit non-zero (signature invalid).
 *
 * Persistent spec — never a throwaway probe (docs/ai/workflow.md).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const CLI = "src/cli/primebrick-brick.ts";
const MANIFEST = "brick-manifest.json";

function runBrick(args: string[], keyHome: string): { status: number; out: string } {
  const r = spawnSync("bun", [CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PRIMEBRICK_KEY_HOME: keyHome },
  });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** A fixture brick tree: nested dirs, a hidden file, a binary file — the shape integrality probes. */
function makeFixtureTree(root: string): void {
  mkdirSync(join(root, "dist", "backend"), { recursive: true });
  mkdirSync(join(root, "assets", "frontend", "panels"), { recursive: true });
  writeFileSync(join(root, "Dockerfile"), "FROM oven/bun:1.5.0-alpine\nCOPY dist /app\n");
  writeFileSync(join(root, "README.md"), "# acme brick\n");
  writeFileSync(join(root, "dist", "backend", "index.js"), "console.log('brick');\n");
  writeFileSync(join(root, "assets", "frontend", "panels", "panel.html"), "<div>panel</div>\n");
  writeFileSync(join(root, "assets", ".hidden-meta"), "hidden\n");
  writeFileSync(join(root, "dist", "backend", "blob.bin"), Buffer.from([0x00, 0xff, 0x07, 0x42, 0x13]));
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"));
}

describe("primebrick-brick — author signing tool end-user contract", () => {
  let work: string;
  let keyHome: string;
  let tree: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "brick-sign-spec-"));
    keyHome = join(work, "keyhome");
    tree = join(work, "tree");
    mkdirSync(tree, { recursive: true });
    makeFixtureTree(tree);
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  function keygen(): { status: number; out: string } {
    return runBrick(["keygen", "--key-id", "acme-author"], keyHome);
  }

  function sign(): { status: number; out: string } {
    return runBrick(
      [
        "sign",
        "--dir", tree,
        "--key-id", "acme-author",
        "--brick-code", "acme-crm",
        "--brick-name", "Acme CRM",
        "--brick-version", "1.0.0",
        "--author", "Acme Ltd",
      ],
      keyHome,
    );
  }

  function verify(): { status: number; out: string } {
    return runBrick(["verify", "--dir", tree], keyHome);
  }

  it("keygen writes the private key in the canonical home and prints pubkey + fingerprint", () => {
    const r = keygen();
    expect(r.status, r.out.slice(0, 600)).toBe(0);
    expect(existsSync(join(keyHome, "acme-author.ed25519.pkcs8.b64"))).toBe(true);
    expect(r.out).toContain("public_key:");
    expect(r.out).toMatch(/fingerprint:\s*[0-9a-f]{64}/);
  });

  it("a second keygen on the same key-id is refused — authorship continuity never overwritten", () => {
    expect(keygen().status).toBe(0);
    const second = keygen();
    expect(second.status, second.out.slice(0, 600)).not.toBe(0);
    expect(second.out).toMatch(/already exists|refuse|--force/i);
  });

  it("sign writes a manifest with the contractual shape covering every tree file except itself", () => {
    expect(keygen().status).toBe(0);
    const r = sign();
    expect(r.status, r.out.slice(0, 600)).toBe(0);
    const m = readManifest(tree) as {
      version: number;
      brick: { code: string; name: string; version: string; author: string };
      key_id: string;
      algo: string;
      issued_at: string;
      files: Record<string, string>;
      public_key: string;
      signature: string;
    };
    expect(m.version).toBe(1);
    expect(m.brick).toEqual({ code: "acme-crm", name: "Acme CRM", version: "1.0.0", author: "Acme Ltd" });
    expect(m.key_id).toBe("acme-author");
    expect(m.algo).toBe("sig:v1");
    expect(typeof m.issued_at).toBe("string");
    expect(typeof m.public_key).toBe("string");
    expect(typeof m.signature).toBe("string");
    // every fixture file hashed — nested + hidden + binary; the manifest never signs itself
    expect(m.files["Dockerfile"]).toMatch(/^[0-9a-f]{64}$/);
    expect(m.files["README.md"]).toMatch(/^[0-9a-f]{64}$/);
    expect(m.files["dist/backend/index.js"]).toMatch(/^[0-9a-f]{64}$/);
    expect(m.files["dist/backend/blob.bin"]).toMatch(/^[0-9a-f]{64}$/);
    expect(m.files["assets/frontend/panels/panel.html"]).toMatch(/^[0-9a-f]{64}$/);
    expect(m.files["assets/.hidden-meta"]).toMatch(/^[0-9a-f]{64}$/);
    expect(m.files[MANIFEST]).toBeUndefined();
    expect(Object.keys(m.files).length).toBe(6);
  });

  it("the signature verifies cryptographically over canonical JSON minus signature — key bound to bytes", async () => {
    expect(keygen().status).toBe(0);
    expect(sign().status).toBe(0);
    const m = readManifest(tree) as Record<string, unknown>;
    const { signature, ...unsigned } = m;
    const public_key = unsigned.public_key as string;
    const { canonicalJson } = await import("@primebrick/dal-pg");
    const { ed25519Verify, ed25519FingerprintHex } = await import("../../crypto/ed25519-web.js");
    const spki = Buffer.from(public_key as string, "base64");
    // raw pubkey = last 32 bytes of the spki envelope (ed25519 spki is a fixed 12-byte prefix + raw key)
    const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
    const sig = new Uint8Array(Buffer.from(signature as string, "base64"));
    const msg = new Uint8Array(Buffer.from(canonicalJson(unsigned), "utf8"));
    expect(await ed25519Verify(rawPub, msg, sig)).toBe(true);
    // and the wave-1 fingerprint contract: the fingerprint printed at sign time
    // is exactly ed25519FingerprintHex of the embedded raw public key
    const fp = await ed25519FingerprintHex(rawPub);
    const printed = sign().out; // re-sign — same key, continuity
    expect(printed).toContain(fp);
  });

  it("sign prints the same fingerprint keygen printed — authorship continuity visible", () => {
    const kg = keygen();
    const fpMatch = kg.out.match(/fingerprint:\s*([0-9a-f]{64})/);
    expect(fpMatch).not.toBeNull();
    const s = sign();
    expect(s.status, s.out.slice(0, 600)).toBe(0);
    expect(s.out).toContain(fpMatch![1]);
  });

  it("verify on the intact tree exits 0 naming the brick identity", () => {
    expect(keygen().status).toBe(0);
    expect(sign().status).toBe(0);
    const v = verify();
    expect(v.status, v.out.slice(0, 600)).toBe(0);
    expect(v.out).toContain("acme-crm");
    expect(v.out).toContain("1.0.0");
  });

  it("tampering one byte of a signed file → verify refuses naming the file", () => {
    expect(keygen().status).toBe(0);
    expect(sign().status).toBe(0);
    const target = join(tree, "dist", "backend", "index.js");
    writeFileSync(target, readFileSync(target) + "/* injected */\n");
    const v = verify();
    expect(v.status, v.out.slice(0, 600)).not.toBe(0);
    expect(v.out).toContain("dist/backend/index.js");
  });

  it("deleting a signed file → verify refuses naming the file", () => {
    expect(keygen().status).toBe(0);
    expect(sign().status).toBe(0);
    rmSync(join(tree, "assets", ".hidden-meta"));
    const v = verify();
    expect(v.status, v.out.slice(0, 600)).not.toBe(0);
    expect(v.out).toContain("assets/.hidden-meta");
  });

  it("adding an unsigned extra file → verify refuses naming it — drop-in files are tampering", () => {
    expect(keygen().status).toBe(0);
    expect(sign().status).toBe(0);
    writeFileSync(join(tree, "dist", "backend", "malicious-dropin.js"), "require('evil');\n");
    const v = verify();
    expect(v.status, v.out.slice(0, 600)).not.toBe(0);
    expect(v.out).toContain("dist/backend/malicious-dropin.js");
  });

  it("tampering the manifest itself → verify refuses — the signature no longer binds", () => {
    expect(keygen().status).toBe(0);
    expect(sign().status).toBe(0);
    const m = readManifest(tree) as { files: Record<string, string> };
    // attacker swaps a real hash for a zeroed one and rewrites the file to match nothing
    m.files["Dockerfile"] = "0".repeat(64);
    writeFileSync(join(tree, MANIFEST), JSON.stringify(m, null, 2));
    const v = verify();
    expect(v.status, v.out.slice(0, 600)).not.toBe(0);
    expect(v.out).toMatch(/signature/i);
  });

  it("verify without a manifest fails closed naming what is missing", () => {
    const v = verify();
    expect(v.status, v.out.slice(0, 600)).not.toBe(0);
    expect(v.out).toContain(MANIFEST);
  });
});
