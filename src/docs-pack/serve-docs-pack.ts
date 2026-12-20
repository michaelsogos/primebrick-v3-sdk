/**
 * `docsPackRouteHandler` — serves the built docs pack over HTTP.
 *
 * `GET /api/v1/system/docs/pack` → `{ manifest, files: [{path, content}] }`
 *
 * Protection: `auth: "public"` at route level because the caller is a
 * service, not a user — the real gate is the internal-provenance verification
 * in `createHttpServer` (proof-of-possession of vault-derived keys),
 * which runs before any route. The route is unreachable without a valid
 * service identity.
 */

import { dirExists, fileExists, listFilesRecursive, readTextFile } from "../fs-bun/fs-bun.js";
import { joinPath } from "../path/path-utils.js";
import { makeRpcRouter, type RouteHandler } from "../http/rpc-router.js";

import { parseDocsPackPayload, type DocsPackPayload } from "./manifest.js";

export const DOCS_PACK_ROUTE = "/api/v1/system/docs/pack";

/**
 * @param packDir absolute path of the built pack (e.g. "dist/docs-pack").
 *   Must contain manifest.json + docs/.
 */
export function docsPackRouteHandler(packDir: string): RouteHandler {
  return makeRpcRouter([
    {
      method: "GET",
      path: DOCS_PACK_ROUTE,
      auth: "public",
      traffic: { class: "internal" },
      openapi: {
        summary: "Serve this service's documentation pack",
        description:
          "Service-to-service endpoint (B11 client-identity gated). Returns the manifest plus the full text of every doc in the pack — pulled by the AI service on service.register for KB ingestion.",
        tags: ["system", "docs"],
      },
      handler: async (): Promise<DocsPackPayload> => {
        const manifestPath = joinPath(packDir, "manifest.json");
        const docsDir = joinPath(packDir, "docs");
        if (!(await fileExists(manifestPath))) {
          throw new Error(`docs pack not built at ${packDir} — run buildDocsPack first`);
        }
        // parseDocsPackPayload strict-checks schema/bytes as numbers —
        // extJsonParse bigint-ifies them and would reject a valid pack.
        const manifest = JSON.parse(await readTextFile(manifestPath));
        // docs/ may be absent on openapi-only packs (dev-only services
        // ship no user docs) — the manifest already reports files: [].
        // listFilesRecursive already yields the forward-slashed rel path
        // contract — no separator plumbing.
        const files = (await dirExists(docsDir))
          ? await Promise.all(
              (await listFilesRecursive(docsDir)).map(async (rel) => ({
                path: rel,
                content: await readTextFile(joinPath(docsDir, rel)),
              })),
            )
          : [];
        const openapiPath = joinPath(packDir, "openapi.json");
        const openapi = (await fileExists(openapiPath)) ? await readTextFile(openapiPath) : undefined;
        return parseDocsPackPayload({ manifest, files, openapi });
      },
    },
  ]);
}
