/**
 * Service nav-declaration contract — validator + the ONLY path builder.
 *
 * A module's `service.register` payload carries `endpoints.nav`
 * ({route_prefixes, nav, routes}) — validated HERE at enrollment so a
 * malformed declaration is rejected before it can poison `/modules`.
 *
 * Conventions enforced mechanically — error today, error tomorrow:
 *
 * - R1 plural list leaf — `routes[].kind === 'list'` must end in a plural
 *   segment (`pluralize.isPlural`). `/system/chancellor/job-schedules` ✓,
 *   `/system/job` ✗. Entities are singular, their pages/routes plural.
 * - R2 nav leaf — a leaf nav href that resolves to a declared `list`
 *   route inherits R1; a href resolving to another kind is exempt; a href
 *   resolving to NOTHING must itself be plural or in
 *   `SINGULAR_NAV_ALLOWLIST` (extending it is a deliberate code change).
 * - R3 create/detail leaf — `kind === 'create'` → leaf is exactly
 *   `create`; `kind === 'detail'` → leaf is a `[param]` segment.
 *   `create` is THE convention — `/new` is rejected.
 * - R4 the bare prefix is a namespace, never a page — no `route` or nav
 *   `href` may EQUAL a declared `route_prefix`; every leaf lives
 *   strictly under it. GOTO(module) resolves the default leaf instead.
 * - R5 exactly one leaf nav item flags `default: true` — the module's
 *   landing page. It must resolve to a declared route and never carry
 *   `children`.
 * - Item `access` is not declarable AT ALL — every leaf's access key is
 *   DERIVED from its route (`accessLeafKey` under the module namespace);
 *   a hand-written key can only drift. Nav links, routes and sheets
 *   carrying `access:` are rejected.
 *
 * Path construction is never a literal: {@link entityPaths} derives
 * list/create/detail from the leaf — modules compute, they don't write.
 */

import pluralize from "pluralize";

import { isAccessKey } from "../auth/access.js";
import { extJsonStringify } from "../json/ext-json.js";
import { allowedKeyNamespaces, keyNamespaceOf } from "@primebrick/core";

export const PAGE_ROUTE_KINDS = new Set(["list", "detail", "create", "page", "dict", "explorer"]);

/**
 * Leaf nav segments allowed to stay singular when they resolve to no
 * declared route — kept deliberately tiny; extending it is an explicit
 * diff, never an accident.
 */
export const SINGULAR_NAV_ALLOWLIST = new Set<string>(["profile"]);

/**
 * The ONLY constructor of entity route paths — modules declare routes
 * through this builder instead of writing string literals, so the
 * `/{list}` / `/{list}/create` / `/{list}/[param]` shape can never
 * diverge by hand.
 */
export function entityPaths(
  prefix: string,
  listLeaf: string,
  detailParam = "uuid",
): { list: string; create: string; detail: string } {
  const base = `${prefix.replace(/\/+$/, "")}/${listLeaf}`;
  return { list: base, create: `${base}/create`, detail: `${base}/[${detailParam}]` };
}

/** Last static segment of a route path — `null` for param segments. */
function leafOf(path: string): string | null {
  const leaf = path.split("/").filter(Boolean).pop() ?? "";
  return leaf.startsWith("[") ? null : leaf;
}

function isPluralLeaf(leaf: string): boolean {
  return pluralize.isPlural(leaf);
}

const DETAIL_LEAF_RE = /^\[[a-zA-Z0-9_]+\]$/;

/**
 * Positive-integer check on the wire type — the ext-json codec decodes
 * every JSON integer as `bigint`, so declared integers arrive as `2n`,
 * never `2`. Accepts both shapes within safe range.
 */
function isPositiveWireInt(v: unknown): boolean {
  if (typeof v === "number") return Number.isInteger(v) && v >= 1;
  if (typeof v === "bigint") return v >= 1n && v <= BigInt(Number.MAX_SAFE_INTEGER);
  return false;
}

/**
 * Validate `page_props.form` — the entity-form archetype declaration:
 * `fields` is the ordered placement list (every `key` must be a string —
 * the host resolves it against served meta.columns and fails on drift),
 * `validators` names host-implemented cross-field rules. Placement keys
 * are a CLOSED set — an unknown key is a declaration bug, rejected here.
 */
const FORM_FIELD_KEYS = new Set([
  "key", "col", "span", "row", "row_span", "section",
  "default_value", "placeholder_key", "required",
]);
/** Keys hoisted onto `MetaColumn` — a placement carrying them is a
 *  declaration bug, rejected with the target named explicitly (a bare
 *  "unknown key" would hide where the contract now lives). */
const PLACEMENT_MOVED_KEYS = new Set(["widget", "options_source", "allow_create"]);
/** Served/derived `MetaColumn` semantics — `kind` (calculated/virtual
 *  projection), `managed`/`audited` (withColumnConstraints-derived),
 *  `uid` (the identity role — rendered as the uid pill, never a widget),
 *  `hidden` (total suppression). A placement declaring them attempts to
 *  author column semantics in page layout — rejected with the source
 *  named, never a bare "unknown key". */
const PLACEMENT_SERVED_KEYS = new Set(["kind", "managed", "audited", "uid", "hidden"]);

function validateFormPage(form: unknown, path: string): string | null {
  if (!form || typeof form !== "object" || Array.isArray(form)) {
    return `${path}: form must be an object {fields, validators?}`;
  }
  const f = form as Record<string, unknown>;
  for (const k of Object.keys(f)) {
    if (k !== "fields" && k !== "validators") {
      return `${path}: unknown key '${k}' — closed contract {fields, validators?}`;
    }
  }
  if (!Array.isArray(f["fields"]) || (f["fields"] as unknown[]).length === 0) {
    return `${path}.fields: must be a non-empty array of field placements`;
  }
  const seen = new Set<string>();
  for (let i = 0; i < (f["fields"] as unknown[]).length; i++) {
    const fp = (f["fields"] as unknown[])[i];
    const fpp = `${path}.fields[${i}]`;
    if (!fp || typeof fp !== "object" || Array.isArray(fp)) {
      return `${fpp}: field placement must be an object {key, …}`;
    }
    const pd = fp as Record<string, unknown>;
    for (const k of Object.keys(pd)) {
      if (PLACEMENT_MOVED_KEYS.has(k)) {
        return `${fpp} ('${pd["key"]}'): '${k}' belongs on MetaColumn (meta.columns['${pd["key"]}']) — ` +
          `it is the column's semantic input contract, not page layout; move it to the entity meta`;
      }
      if (PLACEMENT_SERVED_KEYS.has(k)) {
        return `${fpp} ('${pd["key"]}'): '${k}' is served MetaColumn semantics — ` +
          `derived/owned by the entity meta and its constraint helpers, never authored in page layout`;
      }
      if (!FORM_FIELD_KEYS.has(k)) {
        return `${fpp}: unknown placement key '${k}' — closed set`;
      }
    }
    if (typeof pd["key"] !== "string" || !pd["key"]) {
      return `${fpp}: 'key' is required — the entity column the field binds`;
    }
    if (seen.has(pd["key"] as string)) {
      return `${fpp} ('${pd["key"]}'): duplicate field placement`;
    }
    seen.add(pd["key"] as string);
    for (const k of ["col", "span", "row", "row_span"] as const) {
      if (pd[k] !== undefined && !isPositiveWireInt(pd[k])) {
        return `${fpp} ('${pd["key"]}'): ${k} must be a positive integer (grid placement)`;
      }
    }
    if (pd["required"] !== undefined && typeof pd["required"] !== "boolean") {
      return `${fpp} ('${pd["key"]}'): required must be a boolean`;
    }
    for (const k of ["section", "placeholder_key"] as const) {
      if (pd[k] !== undefined && typeof pd[k] !== "string") {
        return `${fpp} ('${pd["key"]}'): ${k} must be a string`;
      }
    }
  }
  if (f["validators"] !== undefined) {
    if (!Array.isArray(f["validators"]) || !(f["validators"] as unknown[]).every((v) => typeof v === "string" && v)) {
      return `${path}.validators: must be an array of non-empty validator keys`;
    }
  }
  return null;
}

/**
 * Lane-instance grammar — a service code lane-suffixed under its own root
 * module (`avalon_drivex` with part_of `avalon`) IS the root module
 * incarnated inside a lane runtime: within the lane world it is the only
 * avalon, so it inherits the module surface wholesale — FE route prefix,
 * access namespace, i18n/sheet key namespaces. The lane suffix qualifies
 * the INSTANCE (registry row, `/svc/` addressing), never the module
 * surface. System-rooted services keep the nested derivation: the root
 * anchor cannot express the module code there, so the lane grammar for
 * system modules is deliberately unexpressed until a lane needs it.
 */
export function effectiveModuleCode(code: string, partOf: string): string {
  if (partOf !== "system" && partOf !== code && code.startsWith(`${partOf}_`)) return partOf;
  return code;
}

/**
 * A module's access-axis namespace — `access.{app}.{module}` with the
 * `part_of === code` collapse (same rule as the URL prefix). Declared
 * `access` keys on the nav declaration MUST live under it: job can only
 * gate `access.system.chancellor.*`, never `access.system.settings.*`.
 */
export function accessNamespace(code: string, partOf: string): string {
  const mc = effectiveModuleCode(code, partOf);
  return partOf === mc ? `access.${mc}` : `access.${partOf}.${mc}`;
}

function validateModuleAccess(
  ns: string,
  value: unknown,
  path: string,
): string | null {
  if (value === undefined) {
    // The namespace declaration is mandatory: a nav declaration IS
    // exposed surface — without it no leaf key can be derived.
    return `${path}: module-level access is required — must be exactly '${ns}' (the module's access namespace; declared nav is exposed surface)`;
  }
  if (!isAccessKey(value)) {
    return `${path}: access must be an 'access.{app}.{module}' key`;
  }
  if (value !== ns) {
    return `${path}: module-level access must be exactly '${ns}'`;
  }
  return null;
}

/** `access` is never declarable on nav/route/sheet items — keys derive. */
function validateNoItemAccess(obj: Record<string, unknown>, path: string): string | null {
  if (obj["access"] !== undefined) {
    return `${path}: 'access' is not declarable on items — every leaf's access key is DERIVED from its route under the module namespace (accessLeafKey)`;
  }
  return null;
}

/**
 * Validate one `routes[]` entry — shared by the module's own census and
 * each sibling's (`siblings[].routes`). `strictlyUnderAny` binds the
 * prefix set of the DECLARING block (module or sibling).
 */
function validateRouteEntry(
  rd: Record<string, unknown>,
  path: string,
  strictlyUnderAny: (p: string) => boolean,
): string | null {
  if (typeof rd["route"] !== "string" || !(rd["route"] as string).startsWith("/")) {
    return `${path}: route must be an absolute FE path`;
  }
  const route = rd["route"] as string;
  if (!strictlyUnderAny(route)) {
    return `${path}: route '${route}' must live strictly under a declared route_prefix — the bare prefix is the module namespace, never a page`;
  }
  if (typeof rd["kind"] !== "string" || !PAGE_ROUTE_KINDS.has(rd["kind"] as string)) {
    return `${path}: kind must be one of ${[...PAGE_ROUTE_KINDS].join("|")}`;
  }
  const kind = rd["kind"] as string;
  const leaf = leafOf(route);
  const rawLeaf = route.split("/").filter(Boolean).pop() ?? "";
  // R1 — list-shaped pages are plural: entities are singular, their routes
  // are the plural table/page surface (`/customers`, `/job-schedules`).
  // `dict` shares the shape: its page IS the entity's plural surface.
  if ((kind === "list" || kind === "dict") && leaf !== null && !isPluralLeaf(leaf)) {
    return `${path}: ${kind} route '${route}' must end in a plural segment (got '${leaf}') — convention: entities singular, pages/routes plural`;
  }
  // `dict` binds an entity surface — the archetype resolves meta.rows off it.
  if (kind === "dict" && (typeof rd["entity"] !== "string" || !rd["entity"])) {
    return `${path}: dict route '${route}' must declare its entity`;
  }
  // R3 — create/detail shapes are derived, never free-chosen:
  // `create` leaf is THE convention; detail leaf is a [param].
  if (kind === "create" && leaf !== "create") {
    return `${path}: create route '${route}' must end in '/create' (the single convention — '/new' is rejected)`;
  }
  if (kind === "detail" && !DETAIL_LEAF_RE.test(rawLeaf)) {
    return `${path}: detail route '${route}' must end in a '[param]' segment (got '${rawLeaf}')`;
  }
  if (rd["component_url"] !== undefined && typeof rd["component_url"] !== "string") {
    return `${path}: component_url must be a string`;
  }
  if (rd["description_key"] !== undefined && (typeof rd["description_key"] !== "string" || !rd["description_key"])) {
    return `${path}: description_key must be a non-empty i18n key`;
  }
  if (rd["chrome"] !== undefined && rd["chrome"] !== "host" && rd["chrome"] !== "remote") {
    return `${path}: chrome must be 'host' or 'remote'`;
  }
  if (rd["chrome"] === "remote" && typeof rd["component_url"] !== "string") {
    return `${path}: chrome:'remote' is only valid on remote routes (component_url required)`;
  }
  if (rd["page_props"] !== undefined) {
    if (!rd["page_props"] || typeof rd["page_props"] !== "object" || Array.isArray(rd["page_props"])) {
      return `${path}: page_props must be an object`;
    }
    const pp = rd["page_props"] as Record<string, unknown>;
    if (pp["form"] !== undefined) {
      const formErr = validateFormPage(pp["form"], `${path}.page_props.form`);
      if (formErr) return formErr;
    }
  }
  return validateNoItemAccess(rd, path);
}

function validateNavLink(
  code: string,
  strictlyUnderAny: (p: string) => boolean,
  link: unknown,
  path: string,
): string | null {
  if (!link || typeof link !== "object" || Array.isArray(link)) {
    return `endpoints.nav.nav ${path}: nav node must be an object`;
  }
  const l = link as Record<string, unknown>;
  if (typeof l["id"] !== "string" || !l["id"]) return `endpoints.nav.nav ${path}: missing node id`;
  if (l["id"] === "global_settings") {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): 'global_settings' is a reserved structural id — it exists only in the root projection of the BE-owned reserved settings module, never inside service declarations`;
  }
  if (typeof l["label_key"] !== "string" || !l["label_key"]) {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): missing label_key`;
  }
  const ns = keyNamespaceOf(l["label_key"] as string);
  if (ns === null || !allowedKeyNamespaces(code).has(ns)) {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): label_key '${l["label_key"]}' is outside the module namespace '${code}.*' and CORE namespaces (app.*, system.*)`;
  }
  if (l["icon"] !== undefined && typeof l["icon"] !== "string") {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): icon must be a lucide name string`;
  }
  const itemAccessErr = validateNoItemAccess(l, `endpoints.nav.nav ${path} ('${l["id"]}')`);
  if (itemAccessErr) return itemAccessErr;
  if (l["children"] !== undefined && !Array.isArray(l["children"])) {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): children must be an array`;
  }
  const isGroup = Array.isArray(l["children"]);
  if (isGroup) {
    // GROUP — virtual structure, never a page: href/default/sidebar are
    // leaf-only semantics. Only groups nest; a group carrying leaf
    // semantics is a declaration bug, rejected at enrollment.
    // `kind` is the discriminator the core algebra reads — children-presence
    // alone is not the contract: without the explicit kind a node would
    // validate here as a group yet be consumed as a leaf downstream,
    // silently dropping its children from the census.
    if (l["kind"] !== "group") {
      return `endpoints.nav.nav ${path} ('${l["id"]}'): a node with children must declare kind: "group" — kind is the discriminator the core algebra reads, children-presence is not the contract`;
    }
    if (l["href"] !== undefined) {
      return `endpoints.nav.nav ${path} ('${l["id"]}'): groups are hrefless — a group is virtual structure, never a navigable page`;
    }
    if (l["default"] !== undefined) {
      return `endpoints.nav.nav ${path} ('${l["id"]}'): default can only flag a leaf item — a parent with children is a group, not a page`;
    }
    if (l["sidebar"] !== undefined) {
      return `endpoints.nav.nav ${path} ('${l["id"]}'): sidebar visibility is leaf-only — groups surface through their visible descendants`;
    }
    for (let i = 0; i < (l["children"] as unknown[]).length; i++) {
      const err = validateNavLink(code, strictlyUnderAny, (l["children"] as unknown[])[i], `${path}.children[${i}]`);
      if (err) return err;
    }
    return null;
  }
  // LEAF — the only navigable node: href is required.
  if (typeof l["href"] !== "string" || !(l["href"] as string).startsWith("/")) {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): a leaf requires href — terminal leaves are navigable pages; href must be an absolute FE path`;
  }
  // R4 — applied recursively: leaves at any depth get the same containment
  // check as top-level ones.
  if (!strictlyUnderAny(l["href"] as string)) {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): href '${l["href"]}' must live strictly under a declared route_prefix — the bare prefix is the module namespace, never a page`;
  }
  if (l["default"] !== undefined && l["default"] !== true) {
    return `endpoints.nav.nav ${path} ('${l["id"]}'): default must be literal true — exactly one leaf item flags the module default`;
  }
  return null;
}

/** Recursively collect every leaf href in the nav tree. */
function collectNavHrefs(nav: unknown[], out: string[] = []): string[] {
  for (const item of nav) {
    const l = item as Record<string, unknown>;
    if (typeof l["href"] === "string") out.push(l["href"]);
    if (Array.isArray(l["children"])) collectNavHrefs(l["children"] as unknown[], out);
  }
  return out;
}

/** Recursively collect every nav link object in the tree. */
function collectNavLinks(
  nav: unknown[],
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  for (const item of nav) {
    const l = item as Record<string, unknown>;
    out.push(l);
    if (Array.isArray(l["children"])) collectNavLinks(l["children"] as unknown[], out);
  }
  return out;
}

/**
 * Validate a service's self-declared `endpoints.nav` contract — called at
 * `service.register` time so a malformed declaration is REJECTED at
 * enrollment and can never poison /modules or the routes census.
 * Returns the first error string, or null when valid.
 *
 * `partOf` is the module's declared ROOT LEVEL — its primary route prefix
 * is derived, never free-chosen: `/{partOf}/{code}`. When the module IS its
 * own root (`partOf === code`, e.g. crm) the segment collapses to `/{code}`
 * — `/crm/customers`, not `/crm/crm/customers`.
 * `route_prefixes` must CONTAIN that primary prefix and may add EXTRA root
 * memberships in the `/{root}/{code}` shape only — a module with a foot in
 * two apps keeps its code as the URL's second segment
 * (`/system/crm/pipeline` = a crm page inside the System app), so
 * longest-prefix ownership keeps resolving module and breadcrumb.
 * Single-segment extras and foreign-code segments are rejected.
 * Every nav href / routes entry must live under SOME declared prefix.
 */
export function validateNavDeclaration(
  code: string,
  decl: unknown,
  partOf: string,
  opts?: { platform_owner?: boolean },
): string | null {
  if (!decl || typeof decl !== "object" || Array.isArray(decl)) {
    return "endpoints.nav must be an object {route_prefixes, nav, routes?}";
  }
  const d = decl as Record<string, unknown>;
  // part_of grammar — a service declaration can only be self-rooted,
  // rooted under the system root, or a lane instance of its own root
  // module (code lane-suffixed under partOf — effectiveModuleCode); every
  // other root membership is fused, never declared.
  const mc = effectiveModuleCode(code, partOf);
  if (partOf !== code && partOf !== "system" && mc !== partOf) {
    return `endpoints.nav: part_of '${partOf}' must be the module code ('${code}') or 'system' — no other root grammar exists for service declarations`;
  }
  const modulePrefix = partOf === mc ? `/${mc}` : `/${partOf}/${mc}`;
  if (!Array.isArray(d["route_prefixes"]) || d["route_prefixes"].length === 0) {
    return "endpoints.nav.route_prefixes must be a non-empty array of FE path prefixes";
  }
  for (const p of d["route_prefixes"] as unknown[]) {
    // The reserved /system/settings namespace belongs to the BE-owned
    // settings module. The capability is a call-site decision: enrollment
    // validation never passes `platform_owner`, so no service declaration
    // can claim the namespace regardless of how it is shaped.
    if (
      !opts?.platform_owner &&
      typeof p === "string" &&
      (p === "/system/settings" || p.startsWith("/system/settings/"))
    ) {
      return `endpoints.nav.route_prefixes: '${p}' enters the reserved /system/settings namespace — that namespace belongs to the BE-owned reserved settings module, never to service declarations`;
    }
  }
  if (d["route_prefixes"].length !== 1 || (d["route_prefixes"] as unknown[])[0] !== modulePrefix) {
    return `endpoints.nav.route_prefixes: must be exactly ['${modulePrefix}'] — the single root primary prefix; extra root prefix memberships are rejected because roots are fused, never multi-rooted`;
  }
  const prefixes: string[] = [modulePrefix];
  // R4 — a route/href must live STRICTLY under a declared prefix. The
  // bare prefix is the module's namespace — it must never be a page:
  // `/system/ai` is as illegal as `/other`. GOTO(module) resolves the
  // default leaf instead.
  const strictlyUnderAny = (p: string) => prefixes.some((px) => p.startsWith(px + "/"));
  const accessNs = accessNamespace(code, partOf);
  const moduleAccessErr = validateModuleAccess(accessNs, d["access"], "endpoints.nav.access");
  if (moduleAccessErr) return moduleAccessErr;
  if (!Array.isArray(d["nav"])) {
    return "endpoints.nav.nav must be an array of {id,label_key,href} links";
  }
  for (let i = 0; i < (d["nav"] as unknown[]).length; i++) {
    const err = validateNavLink(mc, strictlyUnderAny, (d["nav"] as unknown[])[i], `[${i}]`);
    if (err) return err;
  }
  const declaredRoutes = new Map<string, string>();
  if (d["routes"] !== undefined) {
    if (!Array.isArray(d["routes"])) return "endpoints.nav.routes must be an array of route declarations";
    for (let i = 0; i < (d["routes"] as unknown[]).length; i++) {
      const r = (d["routes"] as unknown[])[i];
      if (!r || typeof r !== "object" || Array.isArray(r)) {
        return `endpoints.nav.routes[${i}]: route declaration must be an object`;
      }
      const rd = r as Record<string, unknown>;
      const routeErr = validateRouteEntry(rd, `endpoints.nav.routes[${i}]`, strictlyUnderAny);
      if (routeErr) return routeErr;
      declaredRoutes.set(rd["route"] as string, rd["kind"] as string);
    }
  }
  // siblings — REMOVED from the nav wire contract (2026-12 recursive
  // contract wave). The recursive owner tree is the only representation:
  // a declaration still carrying the legacy shape is REJECTED at
  // enrollment, never normalized — first-party services are migrated in
  // the same wave, so no compatibility normalizer exists.
  if (d["siblings"] !== undefined) {
    return "endpoints.nav.siblings: 'siblings' is a legacy shape removed from the nav contract — declare the recursive owner tree (groups/leaves) instead";
  }
  // Sheets — remote `mountSheet` panels owned by this module. The engine is
  // host-side; the declaration only publishes the chunk + chrome hints.
  // Keys are module-namespaced (`<code>.<name>`) so two services can never
  // collide on an open-sheet address.
  if (d["sheets"] !== undefined) {
    if (!Array.isArray(d["sheets"])) return "endpoints.nav.sheets must be an array of sheet declarations";
    const seen = new Set<string>();
    for (let i = 0; i < (d["sheets"] as unknown[]).length; i++) {
      const s = (d["sheets"] as unknown[])[i];
      const sp = `endpoints.nav.sheets[${i}]`;
      if (!s || typeof s !== "object" || Array.isArray(s)) {
        return `${sp}: sheet declaration must be an object`;
      }
      const sd = s as Record<string, unknown>;
      if (typeof sd["key"] !== "string" || !sd["key"]) {
        return `${sp}: missing key`;
      }
      const key = sd["key"] as string;
      if (!key.startsWith(`${mc}.`) || !/^[a-z][a-z0-9_]*\.[A-Za-z][A-Za-z0-9_$]*$/.test(key)) {
        return `${sp}: key '${key}' must be '<module>.<name>' — the '${mc}.' namespace prefix is mandatory so services can never collide`;
      }
      if (seen.has(key)) return `${sp}: duplicate sheet key '${key}'`;
      seen.add(key);
      if (typeof sd["component_url"] !== "string" || !(sd["component_url"] as string).startsWith("/svc/")) {
        return `${sp} ('${key}'): component_url must be a '/svc/<service>/…' module-assets path`;
      }
      if (sd["component_format"] !== undefined && sd["component_format"] !== "esm-mount") {
        return `${sp} ('${key}'): component_format must be 'esm-mount'`;
      }
      if (sd["integrity"] !== undefined && typeof sd["integrity"] !== "string") {
        return `${sp} ('${key}'): integrity must be a string`;
      }
      if (sd["label_key"] !== undefined) {
        const ns = keyNamespaceOf(sd["label_key"] as string);
        if (ns === null || !allowedKeyNamespaces(mc).has(ns)) {
          return `${sp} ('${key}'): label_key '${sd["label_key"]}' is outside the module namespace '${mc}.*' and CORE namespaces`;
        }
      }
      if (sd["default_options"] !== undefined) {
        const o = sd["default_options"];
        if (!o || typeof o !== "object" || Array.isArray(o)) {
          return `${sp} ('${key}'): default_options must be an object {side?, modal?, content_class?}`;
        }
        const od = o as Record<string, unknown>;
        if (od["side"] !== undefined && od["side"] !== "left" && od["side"] !== "right") {
          return `${sp} ('${key}'): default_options.side must be 'left' or 'right'`;
        }
        if (od["modal"] !== undefined && typeof od["modal"] !== "boolean") {
          return `${sp} ('${key}'): default_options.modal must be a boolean`;
        }
        if (od["content_class"] !== undefined && typeof od["content_class"] !== "string") {
          return `${sp} ('${key}'): default_options.content_class must be a string`;
        }
      }
      const sheetAccessErr = validateNoItemAccess(sd, sp);
      if (sheetAccessErr) return sheetAccessErr;
    }
  }
  // R2 — every leaf nav href must resolve to a DECLARED route (the census
  // already requires declaring every path). A link to a `list` route is
  // plural-checked at R1; to any other kind is fine; a link resolving to
  // nothing must be plural or explicitly allowlisted — otherwise a
  // singular-looking page can slip in undeclared.
  const allNavTrees: unknown[][] = [d["nav"] as unknown[]];
  for (const navTree of allNavTrees) {
    for (const href of collectNavHrefs(navTree)) {
      const kind = declaredRoutes.get(href);
      if (kind !== undefined) continue;
      const leaf = leafOf(href);
      if (leaf === null) continue;
      if (!isPluralLeaf(leaf) && !SINGULAR_NAV_ALLOWLIST.has(leaf)) {
        return `endpoints.nav.nav: href '${href}' resolves to no declared route and its leaf '${leaf}' is neither plural nor allowlisted — declare the route or fix the leaf`;
      }
    }
  }
  // R5 — exactly one leaf nav item flags the module default. It must
  // resolve to a DECLARED route: GOTO(module) lands there, so an
  // undeclared default would GOTO into a route the census never
  // registered.
  if ((d["nav"] as unknown[]).length > 0) {
    const defaults = collectNavLinks(d["nav"] as unknown[]).filter(
      (l) => l["default"] === true,
    );
    if (defaults.length === 0) {
      return "endpoints.nav.nav: exactly one leaf item must flag `default: true` — GOTO(module) resolves to it";
    }
    if (defaults.length > 1) {
      return `endpoints.nav.nav: ${defaults.length} items flag \`default: true\` — exactly one leaf may be the module default`;
    }
    const defHref = defaults[0]["href"] as string;
    if (!declaredRoutes.has(defHref)) {
      return `endpoints.nav.nav: the default leaf's href '${defHref}' resolves to no declared route — the module default must be a declared page`;
    }
  }
  // default_operational_group — must reference an authored ROOT-LEVEL
  // operational group of this same module tree. Never a reserved
  // structural id (settings/enumerators/operational_area/global_settings)
  // and never a missing/foreign group: the derivation materializes those,
  // they are not authored containers.
  if (d["default_operational_group"] !== undefined) {
    const dog = d["default_operational_group"];
    if (typeof dog !== "string" || !/^[a-z][a-z0-9_]*$/.test(dog as string)) {
      return `endpoints.nav.default_operational_group: must be a snake_case group id`;
    }
    const RESERVED = new Set(["settings", "enumerators", "operational_area", "global_settings"]);
    if (RESERVED.has(dog as string)) {
      return `endpoints.nav.default_operational_group: '${dog}' is a reserved structural group id — the default operational group must be an authored operational group of this module`;
    }
    const rootGroupIds = new Set<string>();
    for (const node of d["nav"] as Record<string, unknown>[]) {
      if (node && typeof node === "object" && Array.isArray(node["children"]) && typeof node["id"] === "string") {
        rootGroupIds.add(node["id"] as string);
      }
    }
    if (!rootGroupIds.has(dog as string)) {
      return `endpoints.nav.default_operational_group: '${dog}' does not reference an authored root-level group of this module tree`;
    }
  }
  return null;
}
