/**
 * check-exists — the derived unique-probe route contract.
 *
 * `GET /api/v1/entities/<entity>/check-exists` answers `{ available }` for
 * a prospective row's unique-group values, riding the standard
 * `filters[i][field]/[op]/[value]` serialization. The route exists ONLY
 * when the served meta carries `uniques` groups (dal-pg projection) and
 * the service implements `exists` — derivation, never declaration.
 *
 * Validation is deliberately strict (fail closed):
 *
 *   - every group-member filter must use `=` — an availability probe is an
 *     exact-match question, never a pattern;
 *   - the equality field set must EXACTLY match one unique group's
 *     participant set (members + predicate columns both carry the key in
 *     served meta) — a subset would answer false availability, a superset
 *     means the caller is probing something else;
 *   - the ONLY allowed extra filter is `<uid> != <uuid>` — the update
 *     surface's self-exclusion. Anything else is a 400.
 */

import type { EntityMeta } from "@primebrick/core";
import { ValidationError } from "./rpc-router.js";

export type CheckExistsFilter = {
  field: string;
  op: string;
  value: unknown;
};

/** Group name → participant column keys (members + equality-predicate
 *  columns — both carry the group key in served meta). Empty when the
 *  meta projects no `uniques`. */
export function deriveCheckExistsGroups(
  meta: Pick<EntityMeta, "columns">,
): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  for (const col of meta.columns ?? []) {
    for (const key of col.uniques ?? []) {
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key)!.add(col.key);
    }
  }
  return groups;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** Validate the wire filters against the meta's unique groups — returns
 *  the normalized filter list for `service.exists({ filters })`, or
 *  throws `ValidationError` (400) on any contract violation. */
export function validateCheckExistsFilters(
  meta: Pick<EntityMeta, "columns" | "uid">,
  filters: unknown,
): CheckExistsFilter[] {
  if (!Array.isArray(filters) || filters.length === 0) {
    throw new ValidationError(
      "check-exists requires filters[i][field]/[op]/[value] — the equality set must match a unique group",
    );
  }
  const uid = meta.uid ?? "uuid";
  const members: CheckExistsFilter[] = [];
  const out: CheckExistsFilter[] = [];
  let uidExclusions = 0;
  for (const raw of filters) {
    if (raw === null || typeof raw !== "object" || typeof (raw as { field?: unknown }).field !== "string") {
      throw new ValidationError("check-exists filters must be { field, op, value } objects");
    }
    const f = raw as { field: string; op?: unknown; value?: unknown };
    const op = typeof f.op === "string" && f.op.length > 0 ? f.op : "=";
    if (f.field === uid) {
      if (op !== "!=") {
        throw new ValidationError(
          `check-exists: the uid filter "${uid}" is the self-exclusion of an update surface — operator must be "!=", never "${op}"`,
        );
      }
      uidExclusions += 1;
      if (uidExclusions > 1) {
        throw new ValidationError("check-exists: at most one uid self-exclusion filter is allowed");
      }
      out.push({ field: f.field, op, value: f.value });
      continue;
    }
    if (op !== "=") {
      throw new ValidationError(
        `check-exists: member filter "${f.field}" uses "${op}" — an availability probe is exact-match only ("=")`,
      );
    }
    members.push({ field: f.field, op, value: f.value });
    out.push({ field: f.field, op, value: f.value });
  }
  const fieldSet = new Set(members.map((m) => m.field));
  if (fieldSet.size !== members.length) {
    throw new ValidationError("check-exists: duplicate member filters — each group column appears exactly once");
  }
  const groups = deriveCheckExistsGroups(meta);
  for (const participants of groups.values()) {
    if (sameSet(fieldSet, participants)) return out;
  }
  const known = [...groups.values()].map((p) => `{${[...p].sort().join(", ")}}`);
  throw new ValidationError(
    `check-exists: the equality field set {${[...fieldSet].sort().join(", ")}} matches no unique group` +
      (known.length > 0 ? ` — one of ${known.join(", ")} is required` : " — this entity serves no uniques groups"),
  );
}
