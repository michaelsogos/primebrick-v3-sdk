/**
 * `endpoints.data_inventory` — the integral per-column census a service
 * owns, derived from the same entity declarations that produce its routes.
 *
 * Shape: `{ entities: [{ entity, columns: [{ name, pg_type?, secured?,
 * personal_data?, write_only?, privacy_opt_out? }] }] }`. Unlike the
 * `fieldsecurity` axis (which censuses ONLY secured columns for the RBAC
 * permission family), this census is integral: EVERY served column of
 * EVERY entity, because the privacy scan engine in bedivere decides what
 * to scan from the physical truth of the whole table — the column name
 * (vocabulary layer), the physical pg type (hint layer), and the declared
 * facts (secured values never enter the event stream; privacy_opt_out is
 * the author counter-declaration whose reason IS the compliance record).
 *
 * The declaration is persisted verbatim in
 * `service_registry.endpoints.data_inventory`, validated at the enrollment
 * gate before it can reach the registry. It is never a hand-maintained
 * list: withColumnConstraints auto-derives every physical column not
 * explicitly hidden, so the served meta this derives from is the complete
 * physical truth of the table (the `hidden: true` escape is a documented
 * coverage note of the scan engine, never a silent gap).
 */

const API_NAME = /^[a-z][a-z0-9_]*$/;

export interface DataInventoryColumn {
  name: string;
  pg_type?: string;
  secured?: boolean;
  personal_data?: boolean;
  write_only?: boolean;
  privacy_opt_out?: { reason: string };
}

export interface DataInventoryDeclaration {
  entities: {
    entity: string;
    columns: DataInventoryColumn[];
  }[];
}

type InventoryMetaCarrier = {
  entityName: string;
  meta?: {
    columns?: readonly {
      key: string;
      pg_type?: string;
      secured?: boolean;
      personal_data?: boolean;
      write_only?: boolean;
      privacy_opt_out?: { reason: string };
    }[];
  };
};

/** Derive the integral census from served entity metadata. Every declared
 *  entity contributes — the entity list IS the scan-coverage map, so unlike
 *  the fieldsecurity census nothing is filtered out. Facts are sparse:
 *  absent means false/absent, never serialized as a negative. Returns
 *  undefined only when the service declares no entities at all. */
export function deriveDataInventoryDeclaration(
  entityDecls: readonly InventoryMetaCarrier[],
): DataInventoryDeclaration | undefined {
  if (entityDecls.length === 0) return undefined;
  return {
    entities: entityDecls.map((decl) => ({
      entity: decl.entityName,
      columns: (decl.meta?.columns ?? []).map((col) => ({
        name: col.key,
        ...(col.pg_type !== undefined ? { pg_type: col.pg_type } : {}),
        ...(col.secured === true ? { secured: true } : {}),
        ...(col.personal_data === true ? { personal_data: true } : {}),
        ...(col.write_only === true ? { write_only: true } : {}),
        ...(col.privacy_opt_out !== undefined ? { privacy_opt_out: col.privacy_opt_out } : {}),
      })),
    })),
  };
}

const COLUMN_KEYS = ["name", "pg_type", "secured", "personal_data", "write_only", "privacy_opt_out"];
const BOOLEAN_FACTS = ["secured", "personal_data", "write_only"] as const;

/** Validate an `endpoints.data_inventory` declaration — returns an error
 *  string or null. Called at service.register enrollment so malformed census
 *  data never reaches service_registry. Strict on shape: unknown keys are
 *  rejected the same way the fieldsecurity axis rejects them, because the
 *  registry must never carry poison the scan engine would silently
 *  misinterpret. */
export function validateDataInventoryDeclaration(
  code: string,
  decl: unknown,
): string | null {
  if (decl === undefined || decl === null) return null; // optional axis
  if (typeof decl !== "object" || Array.isArray(decl)) {
    return `endpoints.data_inventory must be an object {entities} (service "${code}")`;
  }
  const obj = decl as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => k !== "entities");
  if (unknown.length) {
    return `endpoints.data_inventory: unknown key(s) ${unknown.join(", ")} (service "${code}")`;
  }
  if (!Array.isArray(obj.entities)) {
    return `endpoints.data_inventory.entities must be an array (service "${code}")`;
  }
  const seenEntities = new Set<string>();
  for (const entry of obj.entities) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return `endpoints.data_inventory.entities: every entry must be an object {entity,columns} (service "${code}")`;
    }
    const row = entry as Record<string, unknown>;
    const entryUnknown = Object.keys(row).filter((k) => k !== "entity" && k !== "columns");
    if (entryUnknown.length) {
      return `endpoints.data_inventory.entities: unknown key(s) ${entryUnknown.join(", ")} (service "${code}")`;
    }
    if (typeof row.entity !== "string" || !API_NAME.test(row.entity)) {
      return `endpoints.data_inventory.entities: entity must be a snake_case entity api name (service "${code}")`;
    }
    if (seenEntities.has(row.entity)) {
      return `endpoints.data_inventory.entities: duplicate entity "${row.entity}" (service "${code}")`;
    }
    seenEntities.add(row.entity);
    if (!Array.isArray(row.columns)) {
      return `endpoints.data_inventory.entities["${row.entity}"].columns must be an array (service "${code}")`;
    }
    const seenColumns = new Set<string>();
    for (const column of row.columns) {
      if (typeof column !== "object" || column === null || Array.isArray(column)) {
        return `endpoints.data_inventory.entities["${row.entity}"].columns: every entry must be an object {name,...} (service "${code}")`;
      }
      const col = column as Record<string, unknown>;
      const colUnknown = Object.keys(col).filter((k) => !COLUMN_KEYS.includes(k));
      if (colUnknown.length) {
        return `endpoints.data_inventory.entities["${row.entity}"].columns: unknown key(s) ${colUnknown.join(", ")} (service "${code}")`;
      }
      if (typeof col.name !== "string" || !API_NAME.test(col.name)) {
        return `endpoints.data_inventory.entities["${row.entity}"].columns: every name must be a snake_case column key (service "${code}")`;
      }
      if (seenColumns.has(col.name)) {
        return `endpoints.data_inventory.entities["${row.entity}"].columns: duplicate column "${col.name}" (service "${code}")`;
      }
      seenColumns.add(col.name);
      if (col.pg_type !== undefined && typeof col.pg_type !== "string") {
        return `endpoints.data_inventory.entities["${row.entity}"].columns["${col.name}"].pg_type must be a string (service "${code}")`;
      }
      for (const fact of BOOLEAN_FACTS) {
        if (col[fact] !== undefined && typeof col[fact] !== "boolean") {
          return `endpoints.data_inventory.entities["${row.entity}"].columns["${col.name}"].${fact} must be a boolean (service "${code}")`;
        }
      }
      if (col.privacy_opt_out !== undefined) {
        const optOut = col.privacy_opt_out;
        if (typeof optOut !== "object" || optOut === null || Array.isArray(optOut)) {
          return `endpoints.data_inventory.entities["${row.entity}"].columns["${col.name}"].privacy_opt_out must be an object {reason} (service "${code}")`;
        }
        const reason = (optOut as Record<string, unknown>).reason;
        if (typeof reason !== "string" || reason.trim().length === 0) {
          return `endpoints.data_inventory.entities["${row.entity}"].columns["${col.name}"].privacy_opt_out.reason must be a non-empty string — the reason IS the compliance record (service "${code}")`;
        }
      }
    }
  }
  return null;
}
