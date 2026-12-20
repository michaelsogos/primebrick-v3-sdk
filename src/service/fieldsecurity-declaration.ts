/**
 * `endpoints.fieldsecurity` — the secured-column census a service owns,
 * derived from the same entity declarations that produce its routes.
 *
 * Shape: `{ entities: [{ entity, secured_columns[] }] }`. The declaration is
 * persisted verbatim in `service_registry.endpoints.fieldsecurity` and the BE
 * derives the dynamic `fieldsecurity.{entity}.{column}.{read|export}`
 * permission family from it. It is never a hand-maintained permission list.
 */

const API_NAME = /^[a-z][a-z0-9_]*$/;

export interface FieldsecurityDeclaration {
  entities: {
    entity: string;
    secured_columns: string[];
  }[];
}

type SecuredMetaCarrier = {
  entityName: string;
  meta?: {
    columns?: readonly {
      key: string;
      secured?: boolean;
      write_only?: boolean;
    }[];
  };
};

/** Derive the census from served entity metadata — the `secured` class fact
 *  is the single source; entities without secured columns are omitted.
 *  `write_only` columns are EXCLUDED even when secured: a never-readable
 *  column has no legitimate read/export viewer, so the permission
 *  vocabulary never offers the leaf — you cannot grant what does not
 *  exist (writeMode:"only", arch-object-storage lane). */
export function deriveFieldsecurityDeclaration(
  entityDecls: readonly SecuredMetaCarrier[],
): FieldsecurityDeclaration | undefined {
  const entities = entityDecls
    .map((decl) => ({
      entity: decl.entityName,
      secured_columns: (decl.meta?.columns ?? [])
        .filter((col) => col.secured === true && col.write_only !== true)
        .map((col) => col.key),
    }))
    .filter((entry) => entry.secured_columns.length > 0);
  return entities.length > 0 ? { entities } : undefined;
}

/** Validate an `endpoints.fieldsecurity` declaration — returns an error
 *  string or null. Called at service.register enrollment so malformed census
 *  data never reaches service_registry. */
export function validateFieldsecurityDeclaration(
  code: string,
  decl: unknown,
): string | null {
  if (decl === undefined || decl === null) return null; // optional axis
  if (typeof decl !== "object" || Array.isArray(decl)) {
    return `endpoints.fieldsecurity must be an object {entities} (service "${code}")`;
  }
  const obj = decl as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => k !== "entities");
  if (unknown.length) {
    return `endpoints.fieldsecurity: unknown key(s) ${unknown.join(", ")} (service "${code}")`;
  }
  if (!Array.isArray(obj.entities)) {
    return `endpoints.fieldsecurity.entities must be an array (service "${code}")`;
  }
  const seenEntities = new Set<string>();
  for (const entry of obj.entities) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return `endpoints.fieldsecurity.entities: every entry must be an object {entity,secured_columns} (service "${code}")`;
    }
    const row = entry as Record<string, unknown>;
    const entryUnknown = Object.keys(row).filter((k) => k !== "entity" && k !== "secured_columns");
    if (entryUnknown.length) {
      return `endpoints.fieldsecurity.entities: unknown key(s) ${entryUnknown.join(", ")} (service "${code}")`;
    }
    if (typeof row.entity !== "string" || !API_NAME.test(row.entity)) {
      return `endpoints.fieldsecurity.entities: entity must be a snake_case entity api name (service "${code}")`;
    }
    if (seenEntities.has(row.entity)) {
      return `endpoints.fieldsecurity.entities: duplicate entity "${row.entity}" (service "${code}")`;
    }
    seenEntities.add(row.entity);
    if (!Array.isArray(row.secured_columns) || row.secured_columns.length === 0) {
      return `endpoints.fieldsecurity.entities["${row.entity}"].secured_columns must be a non-empty array (service "${code}")`;
    }
    const seenColumns = new Set<string>();
    for (const column of row.secured_columns) {
      if (typeof column !== "string" || !API_NAME.test(column)) {
        return `endpoints.fieldsecurity.entities["${row.entity}"].secured_columns: every entry must be a snake_case column key (service "${code}")`;
      }
      if (seenColumns.has(column)) {
        return `endpoints.fieldsecurity.entities["${row.entity}"].secured_columns: duplicate column "${column}" (service "${code}")`;
      }
      seenColumns.add(column);
    }
  }
  return null;
}

/** Derive the exact dynamic permission leaves for a validated census. */
export function fieldsecurityPermissionsForDeclaration(
  decl: FieldsecurityDeclaration,
): string[] {
  return decl.entities.flatMap((entry) =>
    entry.secured_columns.flatMap((column) => [
      `fieldsecurity.${entry.entity}.${column}.read`,
      `fieldsecurity.${entry.entity}.${column}.export`,
    ]),
  );
}
