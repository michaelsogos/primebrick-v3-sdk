/**
 * `buildDocsPack` — builds `dist/docs-pack/` from a repo's docs directory.
 *
 * Runs at build time (each repo wires it into its own `generate:docs` /
 * build script). Copies the docs tree verbatim, then runs the repo's
 * `GenerateDocsFn`s to emit metadata-derived pages into the same tree,
 * and finally writes manifest.json with per-file sha256.
 *
 * The SDK owns the contract + runner; each repo owns its content
 * extractors (e.g. BE: *.meta.ts → entity-field-reference).
 */

import { extJsonStringify } from "../json/ext-json.js";
import {
  copyFile,
  copyTree,
  dirExists,
  fileExists,
  listFilesRecursive,
  readFileBytes,
  removeTree,
  writeTextFile,
} from "../fs-bun/fs-bun.js";
import { joinPath } from "../path/path-utils.js";
import {
  DOCS_PACK_SCHEMA_VERSION,
  type DocsPackFile,
  type DocsPackManifest,
} from "./manifest.js";

/** A generated doc emitted by a repo's extractor. */
export interface GeneratedDoc {
  /** Path relative to the pack root (e.g. "generated/entity-field-reference.mdx"). */
  path: string;
  content: string;
}

/** Context handed to each generator — repos read their own metadata. */
export interface GenerateDocsContext {
  /** Repo/service code as declared in the manifest. */
  repo: string;
  /** Absolute path of the pack output dir (already contains raw docs). */
  outDir: string;
}

export type GenerateDocsFn = (ctx: GenerateDocsContext) => Promise<GeneratedDoc[]>;

export interface BuildDocsPackOptions {
  /** Repo/service code written into the manifest (KB ingest key). */
  repo: string;
  /** Source docs directory (e.g. "docs/user-guide") — copied verbatim.
   * Optional: dev-only services may ship an openapi-only pack. */
  docsDir?: string;
  /** Output dir (e.g. "dist/docs-pack"). Recreated each build. */
  outDir: string;
  /** Metadata-derived doc generators — run after the raw copy. */
  generators?: GenerateDocsFn[];
  /** Optional OpenAPI spec source — copied to outDir/openapi.json. */
  openapiPath?: string;
  /** Optional OpenAPI spec object — serialized to outDir/openapi.json.
   * Preferred over openapiPath: services generate their spec at module
   * load via `buildOpenApiSpec`/`entityCrudSpec`, so the pack always
   * carries the runtime spec with zero file plumbing. */
  openapi?: Record<string, unknown>;
}

// sha256 hex over raw bytes — Bun.CryptoHasher is bun-native sync
// (R.26 option A); the digest is byte-identical to node:crypto's by
// construction (same FIPS 180-4 algorithm), so existing pack manifests
// validate unchanged.
function sha256(content: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

export async function buildDocsPack(opts: BuildDocsPackOptions): Promise<DocsPackManifest> {
  const { repo, docsDir, outDir, generators = [], openapiPath, openapi } = opts;
  if (docsDir && !(await dirExists(docsDir))) {
    throw new Error(`buildDocsPack: docsDir not found: ${docsDir}`);
  }

  const docsOut = joinPath(outDir, "docs");
  // Recreate docs/ each build — stale files must never linger in the pack.
  await removeTree(docsOut);
  if (docsDir) await copyTree(docsDir, docsOut);

  for (const gen of generators) {
    const docs = await gen({ repo, outDir });
    for (const doc of docs) {
      // Bun.write creates parent directories — no mkdir needed.
      await writeTextFile(joinPath(docsOut, doc.path), doc.content);
    }
  }

  let hasOpenapi = false;
  if (openapi) {
    await writeTextFile(joinPath(outDir, "openapi.json"), JSON.stringify(openapi, null, 2));
    hasOpenapi = true;
  } else if (openapiPath && (await fileExists(openapiPath))) {
    await copyFile(openapiPath, joinPath(outDir, "openapi.json"));
    hasOpenapi = true;
  }

  const files: DocsPackFile[] = [];
  // listFilesRecursive returns forward-slashed paths relative to docsOut —
  // the manifest rel-path contract directly, byte-order stable.
  for (const rel of (await dirExists(docsOut)) ? await listFilesRecursive(docsOut) : []) {
    const content = await readFileBytes(joinPath(docsOut, rel));
    files.push({ path: rel, sha256: sha256(content), bytes: content.byteLength });
  }

  const manifest: DocsPackManifest = {
    schema: DOCS_PACK_SCHEMA_VERSION,
    repo,
    generated_at: new Date().toISOString(),
    files,
    has_openapi: hasOpenapi || undefined,
  };
  await writeTextFile(joinPath(outDir, "manifest.json"), extJsonStringify(manifest));
  return manifest;
}
