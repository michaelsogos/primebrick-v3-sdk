/**
 * derive-entity-nav — the facade wire: the SAME entity declarations that
 * build the routes also derive the module's navigation leaves, so an
 * entity can never be served-but-invisible again.
 *
 * Recognition is structural, never import-based (the SDK is dal-free):
 * the service instance carries the entity class's derived markers —
 * `relationFacet`/`dictFacet`/`tableName` are getters dal-pg exposes on
 * every DomainService.
 *
 *   service.relationFacet  → NEVER a leaf — bridge/edge entities (the
 *                            CRUD API stays for machine consumers; "not
 *                            consultable" means no standalone UI surface)
 *   service.dictFacet      → one `dict` leaf under the recursive
 *                            settings/enumerators group path — the
 *                            inline-editing vocabulary archetype
 *   otherwise              → standard list leaf in the module's operational
 *                            placement + `create` route when
 *                            `permissions.create` is declared (a read/audit-
 *                            only entity derives list-only by construction)
 *
 * Opt-out: `nav: false` on the decl — the entity keeps its routes but
 * contributes no leaf (the ONLY escape hatch; absence must be chosen).
 *
 * Derivation is TOTAL and unconditional (user-ratified 2026-11-27): an
 * authored leaf is a COSMETIC override carrier only — icon/label/order/
 * default merge onto the derived leaf by href, they NEVER suppress the
 * autowire, NEVER change a route, NEVER change a page kind. Nothing in
 * any module is non-standard because someone wanted a custom icon.
 *
 * 2026-12 contract wave (parent B3): the derivation emits the RECURSIVE
 * virtual-group tree, never the legacy flat+siblings shape. Every tree
 * manipulation composes the core nav-tree algebra (`upsertNavLeaf`) —
 * placement precedence (user-ratified, parent A6):
 *   1. an authored leaf with the same href ANYWHERE in the tree wins —
 *      placement preserved, only cosmetics merge;
 *   2. otherwise `EntityMeta.navigation.group_path` supplies placement;
 *   3. otherwise structural derivation: dict → settings/enumerators,
 *      standard → the module's `default_operational_group` when declared,
 *      else the reserved `operational_area` group (self-rooted modules) or
 *      the module tree root (shared-system modules — their owner folder in
 *      the launcher projection is already the operational container).
 */

import {
  isNavGroup,
  upsertNavLeaf,
  type ModuleNavDeclaration,
  type ModuleNavGroup,
  type ModuleNavLink,
  type ModuleNavNode,
  type PageRouteDeclaration,
} from "@primebrick/core";
import type { EntityRouteDecl } from "./service-routes.js";

export interface DeriveEntityNavOpts {
  /** Module code ("crm") — seeds the i18n label keys. */
  module_code: string;
  /** Entities whose leaves are already contributed elsewhere (builtins)
   *  — derivation never touches them. */
  suppress_entities?: ReadonlySet<string>;
}

/** The structural group-label conventions (parent B3) — the ONLY labels the
 *  derivation may invent, because they belong to structure, never to
 *  entities: settings is module-namespaced, enumerators/operational_area
 *  are shared platform keys, authored custom groups follow the
 *  `<module>.nav.groups.<id>` convention. Shared with the builtin merge —
 *  one convention, one home. */
export function derivedNavGroupFactory(module_ns: string) {
  return (id: string): ModuleNavGroup => ({
    kind: "group",
    id,
    label_key:
      id === "settings"
        ? `${module_ns}.settings.nav.label`
        : id === "enumerators"
          ? "app.nav.enumerators"
          : id === "operational_area"
            ? "app.nav.groups.operational_area"
            : `${module_ns}.nav.groups.${id}`,
    ...(id === "settings" ? { icon: "settings" } : id === "enumerators" ? { icon: "tables-dictionary" } : {}),
    children: [],
  });
}

/** The cosmetic merge policy (user-ratified 2026-11-27): the DERIVED leaf
 *  owns structure — id, href, sidebar semantics; the AUTHored leaf
 *  contributes ONLY cosmetics — label_key/icon/order/default. An icon can
 *  never rewrite placement. Shared with the builtin merge. */
export function cosmeticNavMerge(existing: ModuleNavLink, incoming: ModuleNavLink): ModuleNavLink {
  return {
    ...incoming,
    ...(existing.label_key ? { label_key: existing.label_key } : {}),
    ...(existing.icon ? { icon: existing.icon } : {}),
    ...(existing.order !== undefined ? { order: existing.order } : {}),
    ...(existing.default !== undefined ? { default: existing.default } : {}),
  };
}

/** The catch-all potting — user-ratified doctrine 2026-12-20 (verbatim):
 *  "la NAV NON PUO ESSERE MAI A 2 COLONNE, la 2° colonna serve a definire
 *  cartelle di navigazione, mai leaf", and the correction: "esiste un preciso
 *  default a colonna 2 che se non viene dichiarato finisce tutto li! calderone
 *  unico — sibling di settings propri". The doctrine is ABSORPTION, never
 *  rejection: any leaf sitting loose at the module root is unassigned, and
 *  unassigned leaves default into the module's `default_operational_group`
 *  when declared, otherwise the reserved `operational_area` group — the same
 *  precedence entity derivation already applies (parent A6 step 3). Because
 *  this runs inside `createMicroservice` on the FINAL merged tree, a loose
 *  leaf at module root is impossible by construction: no authoring, no
 *  derivation, no builtin contribution can produce one.
 *
 *  Scope discipline (the same algebra the entity derivation uses):
 *  - self-rooted modules only: shared-system modules are wrapped in their
 *    owner folder by the launcher projection — that folder IS the container;
 *  - authored groups and their nested children are never touched;
 *  - an existing catch-all group absorbs, never duplicates;
 *  - leaf order is preserved; `default`/`sidebar`/cosmetics ride along.
 *
 *  Pure: the input tree is never mutated. */
export interface PotUnassignedNavLeavesOpts {
  /** Module code ("crm") — seeds the i18n label keys for a materialized group. */
  module_code: string;
  /** The module's declared default operational group, when any — absorbs
   *  loose leaves in precedence over the reserved `operational_area`. */
  default_operational_group?: string;
  /** Self-rooted modules fuse at level 2 of their own root — loose leaves
   *  there violate the folders-only doctrine. Shared-system modules render
   *  inside the owner folder, which already is the operational container. */
  self_rooted: boolean;
}

export function potUnassignedNavLeaves(
  nodes: readonly ModuleNavNode[],
  opts: PotUnassignedNavLeavesOpts,
): ModuleNavNode[] {
  if (!opts.self_rooted) return [...nodes];
  const loose = nodes.filter((n): n is ModuleNavLink => !isNavGroup(n));
  if (loose.length === 0) return [...nodes];
  const target = opts.default_operational_group ?? "operational_area";
  const makeGroup = derivedNavGroupFactory(opts.module_code);
  let tree: ModuleNavNode[] = nodes.filter((n) => isNavGroup(n));
  for (const leaf of loose) {
    tree = upsertNavLeaf(tree, leaf, { group_path: [target], makeGroup, merge: cosmeticNavMerge });
  }
  return tree;
}

/** Columns editable on a create surface — class-derived semantics decide,
 *  never authored placement: audit stamps (`audited`), DB-filled keys
 *  (`managed`) and read-only materializations (`kind`) are never client-
 *  supplied; `immutable` IS editable on create (it locks afterwards) so
 *  it stays. Ordered by the column's meta `order`. */
function createFormFields(decl: EntityRouteDecl): { key: string }[] {
  const columns = decl.meta?.columns;
  if (!columns) return [];
  // meta.columns is MetaColumn[] — an ARRAY. Object.entries on it yields
  // numeric index keys ("0"…"18") that drift-crash the form renderer
  // (prova del 9 2026-11-27: "declares field '18' but entity meta has no
  // such column"). The column identity is c.key, never the position.
  const uid = decl.meta?.uid;
  return columns
    .filter(
      (c) =>
        !c.audited &&
        !c.managed &&
        !c.kind &&
        !c.hidden &&
        c.key !== uid &&
        c.key !== "version",
    )
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((c) => ({ key: c.key }));
}

export function deriveEntityNav(
  decls: readonly EntityRouteDecl[],
  nav: ModuleNavDeclaration | undefined,
  opts: DeriveEntityNavOpts,
): ModuleNavDeclaration | undefined {
  if (!nav || decls.length === 0) return nav;
  const primary = nav.route_prefixes[0];
  if (!primary) return nav;
  const suppressed = opts.suppress_entities ?? new Set<string>();
  const makeGroup = derivedNavGroupFactory(opts.module_code);
  // Self-rooted ⟺ the collapsed single-segment primary prefix — the exact
  // structure the enrollment validator derives (`/{part_of}/{code}`
  // collapsing to `/{code}` when partOf === code). Shared-system modules
  // carry a two-segment prefix (`/system/job`) by the same contract.
  const selfRooted = primary === `/${opts.module_code}`;

  let tree: ModuleNavNode[] = [...nav.nav];
  const routes: PageRouteDeclaration[] = [...(nav.routes ?? [])];

  /** Operational placement for standard entities — precedence step 3. */
  const operationalPath = (metaPath: readonly string[] | undefined): readonly string[] => {
    if (metaPath && metaPath.length > 0) return [...metaPath];
    if (nav.default_operational_group) return [nav.default_operational_group];
    return selfRooted ? ["operational_area"] : [];
  };

  const upsert = (leaf: ModuleNavLink, groupPath: readonly string[]) => {
    tree = upsertNavLeaf(tree, leaf, { group_path: groupPath, makeGroup, merge: cosmeticNavMerge });
  };

  for (const decl of decls) {
    if ((decl as { nav?: false }).nav === false) continue;
    if (suppressed.has(decl.entityName)) continue;
    const svc = decl.service as {
      relationFacet?: unknown;
      dictFacet?: unknown;
      tableName?: string;
      reasonCompanionFacet?: { ownerTable: string; parentField: string; kind: "vocab" | "graph" };
    };
    if (svc.relationFacet !== undefined) continue;
    if (!svc.tableName) {
      throw new Error(
        `deriveEntityNav: entity "${decl.entityName}" exposes no service.tableName — ` +
          `the nav derivation builds leaf paths from it. Expose the getter (dal-pg DomainService does) ` +
          `or opt out explicitly with nav:false on the decl`,
      );
    }
    const table = svc.tableName;
    const isDict = svc.dictFacet !== undefined;
    const metaGroupPath = decl.meta?.navigation?.group_path;

    if (isDict) {
      const settingsPrefix = `${primary}/settings`;
      // `@ReasonOf` companions get the VERTICAL path by construction
      // (TIC-26, user-ratified): the flat table slug would condense the
      // meaning into one monster segment (`/settings/customers_deleted_at_reasons`);
      // the vertical path narrates it per segment — owner → field → kind —
      // and the plural kind leaf satisfies the R1 registration check.
      // `/crm/settings/customers/deleted_at/reasons` — predictable, uniform
      // for every present and future binding, enforced here: companions
      // never get a flat slug, non-companions never get a vertical one.
      const href = svc.reasonCompanionFacet
        ? `${settingsPrefix}/${svc.reasonCompanionFacet.ownerTable}/${svc.reasonCompanionFacet.parentField}/${svc.reasonCompanionFacet.kind === "vocab" ? "reasons" : "reason_graphs"}`
        : `${settingsPrefix}/${table}`;
      // the label belongs to the ENTITY, never to its placement — one
      // canonical key shape (`<module>.<table>.nav`) everywhere, so the
      // seeds that already exist for every entity resolve with zero
      // duplication and a leaf never renames when it moves.
      const label_key = `${opts.module_code}.${table}.nav`;
      upsert(
        { id: table, label_key, href },
        metaGroupPath && metaGroupPath.length > 0 ? [...metaGroupPath] : ["settings", "enumerators"],
      );
      if (!routes.some((r) => r.route === href)) {
        routes.push({ route: href, kind: "dict", entity: decl.entityName, label_key });
      }
      continue;
    }

    // Standard entity — list leaf in the operational placement; create when
    // the permission is declared (presence registers the route — the leaf
    // never outlives the surface it points at).
    if (!decl.permissions.list) continue;
    const label_key = `${opts.module_code}.${table}.nav`;
    const listHref = `${primary}/${table}`;
    const placement = operationalPath(metaGroupPath);
    upsert({ id: table, label_key, href: listHref }, placement);
    if (decl.permissions.create) {
      // The create leaf ALWAYS follows the route's fate (user-ratified
      // 2026-11-27): the route exists ⟺ the leaf exists. Placement
      // (user-ratified same day): POPOVER-ONLY — `sidebar:false` is
      // derived structure, never authored-overridable.
      const createHref = `${listHref}/create`;
      upsert(
        { id: `${table}-create`, label_key: `${opts.module_code}.${table}.nav.create`, href: createHref, sidebar: false },
        placement,
      );
    }
    if (!routes.some((r) => r.route === listHref)) {
      routes.push({ route: listHref, kind: "list", entity: decl.entityName, label_key });
    }

    if (decl.permissions.create) {
      const createHref = `${listHref}/create`;
      if (!routes.some((r) => r.route === createHref)) {
        const fields = createFormFields(decl);
        routes.push({
          route: createHref,
          kind: "create",
          entity: decl.entityName,
          label_key: `${opts.module_code}.${table}.nav.create`,
          page_props: { form: { fields } },
        });
      }
    }
  }

  return {
    ...nav,
    nav: tree,
    routes,
  };
}
