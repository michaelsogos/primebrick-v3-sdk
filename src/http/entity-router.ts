/**
 * entity-router — canonical CRUD router factory for
 * `/api/v1/entities/{name}` on microservices.
 *
 * The US-edition counterpart of the BE's Express `makeEntityRouter`: the
 * same route table, the same mandatory chain (auth → RBAC → validation →
 * ONE service call → RFC 7807), emitted as governed `RpcRoute`s so the
 * result carries the factory brand required by `createMicroservice`.
 *
 * Standard actions and their defaults (a route is registered iff
 * `permissions.<action>` is present — declaring the permission declares
 * the route, exactly like the BE):
 *
 *   meta         GET    /meta                     -> assembled meta + actions
 *   list         GET    /list      [query schema] -> service.list(query)
 *   create       POST   /          [body schema]  -> service.create(entity) → 201
 *   duplicate    POST   /duplicate [body schema]  -> service.duplicate(uuids)
 *   bulkDelete   POST   /bulk-delete              -> service.bulkDelete(items)
 *   bulkRestore  POST   /bulk-restore             -> service.bulkRestore(items)
 *   get          GET    /:uuid                    -> service.get(uuid)
 *   update       PUT    /:uuid     [body schema]  -> service.update(uuid, entity)
 *   delete       DELETE /:uuid                    -> service.delete(uuid, ?version)
 *   purge        DELETE /:uuid/purge              -> service.purge(uuid, ?version)
 *   restore      POST   /:uuid/restore            -> service.restore(uuid, ?version)
 *   audit        GET    /:uuid/audit [query]      -> service.audit(uuid, page, limit)
 *   auditActors  GET    /audit-actors             -> service.auditActors() (iff implemented; `list` permission)
 *
 * Differences vs the BE version (all structural, no feature drift):
 * - schemas are plain validators `(raw) => T` — the SDK stays zod-free; the
 *   service injects `schema.parse` bound to its own zod (or any validator).
 * - the `{entity, translations}` write envelope becomes `{entity}`-only:
 *   piggyback translation writes are gateway-owned (translations live in
 *   the BE's system schema) — a US entity route MUST NOT accept them. The
 *   caller's create/update schema should `.strict()`-reject a
 *   `translations` key.
 * - `guards` replaces Express action middlewares: an async hook invoked
 *   inside the route's mandatory chain before the service call (e.g. the
 *   MFA step-up consume — B9).
 * - tx orchestration (`runEntityWrite`) is unnecessary: there is no
 *   translations piggyback, so writes are single-call.
 * - `meta.actions` is DERIVED from the registered ops — same canonical op
 *   vocabulary as the BE (`create.single`, `delete.bulk`, ...), with
 *   `enabled: false` for ops whose route was not registered.
 */

import { extJsonStringify } from "../json/ext-json.js";
import type { AuthUser } from "../auth/types.js";
import { isPermissionGranted } from "../auth/permissions.js";
import { STANDARD_OPS, validateActionChrome, resolveDisplayTemplate, type ActionColor, type ActionVariant, type EntityMeta } from "@primebrick/core";
import { type EntityExportConfig, type EntityExportQuery } from "./entity-export.js";
import { derivePullMetaFrame, writeEntityPullStream } from "../export/pull-stream.js";
import { NatsClient } from "../nats/nats-client.js";
import { systemAuthUser } from "../auth/session-context.js";
import { buildNatsAuthHeaders } from "../auth/verify-nats.js";
import { getAuthConfig } from "../auth/auth-config-cache.js";
import { currentServiceCode } from "../service/service-identity.js";
import { newUuidV7 } from "../service/uuid-v7.js";
import { joinPath } from "../path/path-utils.js";
import { readFileBytes } from "../fs-bun/fs-bun.js";
import { withMassExportDetection, filterKeysOf } from "./mass-export-detection.js";
import { entityFieldValidator, assertDerivedEntityFields } from "./entity-field-validator.js";
import { deriveCheckExistsGroups, validateCheckExistsFilters } from "./check-exists.js";
import {
  makeRpcRouter,
  toValidationError,
  ValidationError,
  type RouteHandler,
  type RpcRoute,
  type RpcRouteContext,
} from "./rpc-router.js";

// ─── Structural service contract ─────────────────────────────────────────────
// The SDK cannot import @primebrick/dal-pg (dependency direction is
// dal → sdk, never the reverse) — the contract is declared structurally and
// satisfied by dal-pg's `makeEntityService` output.

export interface EntityServiceLike<TEntity = unknown> {
  list(query: Record<string, unknown>): Promise<unknown>;
  get(uuid: string): Promise<TEntity>;
  create(body: Record<string, unknown>): Promise<TEntity>;
  update(uuid: string, body: Record<string, unknown>): Promise<TEntity>;
  delete(uuid: string, version: number, reasons?: Record<string, string>): Promise<TEntity>;
  restore(uuid: string, version: number, reasons?: Record<string, string>): Promise<TEntity>;
  purge(uuid: string, version: number): Promise<TEntity>;
  duplicate(uuids: string[]): Promise<unknown>;
  bulkDelete(items: Array<{ uuid: string; version: number }>, reasons?: Record<string, string>): Promise<unknown>;
  bulkRestore(items: Array<{ uuid: string; version: number }>, reasons?: Record<string, string>): Promise<unknown>;
  /** Uniform apply-to-all patch — every item carries the same `set` keys
   *  (per-row CAS on `version`, like every bulk). dal-pg `updateMany`. */
  bulkUpdate(items: Array<{ uuid: string; version: number } & Record<string, unknown>>): Promise<unknown>;
  audit(uuid: string, page: number, limit: number): Promise<unknown>;
  /** `options_source:"audit.actors"` vocabulary feed — the entity's own
   *  audit actor columns distinct, label-resolved through
   *  `public.user_profiles`. Optional: `GET /audit-actors` registers only
   *  when the service implements it (dal-pg `makeEntityService` does). */
  auditActors?(q?: {
    page?: number;
    page_size?: number;
    search?: string;
  }): Promise<{
    items: { value: string; label: string; group: number }[];
    page: number;
    page_size: number;
    total: bigint;
  }>;
  /** Wire-shaped unique probe backing the derived `GET check-exists`
   *  route — dal-pg `makeEntityService` implements it (list-filter
   *  conditions in, `SELECT EXISTS` out). Optional: the route registers
   *  only when this is a function AND served meta carries `uniques`. */
  checkExists?(conditions: Array<{ field: string; op: string; value: unknown }>): Promise<boolean>;
  /** Row stream for `export` — the SAME query/filter contract as `list`. */
  stream(query: Record<string, unknown>): AsyncIterable<Record<string, unknown>>;
  /** The entity's `dict` facet — populated by dal-pg `DomainService` when
   *  the entity class carries `@Dict`; injected into served meta. */
  dictFacet?: import("@primebrick/core").DictFacet;
  /** The entity's `relation` facet — populated by dal-pg `DomainService`
   *  when the entity class carries `@Relation`; injected into served meta. */
  relationFacet?: import("@primebrick/core").RelationFacet;
  /** `@AuditTrail()` on the entity class — populated by dal-pg. Drives
   *  `collaboration.enabled` in served meta. Derived, never declared. */
  auditable?: boolean;
  /** `Clonable` mixin on the entity class — populated by dal-pg. Gates
   *  `/duplicate` registration. Derived, never declared. */
  clonable?: boolean;
  /** The entity's persistence table name (plural snake_case) — populated
   *  by dal-pg `DomainService`. The nav derivation builds leaf paths/ids
   *  from it. Derived, never declared. */
  tableName?: string;
}

export type EntityAction =
  | "meta"
  | "list"
  | "export"
  | "create"
  | "duplicate"
  | "bulkDelete"
  | "bulkRestore"
  | "bulkUpdate"
  | "get"
  | "update"
  | "delete"
  | "purge"
  | "restore"
  | "audit";

const ACTION_TO_OP: Record<EntityAction, string> = {
  meta: "meta",
  list: "list",
  export: "export",
  get: "get",
  create: "create.single",
  update: "update.single",
  delete: "delete.single",
  purge: "purge.single",
  restore: "restore.single",
  audit: "read.audit",
  duplicate: "duplicate.bulk",
  bulkDelete: "delete.bulk",
  bulkRestore: "restore.bulk",
  bulkUpdate: "update.bulk",
};

export interface EntityActionMeta {
  op: string;
  permissions: string[];
  sentinel?: string;
  enabled: boolean;
  /** Declared backing route — present on custom ops (and standard ops on
   *  non-standard prefixes). Consumers dispatch writes to this endpoint
   *  instead of recomputing the `/entities/{entity}` convention. */
  endpoint?: { method: string; path: string };
  /** CTA chrome — `actions_overrides`/`crud_action` overrides. Icon+label
   *  +color travel as ONE contract; semantic icons bind their color. */
  label_key?: string;
  icon?: string;
  color?: ActionColor;
  /** CTA shape — `default` or `outline`. CTA-only axis: never reaches
   *  the dialog (`tone="soft"` is the reserved security family). */
  variant?: ActionVariant;
  /** Confirm-dialog message template override (`{entity}`/`{name}` single,
   *  `{count}`/`{entity}` bulk) — see `EntityAction.confirm_key`. */
  confirm_key?: string;
  /** In-flight confirm-button label override — see `EntityAction.busy_key`. */
  busy_key?: string;
  /** Display-once result channel — the op's success response is a
   *  one-time reveal (recovery-codes pattern: credential secrets, KMS
   *  passphrases). Names a remote sheet declared in the owning module's
   *  `nav.sheets[]` (`<module>.<name>`): after a successful dispatch the
   *  host opens it passing the response verbatim as sheet props — the
   *  sheet content is the ONLY surface the reveal ever renders on.
   *  Merged from `entity_op.result_sheet` — never authored by hand. */
  result_sheet?: string;
}

/** A custom entity op bound to an RPC route via `RpcRoute.entity_op` —
 *  attached to `meta.actions` by `makeServiceRoutes` at construction.
 *  `crud_action` merges the route INTO the matching standard action entry
 *  (endpoint + chrome) instead of appending a custom op. */
export interface EntityCustomOp {
  op: string;
  method: string;
  path: string;
  permissions: readonly string[];
  /** Names a standard op this route replaces (`delete`, `restore`, …). */
  crud_action?: string;
  /** CTA chrome inherited by the overridden standard action. */
  label_key?: string;
  icon?: string;
  color?: ActionColor;
  variant?: ActionVariant;
  confirm_key?: string;
  busy_key?: string;
  /** Irreversible operation (oblio-class) — the ONE confirm dialog renders
   *  the irreversible warning chrome. See `EntityActionMeta.irreversible`. */
  irreversible?: boolean;
  /** Display-once result channel — see `EntityActionMeta.result_sheet`.
   *  Inherited by the claimed standard action (`crud_action`) or carried
   *  by the custom op's own entry. */
  result_sheet?: string;
}

const SENTINEL_RE = /^_(public|authenticated_user|authenticated_admin)$/;

export interface EntityRouterConfig<TEntity = unknown> {
  /** Entity URL segment, e.g. "ai_model" → /api/v1/entities/ai_model/* */
  entityName: string;
  service: EntityServiceLike<TEntity>;
  /** Permission per action — presence registers the route. `false`
   *  explicitly DISABLES an op that would otherwise default-on (the
   *  bulk twins inherit their single counterpart's perms — same opt-out
   *  model as `duplicate`). */
  permissions: Partial<Record<EntityAction, readonly string[] | false>>;
  /** Static entity meta — served by GET /meta with derived
   *  `display_name` + `actions` + `collaboration`. When omitted, the meta
   *  route is not registered even if `permissions.meta` is set. */
  meta?: EntityMeta;
  /** A clonable entity may still hide the `/duplicate` route + CTA by
   *  setting `duplicate: false`. On a NON-clonable service the route is
   *  never registered regardless — the flag is ignored. */
  duplicate?: false;
  /**
   * Validators — plain `(raw) => T` functions. `listQuery`/`auditQuery`
   * receive the parsed bracket-notation query object; `createBody`/
   * `updateBody`/`duplicateBody` receive the parsed JSON body and MUST
   * validate the `{entity}` envelope (strict — reject `translations`).
   * Throw `ValidationError` (or anything — it is wrapped) on failure.
   */
  schemas?: {
    listQuery?: (query: Record<string, unknown>) => Record<string, unknown>;
    createBody?: (body: unknown) => { entity: Record<string, unknown> };
    updateBody?: (body: unknown) => { entity: Record<string, unknown> };
    auditQuery?: (query: Record<string, unknown>) => { page: number; limit: number };
    duplicateBody?: (body: unknown) => { uuids: string[] };
    /** Export query — extends the `listQuery` contract with
     *  `file_type`/`locale`/`timezone`. */
    exportQuery?: (query: Record<string, unknown>) => EntityExportQuery;
  };
  /** Export behaviour — column allowlist, template overrides, label
   *  resolution. Requires `permissions.export` (the route) and `meta`
   *  (the column driver). See `entity-export.ts`. */
  export?: EntityExportConfig;
  /** Custom ops emitted into `meta.actions` with their declared
   *  `endpoint` — populated by `makeServiceRoutes` from
   *  `RpcRoute.entity_op` bindings (never authored by hand). */
  custom_ops?: EntityCustomOp[];
  /** Async per-action guards invoked before the service call — the US
   *  replacement for Express action middlewares (MFA step-up, B9). */
  guards?: Partial<Record<EntityAction, (ctx: RpcRouteContext) => void | Promise<void>>>;
  /** Nav derivation opt-out — the ONLY escape hatch: the entity keeps
   *  its routes but contributes no leaf (`derive-entity-nav`). Absence
   *  from the navigation must be a deliberate choice; bridge/edge
   *  entities never need this (`@Relation` suppresses by construction). */
  nav?: false;
}

// ─── Bracket-notation query parser ──────────────────────────────────────────
// `filters[0][field]=x&filters[0][op]==` → { filters: [{field:"x",op:"="}] }
// `search_in[]=a&search_in[]=b`        → { search_in: ["a","b"] }
// `a=1&a=2`                            → { a: ["1","2"] }
// Everything else stays a flat scalar — the same surface Express `qs`
// produces for the canonical entity-list query params.

const BRACKET_RE = /^([^\[\]]+)((?:\[[^\[\]]*\])*)$/;
const INDEX_RE = /^\d+$/;

export function parseBracketQuery(
  params: URLSearchParams,
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [key, value] of params) {
    const m = key.match(BRACKET_RE);
    if (!m) continue;
    const base = m[1]!;
    const segments = [...(m[2] ?? "").matchAll(/\[([^\[\]]*)\]/g)].map(
      (s) => s[1]!,
    );
    if (segments.length === 0) {
      const prev = root[base];
      root[base] =
        prev === undefined
          ? value
          : [...(Array.isArray(prev) ? prev : [prev]), value];
      continue;
    }
    assignBracketPath(root, base, segments, value);
  }
  return root;
}

/**
 * Walk `root[base]` following `segments` — creating `{}`/`[]` containers
 * shaped by the NEXT segment (numeric or `""` → array, otherwise object)
 * — and assign `value` at the leaf. `""` leaf segment pushes onto an array.
 */
function assignBracketPath(
  root: Record<string, unknown>,
  base: string,
  segments: string[],
  value: string,
): void {
  const isIndex = (s: string) => INDEX_RE.test(s);
  const isPush = (s: string) => s === "";
  const wantArray = (s: string | undefined) => s !== undefined && (isIndex(s) || isPush(s));

  // Ensure root[base] container shape matches the first segment.
  if (root[base] === undefined) root[base] = wantArray(segments[0]) ? [] : {};

  let cur = root[base] as Record<string, unknown> | unknown[];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const last = i === segments.length - 1;

    if (Array.isArray(cur)) {
      const idx = isPush(seg) ? cur.length : Number(seg);
      if (last) {
        cur[idx] = value;
      } else {
        if (cur[idx] === undefined || typeof cur[idx] !== "object") {
          cur[idx] = wantArray(segments[i + 1]) ? [] : {};
        }
        cur = cur[idx] as Record<string, unknown> | unknown[];
      }
      continue;
    }

    // object node
    if (last) {
      if (isPush(seg) || isIndex(seg)) {
        const arr = (cur[seg] ??= []) as unknown[];
        if (isPush(seg)) {
          // `key[]` — seg is "" so cur[""] is wrong; push onto the key the
          // caller used. Handled by caller shape: treat as push on a named
          // array stored under the previous key — the parent path already
          // resolved it, so simply push.
          arr.push(value);
        } else {
          arr[Number(seg)] = value;
        }
      } else {
        cur[seg] = value;
      }
      return;
    }

    if (cur[seg] === undefined || typeof cur[seg] !== "object") {
      cur[seg] = wantArray(segments[i + 1]) ? [] : {};
    }
    cur = cur[seg] as Record<string, unknown> | unknown[];
  }
}

// ─── Query coercion ──────────────────────────────────────────────────────────

function requireVersion(query: URLSearchParams): number {
  const raw = query.get("version");
  const n = raw === null ? NaN : Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new ValidationError(
      "Query param 'version' (int) is required for this write",
      "VERSION_REQUIRED",
    );
  }
  return n;
}

/**
 * parseReasons — the first-class `@ReasonOf` write-envelope extraction.
 * Wire shape: bracket notation `reasons[deleted_at]=<label_key>` — keyed
 * by the SOURCE FIELD, the value is the reason row's label_key verbatim.
 * Structural validation only (the dal resolves bindings fail-closed):
 * every entry must be a non-empty string; anything else is a coded 400,
 * never a silent drop.
 */
function parseReasons(query: URLSearchParams): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let seen = false;
  for (const key of query.keys()) {
    const m = /^reasons\[([^\]]+)\]$/.exec(key);
    if (!m) continue;
    seen = true;
    const value = query.get(key);
    if (typeof value !== "string" || value.length === 0) {
      throw new ValidationError(
        `Query param '${key}' must be a non-empty string — the reason label_key verbatim`,
        "REASON_MALFORMED",
      );
    }
    out[m[1]!] = value;
  }
  return seen ? out : undefined;
}

const UUID_PARAM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuidParam(ctx: RpcRouteContext): string {
  const uuid = ctx.params["uuid"];
  if (!uuid || !UUID_PARAM_RE.test(uuid)) {
    throw new ValidationError("Request validation failed");
  }
  return uuid;
}

/** Schema validators are plain `(raw) => T` functions — consumers wire
 *  `zodSchema.parse` directly, whose ZodError must surface as HTTP 400,
 *  not an unhandled 500. Any non-ValidationError throw is wrapped —
 *  `toValidationError` lifts `issues[]` into `extra` and keeps `detail`
 *  human-readable. */
function runValidator<T>(fn: (input: never) => T, input: unknown): T {
  try {
    return fn(input as never);
  } catch (e) {
    throw toValidationError(e);
  }
}

function parseBulkItems(body: unknown): Array<{ uuid: string; version: number }> {
  const items = (body as { items?: unknown })?.items;
  // extJsonParse forces every integer token to native bigint — `version`
  // arrives as bigint on the wire, so accept bigint OR plain integer and
  // normalize to the service's `number` contract (version cols are int4).
  const asVersion = (v: unknown): number | null => {
    if (typeof v === "bigint") return v >= 0n ? Number(v) : null;
    return Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null;
  };
  const parsed = Array.isArray(items)
    ? items.map((i) => ({
        uuid: (i as { uuid?: unknown })?.uuid,
        version: asVersion((i as { version?: unknown })?.version),
      }))
    : [];
  if (
    parsed.length < 1 ||
    parsed.length > 100 ||
    !parsed.every(
      (i) => typeof i.uuid === "string" && UUID_PARAM_RE.test(i.uuid) && i.version !== null,
    )
  ) {
    throw new ValidationError(
      "Body must be { items: [{ uuid, version }] } — 1..100 items",
    );
  }
  return parsed as Array<{ uuid: string; version: number }>;
}

/**
 * `{ items: [{ uuid, version }], set: { col: value } }` — the apply-to-all
 * bulk contract: the same `set` lands on EVERY item (uniform by wire
 * shape, never per-row payloads). `set` keys are validated against the
 * entity's update-editable allowlist when the router carries meta —
 * audited/managed/immutable/calculated columns, the uid and `version`
 * can never ride a bulk patch. With no meta the validator only enforces
 * shape; unknown/stray keys still fail closed at repo.updateMany.
 */
function parseBulkUpdate(
  body: unknown,
  allowlist: ReadonlySet<string> | null,
  meta: EntityMeta | undefined,
): { items: Array<{ uuid: string; version: number }>; set: Record<string, unknown> } {
  const items = parseBulkItems(body);
  const set = (body as { set?: unknown })?.set;
  if (!set || typeof set !== "object" || Array.isArray(set) || Object.keys(set).length === 0) {
    throw new ValidationError("Body must carry a non-empty { set: { col: value } } object");
  }
  if (allowlist) {
    for (const k of Object.keys(set)) {
      if (!allowlist.has(k)) {
        throw new ValidationError(
          `set.${k} is not a bulk-editable column (audited/managed/immutable/calculated, uid or version are excluded)`,
        );
      }
    }
  }
  // The uniform `set` IS one logical changeset applied to every row — the
  // meta-derived invariants hold on the payload itself: the datetime/IANA
  // pair can never ride half-written, value types follow the same update
  // contract as the single-row write path.
  if (meta) {
    assertDerivedEntityFields(meta, set as Record<string, unknown>, { partial: true });
  }
  return { items, set: set as Record<string, unknown> };
}

function defaultDuplicateBody(body: unknown): { uuids: string[] } {
  const uuids = (body as { uuids?: unknown })?.uuids;
  if (
    !Array.isArray(uuids) ||
    uuids.length < 1 ||
    uuids.length > 100 ||
    !uuids.every((u) => typeof u === "string" && UUID_PARAM_RE.test(u))
  ) {
    throw new ValidationError("Body must be { uuids: string[] } — 1..100 uuids");
  }
  return { uuids };
}

// ─── Meta assembly ───────────────────────────────────────────────────────────

/** Bulk twins whose default derives from the single counterpart. */
const BULK_PARENT: Partial<Record<EntityAction, EntityAction>> = {
  bulkDelete: "delete",
  bulkRestore: "restore",
  bulkUpdate: "update",
};


/**
 * FLE wire guard (piece 8 ratified) — the ONE stripping point for secured
 * columns at the owner-service wire boundary. The guard knows nothing about
 * crypto: rows arrive already hydrated (post-decrypt, piece 5) and it only
 * evaluates presence/absence of the `fieldsecurity.{entity}.{column}.read`
 * grant. Grant absent → the property is REMOVED (never null, never sentinel —
 * the NO-PROP wire contract). `isAdmin` is deliberately never consulted:
 * admin is not passpartout on the fieldsecurity namespace — bootstrap is an
 * explicit, audited grant (piece 8.4).
 */
function stripSecuredForUser(
  rows: Array<Record<string, unknown>>,
  meta: { columns?: Array<{ key: string; secured?: boolean }> } | undefined,
  entityName: string,
  user: AuthUser | undefined,
): void {
  const secured = (meta?.columns ?? []).filter((c) => c.secured === true);
  if (secured.length === 0 || rows.length === 0) return;
  // piece 8.3: the bare `*` super-wildcard and the is_admin bypass NEVER
  // honor the fieldsecurity namespace — only explicit in-branch grants count
  // (`fieldsecurity.customer.*` / `fieldsecurity.*` are explicit in-branch).
  const raw = user?.permissions ?? new Set<string>();
  const perms = new Set<string>([...raw].filter((p) => p !== "*"));
  const denied = secured
    .map((c) => ({ key: c.key, perm: `fieldsecurity.${entityName}.${c.key}.read` }))
    .filter((x) => !isPermissionGranted(perms, x.perm));
  if (denied.length === 0) return;
  for (const row of rows) {
    for (const d of denied) {
      if (d.key in row) delete row[d.key];
    }
  }
}

/**
 * FLE wire guard for the audit surface (piece 8 doctrine extended to the
 * version-history read chain) — same rules as `stripSecuredForUser`,
 * delta-aware: the fact-of-change KEY survives (the viewer sees WHICH
 * secured field changed) while every value companion collapses to an empty
 * change object — never null, never a sentinel, and never ciphertext (the
 * service edge has already opened or erased-collapsed it upstream). Same
 * anti-passpartout rule: the bare `*` never honors the fieldsecurity
 * namespace.
 */
function stripSecuredAuditDeltasForUser(
  entries: Array<{ delta?: Record<string, unknown> }>,
  meta: { columns?: Array<{ key: string; secured?: boolean }> } | undefined,
  entityName: string,
  user: AuthUser | undefined,
): void {
  const secured = (meta?.columns ?? []).filter((c) => c.secured === true);
  if (secured.length === 0 || entries.length === 0) return;
  const raw = user?.permissions ?? new Set<string>();
  const perms = new Set<string>([...raw].filter((p) => p !== "*"));
  const denied = secured
    .map((c) => ({ key: c.key, perm: `fieldsecurity.${entityName}.${c.key}.read` }))
    .filter((x) => !isPermissionGranted(perms, x.perm));
  if (denied.length === 0) return;
  for (const entry of entries) {
    const delta = entry?.delta;
    if (!delta || typeof delta !== "object") continue;
    for (const d of denied) {
      if (d.key in delta) delta[d.key] = {};
    }
  }
}

/**
 * Effective permissions for an op — the single source for BOTH route
 * registration (`push`/`specOpsFor`) and `meta.actions` derivation.
 *
 * Default-on model: an op the facade implements is active whenever its
 * privilege basis exists — explicit `permissions.<op>` wins, then the
 * bulk twin inherits the SINGLE counterpart's perms (same privilege
 * class, wider scope). Turning a default-on op OFF is the explicit
 * `permissions.<op> === false` opt-out — same model as `duplicate`,
 * which defaults-on for clonable services.
 */
export function opPermissions(
  cfg: EntityRouterConfig,
  a: EntityAction,
): readonly string[] | undefined {
  const declared = cfg.permissions[a];
  if (declared === false) return undefined;
  if (a === "duplicate") {
    if (cfg.duplicate === false || cfg.service.clonable !== true) return undefined;
    return declared ?? [`${cfg.entityName}.duplicate.bulk`];
  }
  if (declared !== undefined) return declared;
  const parent = BULK_PARENT[a];
  const parentPerms = parent ? cfg.permissions[parent] : undefined;
  return parentPerms === false ? undefined : parentPerms;
}

function deriveActions(
  cfg: EntityRouterConfig,
  registered: Set<EntityAction>,
): EntityActionMeta[] {
  const overrides = cfg.meta?.actions_overrides ?? {};
  const permsFor = (a: EntityAction): readonly string[] | undefined =>
    opPermissions(cfg, a);
  const standard = STANDARD_OPS.map((op) => {
    const action = (Object.keys(ACTION_TO_OP) as EntityAction[]).find(
      (a) => ACTION_TO_OP[a] === op,
    );
    const hasRoute = action !== undefined && registered.has(action);
    const perms = action ? (permsFor(action) ?? []) : [];
    const sentinel = perms.find((p) => SENTINEL_RE.test(p));
    const entry: EntityActionMeta = {
      op,
      permissions: perms.filter((p) => !SENTINEL_RE.test(p)),
      ...(sentinel ? { sentinel } : {}),
      enabled: hasRoute && (overrides[op]?.enabled !== false),
    };
    // `crud_action` override — an RPC route claimed this standard op:
    // merge its declared endpoint + CTA chrome onto the standard entry.
    const replacer = (cfg.custom_ops ?? []).find((c) => c.crud_action === op);
    if (replacer) {
      entry.endpoint = { method: replacer.method, path: replacer.path };
      if (replacer.label_key) entry.label_key = replacer.label_key;
      if (replacer.icon) entry.icon = replacer.icon;
      if (replacer.color) entry.color = replacer.color;
      if (replacer.confirm_key) entry.confirm_key = replacer.confirm_key;
      if (replacer.busy_key) entry.busy_key = replacer.busy_key;
      if (replacer.result_sheet) entry.result_sheet = replacer.result_sheet;
      if (replacer.permissions.length) entry.permissions = replacer.permissions.filter((p) => !SENTINEL_RE.test(p));
      // The override's own permissions gate the op even when the standard
      // entity route was disabled — the RPC is now the backing route.
      entry.enabled = true;
    }
    // `actions_overrides` chrome — same cosmetics contract, authored path.
    const ov = overrides[op];
    if (ov?.label_key) entry.label_key = ov.label_key;
    if (ov?.icon) entry.icon = ov.icon;
    if (ov?.color) entry.color = ov.color;
    if (ov?.variant) entry.variant = ov.variant;
    if (ov?.confirm_key) entry.confirm_key = ov.confirm_key;
    if (ov?.busy_key) entry.busy_key = ov.busy_key;
    // "Modifica" is the primary affordance by DESIGN — the standard edit
    // entry carries `primary` unless a `crud_action`/`actions_overrides`
    // declared a different color (override wins, contract unchanged).
    if (op === "update.single" && entry.color === undefined) entry.color = "primary";
    // Violet IS the clone semantic — duplicate carries it (and its Copy
    // icon) by default so version-history, row CTA, bulk bar and the
    // confirm dialog can never drift on separate conventions.
    if (op === "duplicate.bulk") {
      entry.color ??= "violet";
      entry.icon ??= "copy";
    }
    // `update.bulk` is a WRITE across N rows — confirm-gated by served
    // default (overridable via actions_overrides, chrome contract
    // unchanged). Primary is the edit affordance, pencil its glyph.
    if (op === "update.bulk") {
      entry.color ??= "primary";
      entry.icon ??= "pencil";
      entry.confirm_key ??= "app.common.update_entities_confirm";
    }
    // `export` is a SECONDARY affordance by DESIGN — primary color but
    // outline shape (the ghost-gradient CTA), overridable like all chrome.
    if (op === "export") {
      entry.color ??= "primary";
      entry.variant ??= "outline";
    }
    // Icon↔color + variant contract — the RESOLVED triple is validated
    // once (a `crud_action` CTA + `actions_overrides` could combine into
    // a divergent pair; semantic icons bind their color).
    const chromeErr = validateActionChrome(entry.icon, entry.color, entry.variant);
    if (chromeErr) throw new Error(`entity "${cfg.entityName}" action "${op}": ${chromeErr}`);
    return entry;
  });
  const custom = (cfg.custom_ops ?? [])
    .filter((c) => !c.crud_action)
    .map((c) => {
      const sentinel = c.permissions.find((p) => SENTINEL_RE.test(p));
      return {
        op: c.op,
        permissions: c.permissions.filter((p) => !SENTINEL_RE.test(p)),
        ...(sentinel ? { sentinel } : {}),
        enabled: overrides[c.op]?.enabled !== false,
        endpoint: { method: c.method, path: c.path },
        // Chrome rides meta.actions too — `runEntityOp` reads `confirm_key`
        // from the action entry (not from `table.row_custom_actions`), so
        // a declared `cta.confirm_key` MUST reach here or the op dispatches
        // unconfirmed (gated=false → straight to MFA step-up).
        ...(c.label_key ? { label_key: c.label_key } : {}),
        ...(c.icon ? { icon: c.icon } : {}),
        ...(c.color ? { color: c.color } : {}),
        ...(c.variant ? { variant: c.variant } : {}),
        ...(c.confirm_key ? { confirm_key: c.confirm_key } : {}),
        ...(c.irreversible ? { irreversible: true } : {}),
        ...(c.busy_key ? { busy_key: c.busy_key } : {}),
        ...(c.result_sheet ? { result_sheet: c.result_sheet } : {}),
      };
    });
  return [...standard, ...custom];
}

function assembleMeta(
  cfg: EntityRouterConfig,
  registered: Set<EntityAction>,
): Record<string, unknown> {
  const meta = cfg.meta!;
  return {
    ...meta,
    display_name: resolveDisplayTemplate(meta),
    collaboration: {
      enabled: cfg.service.auditable === true,
      expose_editing_value: true,
    },
    actions: deriveActions(cfg, registered),
    ...(cfg.service.dictFacet !== undefined ? { dict: cfg.service.dictFacet } : {}),
    ...(cfg.service.relationFacet !== undefined ? { relation: cfg.service.relationFacet } : {}),
  };
}

// ─── Factory ─────────────────────────────────────────────────────────────────

export function makeEntityRouter<TEntity = unknown>(
  config: EntityRouterConfig<TEntity>,
): RouteHandler {
  const base = `/api/v1/entities/${config.entityName}`;
  const service = config.service;
  const registered = new Set<EntityAction>();

  // `export` columns derive from `meta` — declaring the permission without
  // the meta is a config error, fail fast at construction.
  if (config.permissions.export && !config.meta) {
    throw new Error(
      `entity-router[${config.entityName}]: permissions.export requires "meta" — export columns derive from it`,
    );
  }

  // Icon↔color contract — fail the process at CONSTRUCTION, not at the
  // first meta request: a divergent pair (semantic icon with a foreign
  // color) or a color outside the closed vocabulary is a declaration bug.
  for (const [op, ov] of Object.entries(config.meta?.actions_overrides ?? {})) {
    const err = validateActionChrome(ov.icon, ov.color, ov.variant);
    if (err) throw new Error(`entity-router[${config.entityName}] actions_overrides["${op}"]: ${err}`);
  }
  for (const c of config.custom_ops ?? []) {
    const err = validateActionChrome(c.icon, c.color, c.variant);
    if (err) throw new Error(`entity-router[${config.entityName}] custom_op "${c.op}": ${err}`);
  }

  // Clone capability is DERIVED from the service (dal-pg probes the entity
  // class) — duplicate config authored on a non-clonable entity is a
  // declaration bug: the route would clone rows without writing the
  // cloned_* audit columns. Fail at construction, not at request time.
  if (service.clonable !== true) {
    if (config.permissions.duplicate || config.schemas?.duplicateBody) {
      throw new Error(
        `entity-router[${config.entityName}]: duplicate configured but the service is not clonable — ` +
          `add the Clonable mixin to the entity class (or remove the duplicate config)`,
      );
    }
  }

  const guard = (a: EntityAction) => config.guards?.[a];
  const runGuard = async (a: EntityAction, ctx: RpcRouteContext) => {
    await guard(a)?.(ctx);
  };

  const enabled = (a: EntityAction): readonly string[] | undefined => {
    return opPermissions(config, a);
  };

  const routes: RpcRoute[] = [];
  const push = (
    a: EntityAction,
    def: Omit<RpcRoute, "permissions" | "handler"> & {
      handler: RpcRoute["handler"];
    },
  ) => {
    const perms = enabled(a);
    if (!perms) return;
    registered.add(a);
    routes.push({ ...def, permissions: perms, auth: "user" });
  };

  if (config.meta) {
    push("meta", {
      method: "GET",
      path: `${base}/meta`,
      handler: async () => assembleMeta(config, registered),
    });
  }

  push("list", {
    method: "GET",
    path: `${base}/list`,
    handler: async (ctx) => {
      const parsed = parseBracketQuery(ctx.query);
      const q = config.schemas?.listQuery
        ? runValidator(config.schemas.listQuery, parsed)
        : parsed;
      const result = (await service.list(q)) as { rows?: unknown[] };
      stripSecuredForUser(
        (result.rows ?? []) as unknown as Array<Record<string, unknown>>,
        config.meta,
        config.entityName,
        ctx.user,
      );
      return result;
    },
  });

  // P8 — the async document-generation channel (architettura ratificata
  // utente 2026-12-27): the click NEVER streams bytes synchronously. The
  // owner evaluates the exact same RBAC guard, mints the generation identity,
  // captures the requester's serialized identity VERBATIM (point-in-time —
  // the document answers the request AS MADE, the audit-honest semantics)
  // and emits a metadata-only generation trigger. Blaise then pulls the rows
  // back through the internal door below, evaluated AS the requester with
  // the identical row/field security. The 202 ack lands only AFTER the
  // JetStream publish ack — durably queued, never optimistically claimed.
  // The synchronous GET export is dead by design: bytes never flow in the
  // request/response round-trip again.
  // Tombstone (P8): the synchronous GET export is contract-dead. Without an
  // explicit registration the path would fall into the `:uuid` route and die
  // as a misleading malformed-uuid 400 — the death of a contract must be
  // stated, never leaked through routing internals. 405 with the pointer to
  // the async channel is the honest lifecycle answer.
  if (config.permissions.export) {
    routes.push({
      method: "GET",
      path: `${base}/export`,
      auth: "user",
      permissions: opPermissions(config, "export") as string[],
      handler: async () => {
        return {
          _control: "response",
          status: 405,
          body: {
            type: "https://primebrick.io/errors/export-channel-migrated",
            title: "Export channel migrated",
            status: 405,
            detail:
              "The synchronous export stream is dead by design (P8 document-generation architecture): POST this same path — the export is generated asynchronously and delivered into your Downloads drive with a mail notification.",
            internal_code: "EXPORT_CHANNEL_MIGRATED",
          },
        };
      },
    });
  }

  push("export", {
    method: "POST",
    path: `${base}/export`,
    body: (raw) => {
      const validate = config.schemas?.exportQuery;
      return validate ? runValidator(validate, raw) : (raw as EntityExportQuery);
    },
    handler: async (ctx) => {
      await runGuard("export", ctx);
      const q = ((ctx.body as EntityExportQuery | undefined) ?? {}) as EntityExportQuery;
      if (q.file_type !== "csv" && q.file_type !== "xlsx" && q.file_type !== "html") {
        throw new ValidationError("Body field 'file_type' must be csv|xlsx|html");
      }
      const userHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries((ctx.req.headers ?? {}) as Record<string, string | string[] | undefined>)) {
        if (k.startsWith("x-user-") && typeof v === "string") userHeaders[k] = v;
      }
      const serviceCode = currentServiceCode();
      // v7 by contract: dal-pg entities validate uuid v7 at the write boundary —
      // a v4 here is rejected by the accepting brick (measured live).
      const generationUuid = newUuidV7();
      const descriptor: Record<string, unknown> = {
        kind: "entity_export",
        service: serviceCode,
        entity: config.entityName,
        file_type: q.file_type,
        user_headers: userHeaders,
      };
      const { file_type: _ft, locale, timezone, ...filters } = q as Record<string, unknown>;
      if (Object.keys(filters).length > 0) descriptor.filters = filters;
      if (typeof locale === "string") descriptor.locale = locale;
      if (typeof timezone === "string") descriptor.timezone = timezone;
      const trigger = {
        generation_uuid: generationUuid,
        template_code: "entity-export",
        payload: descriptor,
        requester_user_uuid: ctx.user?.id ?? null,
      };
      const authHeaders = buildNatsAuthHeaders(systemAuthUser(`system:${serviceCode}`), getAuthConfig());
      await NatsClient.publish("blaise.generate.document", trigger, authHeaders);
      return {
        _control: "response",
        status: 202,
        body: { generation_uuid: generationUuid },
      };
    },
  });

  // P8 — the machine-to-machine pull door (architettura documentale ratificata
  // utente 2026-12-27): Blaise pulls the rows DIRECTLY from the owner, never
  // through NATS, never through the database. The requester's serialized user
  // context travels in the signed internal headers — the exact same transport
  // truth as gateway-proxied user traffic — so the stream is evaluated AS that
  // user: RBAC enforces `{entity}.export` on it through the ordinary route
  // machinery, and the FLE column filter is the identical rule of the export
  // path. Rows leave as NDJSON pull frames (`writeEntityPullStream`), unbounded
  // by design, never staged, never buffered.
  if (config.permissions.export && config.meta) {
    const exportPerms = opPermissions(config, "export");
    if (exportPerms) {
      routes.push({
        method: "POST",
        path: `${base}/internal/stream`,
        auth: "user",
        traffic: { class: "internal" },
        permissions: exportPerms as string[],
        body: (raw) => raw as EntityExportQuery,
        handler: async (ctx) => {
          const q = ((ctx.body as EntityExportQuery | undefined) ?? {}) as EntityExportQuery;
          if (q.file_type !== "csv" && q.file_type !== "xlsx" && q.file_type !== "html") {
            throw new ValidationError("Body field 'file_type' must be csv|xlsx|html");
          }
          const rawPullPerms = ctx.user?.permissions ?? new Set<string>();
          const pullPerms = new Set<string>([...rawPullPerms].filter((pp) => pp !== "*"));
          const pullMeta = {
            ...config.meta!,
            columns: (config.meta!.columns ?? []).filter((c) => {
              if (c.secured !== true) return true;
              return isPermissionGranted(pullPerms, `fieldsecurity.${config.entityName}.${c.key}.export`);
            }),
          };
          const { metaFrame } = await derivePullMetaFrame(
            {
              entityName: config.entityName,
              meta: pullMeta as typeof config.meta & object,
              export: config.export,
            },
            q,
          );
          ctx.res.writeHead(200, { "Content-Type": "application/x-ndjson" });
          await writeEntityPullStream(
            ctx.res,
            metaFrame,
            withMassExportDetection(service.stream(q), {
              entityName: config.entityName,
              fileType: q.file_type as string,
              actor: ctx.user?.id ?? null,
              ip:
                (ctx.req.headers as Record<string, string | undefined>)["x-forwarded-for"] ??
                ctx.req.socket?.remoteAddress ??
                null,
              filterKeys: filterKeysOf(q as Record<string, unknown>),
            }),
          );
          ctx.res.end();
        },
      });

      // P8 — export layout template door: the template is OWNER truth
      // (`templates/<entity>_export_template.<ext>` convention, per-entity
      // overrides in config.export.templates). Blaise pulls the bytes over
      // the same signed machine-to-machine channel as the rows — never in
      // the generation payload (metadata-only contract), never through
      // avalon for this transit, edits go live at the next render. Same
      // RBAC surface as the pull: the template only exists to serve an
      // export, so the export permission is the honest gate.
      routes.push({
        method: "POST",
        path: `${base}/internal/export-template`,
        auth: "user",
        traffic: { class: "internal" },
        permissions: exportPerms as string[],
        body: (raw) => raw as { file_type?: string },
        handler: async (ctx) => {
          const ft = (ctx.body as { file_type?: string } | undefined)?.file_type;
          const ext = ft === "html" ? "html" : "xlsx";
          const templatePath =
            config.export?.templates?.[ext as "xlsx" | "html"] ??
            joinPath(process.cwd(), "templates", `${config.entityName}_export_template.${ext}`);
          let bytes: Uint8Array;
          try {
            bytes = await readFileBytes(templatePath);
          } catch {
            throw new Error(
              `export template missing: ${templatePath} — the brick declares export for '${config.entityName}' but carries no layout template`,
            );
          }
          ctx.res.writeHead(200, { "Content-Type": "application/octet-stream" });
          ctx.res.end(Buffer.from(bytes));
        },
      });
    }
  }

  push("create", {
    method: "POST",
    path: base,
    body: (raw) => {
      // Meta-declared field rules are the DEFAULT contract (same core
      // predicates the FE binds into zod). A hand schema wins shape and
      // coercion, but NEVER bypasses the meta-derived invariants — when
      // both exist the derived rules compose on the raw wire entity.
      const validate =
        config.schemas?.createBody ??
        (config.meta ? entityFieldValidator(config.meta) : undefined);
      const validated = validate ? validate(raw) : (raw as { entity: Record<string, unknown> });
      if (!validated || typeof validated !== "object" || !("entity" in validated)) {
        throw new ValidationError("Body must be the { entity } envelope");
      }
      if (config.schemas?.createBody && config.meta) {
        const rawEntity = (raw as Record<string, unknown> | null)?.entity;
        if (rawEntity && typeof rawEntity === "object" && !Array.isArray(rawEntity)) {
          assertDerivedEntityFields(config.meta, rawEntity as Record<string, unknown>);
        }
      }
      return validated;
    },
    handler: async (ctx) => {
      await runGuard("create", ctx);
      const created = await service.create((ctx.body as { entity: Record<string, unknown> }).entity);
      ctx.res.writeHead(201, { "Content-Type": "application/json" });
      ctx.res.end(extJsonStringify(created));
    },
  });

  push("duplicate", {
    method: "POST",
    path: `${base}/duplicate`,
    body: (raw) =>
      config.schemas?.duplicateBody
        ? config.schemas.duplicateBody(raw)
        : defaultDuplicateBody(raw),
    handler: async (ctx) => {
      await runGuard("duplicate", ctx);
      return service.duplicate((ctx.body as { uuids: string[] }).uuids);
    },
  });

  push("bulkDelete", {
    method: "POST",
    path: `${base}/bulk-delete`,
    body: (raw) => parseBulkItems(raw),
    handler: async (ctx) => {
      await runGuard("bulkDelete", ctx);
      return service.bulkDelete(ctx.body as Array<{ uuid: string; version: number }>, parseReasons(ctx.query));
    },
  });

  push("bulkRestore", {
    method: "POST",
    path: `${base}/bulk-restore`,
    body: (raw) => parseBulkItems(raw),
    handler: async (ctx) => {
      await runGuard("bulkRestore", ctx);
      return service.bulkRestore(ctx.body as Array<{ uuid: string; version: number }>, parseReasons(ctx.query));
    },
  });

  // Bulk-editable allowlist — derived once at construction from served
  // meta: physical writable columns only (never audited, managed,
  // immutable, calculated/virtual, the uid or `version`).
  const bulkSetAllowlist = config.meta?.columns
    ? new Set(
        config.meta.columns
          .filter((c) => !c.audited && !c.managed && !c.immutable && !c.kind && c.key !== config.meta!.uid && c.key !== "version")
          .map((c) => c.key),
      )
    : null;

  push("bulkUpdate", {
    method: "POST",
    path: `${base}/bulk-update`,
    body: (raw) => parseBulkUpdate(raw, bulkSetAllowlist, config.meta),
    handler: async (ctx) => {
      await runGuard("bulkUpdate", ctx);
      const { items, set } = ctx.body as { items: Array<{ uuid: string; version: number }>; set: Record<string, unknown> };
      return service.bulkUpdate(items.map((i) => ({ ...i, ...set })));
    },
  });

  // audit-actors — the `options_source:"audit.actors"` vocabulary feed:
  // DISTINCT writers of this entity's audit columns, label-resolved
  // server-side. Gated on the `list` permission (filter options are a
  // list-UX read) AND on capability PRESENCE — the service exposes
  // `auditActors` only when audit columns exist (`Auditable` mixin).
  // The audit-trail flag (`hasAuditTrail`) is a different capability:
  // a table can stamp writers without keeping a change log.
  // MUST precede `/:uuid` — literal segments before param captures.
  if (config.permissions.list && typeof service.auditActors === "function") {
    routes.push({
      method: "GET",
      path: `${base}/audit-actors`,
      permissions: config.permissions.list,
      auth: "user",
      handler: async (ctx) => {
        const parsed = parseBracketQuery(ctx.query);
        return (
          (await service.auditActors?.({
            page: Math.max(1, Number(parsed.page) || 1),
            page_size: Number(parsed.page_size) || undefined,
            search: typeof parsed.search === "string" ? parsed.search : undefined,
          })) ?? { items: [], page: 1, page_size: 100, total: 0n }
        );
      },
    });
  }

  // check-exists — the derived unique-probe route: answers `{ available }`
  // for a prospective row's unique-group values. Derivation (never
  // declaration): registers iff the service implements `checkExists` AND
  // served meta carries at least one `uniques` group (dal-pg projection).
  // Gated on the `list` permission — the probe is a filtered read over the
  // same surface. Validation is exact-match against one group's field set
  // (fail closed); the only extra filter allowed is the uid `!=`
  // self-exclusion of update surfaces.
  // MUST precede `/:uuid` — literal segments before param captures.
  if (
    config.permissions.list &&
    config.meta &&
    typeof service.checkExists === "function" &&
    deriveCheckExistsGroups(config.meta).size > 0
  ) {
    routes.push({
      method: "GET",
      path: `${base}/check-exists`,
      permissions: config.permissions.list,
      auth: "user",
      handler: async (ctx) => {
        const parsed = parseBracketQuery(ctx.query);
        const filters = validateCheckExistsFilters(config.meta!, parsed.filters);
        const exists = await service.checkExists!(filters);
        return { available: !exists };
      },
    });
  }

  push("get", {
    method: "GET",
    path: `${base}/:uuid`,
    handler: async (ctx) => {
      const row = await service.get(requireUuidParam(ctx));
      stripSecuredForUser([row as unknown as Record<string, unknown>], config.meta, config.entityName, ctx.user);
      return row;
    },
  });

  push("update", {
    method: "PUT",
    path: `${base}/:uuid`,
    body: (raw) => {
      const validate =
        config.schemas?.updateBody ??
        (config.meta ? entityFieldValidator(config.meta, { partial: true }) : undefined);
      const validated = validate ? validate(raw) : (raw as { entity: Record<string, unknown> });
      if (!validated || typeof validated !== "object" || !("entity" in validated)) {
        throw new ValidationError("Body must be the { entity } envelope");
      }
      if (config.schemas?.updateBody && config.meta) {
        const rawEntity = (raw as Record<string, unknown> | null)?.entity;
        if (rawEntity && typeof rawEntity === "object" && !Array.isArray(rawEntity)) {
          assertDerivedEntityFields(config.meta, rawEntity as Record<string, unknown>, { partial: true });
        }
      }
      return validated;
    },
    handler: async (ctx) => {
      const uuid = requireUuidParam(ctx);
      await runGuard("update", ctx);
      return service.update(uuid, (ctx.body as { entity: Record<string, unknown> }).entity);
    },
  });

  push("purge", {
    method: "DELETE",
    path: `${base}/:uuid/purge`,
    handler: async (ctx) => {
      const uuid = requireUuidParam(ctx);
      await runGuard("purge", ctx);
      return service.purge(uuid, requireVersion(ctx.query));
    },
  });

  push("delete", {
    method: "DELETE",
    path: `${base}/:uuid`,
    handler: async (ctx) => {
      const uuid = requireUuidParam(ctx);
      await runGuard("delete", ctx);
      return service.delete(uuid, requireVersion(ctx.query), parseReasons(ctx.query));
    },
  });

  push("restore", {
    method: "POST",
    path: `${base}/:uuid/restore`,
    handler: async (ctx) => {
      const uuid = requireUuidParam(ctx);
      await runGuard("restore", ctx);
      return service.restore(uuid, requireVersion(ctx.query), parseReasons(ctx.query));
    },
  });

  push("audit", {
    method: "GET",
    path: `${base}/:uuid/audit`,
    handler: async (ctx) => {
      const uuid = requireUuidParam(ctx);
      const parsed = parseBracketQuery(ctx.query);
      const q = config.schemas?.auditQuery
        ? runValidator(config.schemas.auditQuery, parsed)
        : {
            page: Math.max(1, Number(parsed.page) || 1),
            limit: Math.min(50, Math.max(1, Number(parsed.limit) || 50)),
          };
      const result = (await service.audit(uuid, q.page, q.limit)) as {
        data?: Array<{ delta?: Record<string, unknown> }>;
      };
      stripSecuredAuditDeltasForUser(result.data ?? [], config.meta, config.entityName, ctx.user);
      return result;
    },
  });

  // Resolved-pair enforcement at CONSTRUCTION — deriveActions merges
  // crud_action chrome + actions_overrides onto each standard op, and a
  // pair that only diverges after the merge must fail the process here,
  // not at the first /meta request.
  if (config.meta) deriveActions(config, registered);

  const handler = makeRpcRouter(routes);
  // Extraction/introspection seam — the served meta is a construction-time
  // constant, auth-invariant by design (the route handler closes over no
  // request): attach the assembled object to the branded handler so
  // extraction tooling and conformance testees capture the REAL derivation
  // instead of replicating it. Custom ops injected by makeServiceRoutes
  // flow through `config.custom_ops` before this point, so the sidecar is
  // the complete served form.
  if (config.meta && registered.has("meta")) {
    (handler as EntityMetaCarrier).entityMeta = assembleMeta(config, registered);
  }
  return handler;
}

/** Sidecar carrier — the assembled /meta object attached at construction. */
export interface EntityMetaCarrier {
  entityMeta?: Record<string, unknown>;
}
