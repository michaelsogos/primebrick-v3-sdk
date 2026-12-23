/**
 * Docs-pack content hash (R.52) — the pull-on-change contract.
 *
 * The hash is CONTENT-ONLY by construction: it aggregates the per-file
 * sha256 entries of the manifest plus the openapi artifact, canonically
 * sorted — never `generated_at`, never file ordering. A rebuild without
 * doc edits produces the identical hash, so the AI pulls only when
 * something actually changed; identical instances of the same brick
 * carry the identical hash, so multi-instance fleets cost one pull total.
 *
 * Absence is honest silence: no manifest (or an unreadable one) yields
 * `undefined`, the brick declares nothing in its registration frames,
 * and the AI never attempts a pull — the 404-noise class is impossible
 * by construction. Registration is load-bearing and documentation is
 * auxiliary: a broken pack must never break the registration path.
 */
import { fileExists, readFileBytes } from "../fs-bun/fs-bun.js";
import { joinPath } from "../path/path-utils.js";
import { extJsonParse } from "../json/ext-json.js";

function sha256(content: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

export async function computeDocsPackHash(docsPackDir: string): Promise<string | undefined> {
  try {
    const manifestPath = joinPath(docsPackDir, "manifest.json");
    if (!(await fileExists(manifestPath))) return undefined;
    const manifest = extJsonParse(new TextDecoder().decode(await readFileBytes(manifestPath))) as {
      files?: { path: string; sha256: string }[];
    };
    const entries = (manifest.files ?? []).map((f) => `${f.path}:${f.sha256}`).sort();
    const openapiPath = joinPath(docsPackDir, "openapi.json");
    if (await fileExists(openapiPath)) {
      entries.push(`openapi.json:${sha256(await readFileBytes(openapiPath))}`);
    }
    return sha256(new TextEncoder().encode(entries.join("\n")));
  } catch {
    return undefined;
  }
}
