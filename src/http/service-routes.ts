/**
 * Service routes factory — ONE declaration produces BOTH the request
 * routers and the `/api/v1/openapi.json` spec handler.
 *
 * Why this exists: the spec used to be composed by hand
 * (`entityCrudSpec(entity, { ops: [...] })` next to
 * `makeEntityRouter({ permissions: {...} })`) — the same operation set
 * declared twice, free to drift. Here the entity's `permissions`/`meta`/
 * `duplicate` fields ARE the spec input: every op listed in the spec is
 * the op the router registered, by construction.
 *
 *   routeHandler: makeServiceRoutes({
 *     info: { title: "Webhook", version: "1.0.0" },
 *     entities: [{ entityName: "provider", service, permissions, meta, spec: { label } }],
 *     rpc: [WEBHOOK_ROUTES],
 *   })
 *
 * Returns a factory-branded RouteHandler — pass it directly to
 * `createMicroservice({ routeHandler })` or compose it further.
 */

import {
  makeEntityRouter,
  opPermissions,
  type EntityCustomOp,
  type EntityAction,
  type EntityRouterConfig,
} from "./entity-router.js";
import {
  buildOpenApiSpec,
  entityCrudSpec,
  makeOpenApiHandler,
  rpcSpec,
  type EntityCrudOp,
  type JsonSchema,
} from "./openapi.js";
import {
  composeRouteHandlers,
  makeRpcRouter,
  type EntityOpCta,
  type RpcRoute,
  type RpcRouterDeps,
  type RouteHandler,
} from "./rpc-router.js";
import { validateActionChrome, resolveDisplayTemplate, type BulkCustomAction, type EntityCustomAction, type RowCustomAction } from "@primebrick/core";
import { builtinEntityDecls, builtinRpcRoutes } from "./builtin-entities.js";
import { deriveFieldsecurityDeclaration, type FieldsecurityDeclaration } from "../service/fieldsecurity-declaration.js";
import { deriveDataInventoryDeclaration, type DataInventoryDeclaration } from "../service/datainventory-declaration.js";

/** Entity declaration for `makeServiceRoutes`. `spec` only shapes the
 *  generated OpenAPI block — the router ignores it. Operation set is
 *  derived from `permissions`/`meta`/`duplicate`, never restated. */
export interface EntityRouteDecl<TEntity = unknown> extends EntityRouterConfig<TEntity> {
  spec?: {
    /** OpenAPI tag grouping (default `<entity>s`). */
    tag?: string;
    /** Human label in summaries (default = entityName). */
    label?: string;
    /** Response schema for the list op. */
    listResponse?: JsonSchema;
  };
}

/** The composed route handler returned by `makeServiceRoutes` — carries
 *  the built OpenAPI document so docs-pack builds (`buildDocsPack`) can
 *  embed `handler.spec` without a second spec declaration, and the entity
 *  declarations so the docs emit derives pages from the same object that
 *  serves the routes (one source, never re-imported). `entityDecls` also
 *  feeds `endpoints.entities` in `service.register` — the entity→service
 *  ownership document `/modules` serves and the FE resolves api bases
 *  from. */
export type ServiceRoutesHandler = RouteHandler & {
  readonly spec: Record<string, unknown>;
  readonly entityDecls: EntityRouteDecl[];
  /** Secured-column census derived from the same entity declarations —
   *  fed into `endpoints.fieldsecurity` on service.register. */
  readonly fieldsecurity?: FieldsecurityDeclaration;
  readonly data_inventory?: DataInventoryDeclaration;
};

export interface ServiceRoutesInput {
  /** OpenAPI document info — title is required, version recommended. */
  info: { title: string; version: string; description?: string };
  /**
   * The service's declared schema list (code const — [0] = owned schema).
   * Carried into the builtin decl context so platform surfaces resolve
   * their owned namespace from service identity, never env.
   */
  schemas: readonly string[];
  /** Emitted as `servers[0].url` when present. */
  serverUrl?: string;
  /** Extra top-level OpenAPI tags. */
  tags?: { name: string; description?: string }[];
  /** Entity CRUD routers — routes AND spec derived from one config. */
  entities?: EntityRouteDecl[];
  /** RPC route tables — one makeRpcRouter per entry; `openapi` metadata
   *  on each route feeds `rpcSpec`. An entry may be a bare `RpcRoute[]`
   *  or `{ routes, deps }` when the router needs wiring (e.g. apiKeyPort). */
  rpc?: (RpcRoute[] | { routes: RpcRoute[]; deps?: RpcRouterDeps })[];
}

// Router registration semantics (mirrored from entity-router.ts):
//   enabled(a) = permissions[a] — for `duplicate`, presence is implied by
//   `duplicate !== false` AND the derived `service.clonable` capability
//   (the conventional `<entity>.duplicate.bulk` permission is
//   auto-assigned unless declared). `meta` additionally requires `cfg.meta`.
const OP_ORDER: EntityAction[] = [
  "meta", "list", "export", "get", "create", "update", "delete",
  "purge", "restore", "audit", "duplicate", "bulkDelete", "bulkRestore", "bulkUpdate",
];
const ACTION_TO_SPEC_OP: Partial<Record<EntityAction, EntityCrudOp>> = {
  bulkDelete: "bulk_delete",
  bulkRestore: "bulk_restore",
  bulkUpdate: "bulk_update",
};

function specOpsFor(cfg: EntityRouterConfig): EntityCrudOp[] {
  const enabled = (a: EntityAction): boolean => opPermissions(cfg, a) !== undefined;
  const ops: EntityCrudOp[] = [];
  for (const a of OP_ORDER) {
    if (a === "meta" && !cfg.meta) continue;
    if (!enabled(a)) continue;
    ops.push(ACTION_TO_SPEC_OP[a] ?? (a as EntityCrudOp));
  }
  return ops;
}

/**
 * Build a service's full route surface from one declaration: entity CRUD
 * routers, RPC routers, and the OpenAPI spec handler — spec paths derived
 * from the same route metadata, so a route that exists but isn't
 * documented (or vice versa) is impossible.
 */
export function makeServiceRoutes(input: ServiceRoutesInput): ServiceRoutesHandler {
  const handlers: RouteHandler[] = [];
  const paths: Record<string, unknown> = {};

  // Custom entity ops — RPC routes that declare `entity_op` are attached
  // to the target entity's `meta.actions` with their declared endpoint.
  // Fail-fast at construction (enforcement, not verification):
  //   - entity_op naming an entity with no decl → boot error
  //   - duplicate op on the same entity → boot error
  //   - row_custom_actions/bulk_custom_actions action_name without a
  //     declared op → boot error (dead CTA is a config bug, not a runtime
  //     501 surprise)
  // Built-in entity surfaces are mounted BY CONSTRUCTION — they arrive
  // from registered providers (dal-pg), never from a module's `entities`.
  // A consumer decl colliding with a builtin name is a boot error:
  // builtins may only ever exist through this mount.
  const builtins = builtinEntityDecls(input.schemas);
  const builtinNames = new Set(builtins.map((d) => d.entityName));
  for (const d of input.entities ?? []) {
    if (builtinNames.has(d.entityName)) {
      throw new Error(
        `makeServiceRoutes: entity "${d.entityName}" is a platform builtin — ` +
          `it is mounted by construction and must not be declared in the module`,
      );
    }
  }
  const entityDecls = [...builtins, ...(input.entities ?? [])];
  /** Builtin RPC routes mount through the same `rpc` contract as
   *  module-authored ones — entity_op binding, OpenAPI and mounting
   *  behave identically. */
  const allRpc = [...builtinRpcRoutes(input.schemas), ...(input.rpc ?? [])];
  const customOps = new Map<string, EntityCustomOp[]>();
  // CTA chrome derived from each op route — synthesized into the served
  // `meta.table.row_custom_actions`/`bulk_custom_actions` below.
  const ctaByOp = new Map<string, { cta?: EntityOpCta; route: RpcRoute }>();
  for (const entry of allRpc) {
    const routes = Array.isArray(entry) ? entry : entry.routes;
    for (const r of routes) {
      if (!r.entity_op) continue;
      const { entity, op, cta, crud_action, result_sheet } = r.entity_op;
      if (!entityDecls.some((d) => d.entityName === entity)) {
        throw new Error(
          `makeServiceRoutes: route ${r.method} ${r.path} declares entity_op ` +
            `on "${entity}" which has no entity decl — the op can never be reached`,
        );
      }
      const list = customOps.get(entity) ?? [];
      if (list.some((c) => c.op === op)) {
        throw new Error(
          `makeServiceRoutes: duplicate custom op "${op}" on entity "${entity}" ` +
            `(${r.method} ${r.path})`,
        );
      }
      list.push({
        op, method: r.method, path: r.path, permissions: r.permissions ?? [],
        ...(crud_action ? { crud_action } : {}),
        ...(result_sheet ? { result_sheet } : {}),
        ...(cta?.translation_key ? { label_key: cta.translation_key } : {}),
        ...(cta?.icon ? { icon: cta.icon } : {}),
        ...(cta?.color ? { color: cta.color } : {}),
        ...(cta?.variant ? { variant: cta.variant } : {}),
        ...(cta?.confirm_key ? { confirm_key: cta.confirm_key } : {}),
        ...(cta?.busy_key ? { busy_key: cta.busy_key } : {}),
        ...(cta?.irreversible ? { irreversible: true } : {}),
      });
      customOps.set(entity, list);
      ctaByOp.set(`${entity}:${op}`, { cta, route: r });
    }
  }
  for (const decl of entityDecls) {
    const declaredOps = new Set((customOps.get(decl.entityName) ?? []).map((c) => c.op));
    const chrome = [
      ...(decl.meta?.table?.row_custom_actions ?? []),
      ...(decl.meta?.table?.bulk_custom_actions ?? []),
      ...(decl.meta?.table?.entity_custom_actions ?? []),
    ];
    for (const cta of chrome) {
      if (!declaredOps.has(cta.action_name)) {
        throw new Error(
          `makeServiceRoutes: entity "${decl.entityName}" declares ` +
            `custom action "${cta.action_name}" in meta.table with no backing ` +
            `route — declare entity_op: { entity: "${decl.entityName}", op: ` +
            `"${cta.action_name}" } on its RpcRoute`,
        );
      }
    }
  }

  /**
   * Synthesize `meta.table.row_custom_actions`/`bulk_custom_actions` from
   * the entity's `entity_op` routes — the route is the source of truth.
   * Inferred: placement (`*_all` → bulk), `row_key` (meta `uid`),
   * `translation_key` (`<entities_ns>.actions.<op>`),
   * `required_permission` (route permissions, sentinels → FE names),
   * `require_step_up` (route `mfa`). Authored meta.table entries still
   * merge per `action_name` as explicit overrides.
   */
  const permissionDisplay = (perms: readonly string[]): string[] | undefined =>
    perms.length
      ? perms.map((p) => (p.startsWith("_") ? p.slice(1).toUpperCase() : p))
      : undefined;

  const mergeCtas = <T extends { action_name: string }>(
    synth: T[],
    authored: T[] | undefined,
  ): T[] => {
    const map = new Map(synth.map((c) => [c.action_name, c]));
    for (const a of authored ?? []) map.set(a.action_name, { ...map.get(a.action_name), ...a });
    return [...map.values()];
  };

  function withSynthesizedCtas(
    decl: (typeof entityDecls)[number],
    ops: EntityCustomOp[],
  ): typeof decl.meta {
    const meta = decl.meta;
    if (!meta) return meta;
    const ns = meta.entities_ns ?? "system";
    const uid = meta.uid ?? "uuid";
    const row: RowCustomAction[] = [];
    const bulk: BulkCustomAction[] = [];
    const entityLevel: EntityCustomAction[] = [];
    for (const op of ops) {
      // `crud_action` routes merge INTO the standard action entry —
      // they never synthesize a custom CTA (no doppia CTA).
      if (op.crud_action) continue;
      const bound = ctaByOp.get(`${decl.entityName}:${op.op}`);
      const cta = bound?.cta ?? ({} as EntityOpCta);
      const placement = cta.placement ?? (op.op.endsWith("_all") ? "bulk" : "row");
      const translation_key = cta.translation_key ?? `${ns}.actions.${op.op}`;
      const required_permission = permissionDisplay(op.permissions);
      // Icon↔color contract at declaration construction — a route CTA
      // can never smuggle an invalid color or a divergent semantic pair.
      const chromeErr = validateActionChrome(cta.icon, cta.color, cta.variant);
      if (chromeErr) throw new Error(`entity_op "${decl.entityName}.${op.op}" cta: ${chromeErr}`);
      if (placement === "entity") {
        entityLevel.push({
          action_name: op.op,
          translation_key,
          icon: cta.icon,
          color: cta.color,
          variant: cta.variant,
          required_permission,
          require_step_up: cta.require_step_up ?? !!bound?.route.mfa,
          confirm_key: cta.confirm_key,
        });
      } else if (placement === "row") {
        row.push({
          action_name: op.op,
          translation_key,
          icon: cta.icon,
          color: cta.color,
          variant: cta.variant,
          disabled_when_deleted: cta.disabled_when_deleted,
          required_permission,
          row_key: cta.row_key ?? uid,
          visible_on: cta.visible_on,
          disabled_on: cta.disabled_on,
        });
      } else {
        bulk.push({
          action_name: op.op,
          translation_key,
          icon: cta.icon,
          color: cta.color,
          variant: cta.variant,
          required_permission,
          requires_selection: cta.requires_selection ?? false,
          require_step_up: cta.require_step_up ?? !!bound?.route.mfa,
          confirm_key: cta.confirm_key,
        });
      }
    }
    return {
      ...meta,
      table: {
        ...meta.table,
        row_custom_actions: mergeCtas(row, meta.table?.row_custom_actions),
        bulk_custom_actions: mergeCtas(bulk, meta.table?.bulk_custom_actions),
        entity_custom_actions: mergeCtas(entityLevel, meta.table?.entity_custom_actions),
      },
    };
  }

  for (const decl of entityDecls) {
    const ops = customOps.get(decl.entityName);
    const meta = ops?.length ? withSynthesizedCtas(decl, ops) : decl.meta;
    const effectiveDecl = meta !== decl.meta ? { ...decl, meta } : decl;
    // Ref-display registration — feed the entity's materialized display
    // template (derived from the SAME authored `decl.meta` that serves
    // `/entities/{e}/meta`) into the DAL's ref-join registry through the
    // service's duck-typed sink. Runs at module load — before `initDal`,
    // before any lazy `svc` build — so every `@Ref` pointing here gets
    // its `{key}_name` join from the first request. Domain services own
    // the sink; plain `EntityServiceLike` facades skip it silently.
    (decl.service as { registerRefDisplay?: (d: string | null) => void })
      .registerRefDisplay?.(decl.meta ? resolveDisplayTemplate(decl.meta) : null);
    handlers.push(
      makeEntityRouter(ops ? { ...effectiveDecl, custom_ops: ops } : effectiveDecl),
    );
    Object.assign(
      paths,
      entityCrudSpec(decl.entityName, {
        ops: specOpsFor(decl),
        ...(decl.spec?.tag ? { tag: decl.spec.tag } : {}),
        ...(decl.spec?.label ? { label: decl.spec.label } : {}),
        ...(decl.spec?.listResponse ? { listResponse: decl.spec.listResponse } : {}),
      }),
    );
  }

  for (const entry of allRpc) {
    const routes = Array.isArray(entry) ? entry : entry.routes;
    const deps = Array.isArray(entry) ? {} : (entry.deps ?? {});
    handlers.push(makeRpcRouter(routes, deps));
    Object.assign(paths, rpcSpec(routes));
  }

  const spec = buildOpenApiSpec({
    info: input.info,
    ...(input.serverUrl ? { serverUrl: input.serverUrl } : {}),
    ...(input.tags ? { tags: input.tags } : {}),
    paths,
  });
  handlers.push(makeOpenApiHandler(spec));

  return Object.assign(composeRouteHandlers(...handlers), {
    spec,
    entityDecls,
    ...(deriveFieldsecurityDeclaration(entityDecls) ? { fieldsecurity: deriveFieldsecurityDeclaration(entityDecls) } : {}),
    ...(deriveDataInventoryDeclaration(entityDecls) ? { data_inventory: deriveDataInventoryDeclaration(entityDecls) } : {}),
  });
}
