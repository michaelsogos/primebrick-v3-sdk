/**
 * AuthUser serialization/deserialization for GATEWAY-RESOLVED mode.
 *
 * The BE (STANDALONE mode) resolves the full AuthUser (internal UUID, expanded
 * permissions, roles, etc.) and serializes it into headers. Microservices
 * (GATEWAY-RESOLVED mode) deserialize the AuthUser from headers — no DB
 * queries, no ports, no cross-schema access.
 *
 * Header names are configurable via AuthConfig.gateway.headers, but default
 * to a standard set. Anti-spoofing is NOT a transmitted secret: the internal
 * funnel seals these headers into the AES-GCM blob and signs the request
 * proof-of-possession — no secret ever rides the wire.
 */

import type { HeaderProvider } from "./header-provider.js";
import type { AuthConfig, AuthUser } from "./types.js";

/** Default header names for AuthUser fields. */
const DEFAULT_HEADER_NAMES = {
  user_id: "x-user-id",
  email: "x-user-email",
  name: "x-user-name",
  roles: "x-user-roles",
  idp_code: "x-user-idp-code",
  idp_org: "x-user-idp-org",
  org_uuid: "x-user-org-uuid",
  team_uuids: "x-user-team-uuids",
  idp_username: "x-user-idp-username",
  permissions: "x-user-permissions",
  is_admin: "x-user-is-admin",
  is_system: "x-user-is-system",
  locale: "x-user-locale",
} as const;

/**
 * Serialize a fully resolved AuthUser into a headers object for forwarding
 * to microservices (HTTP proxy or NATS). No secret is included — provenance
 * is proof-of-possession, applied by the transport funnel.
 */
export function serializeAuthUserToHeaders(
  user: AuthUser,
  config: AuthConfig,
): Record<string, string> {
  const h = config.gateway.headers;
  const names = {
    user_id: h.user_id ?? DEFAULT_HEADER_NAMES.user_id,
    email: h.email ?? DEFAULT_HEADER_NAMES.email,
    name: h.name ?? DEFAULT_HEADER_NAMES.name,
    roles: h.roles ?? DEFAULT_HEADER_NAMES.roles,
    idp_code: h.idp_code ?? DEFAULT_HEADER_NAMES.idp_code,
    idp_org: h.idp_org ?? DEFAULT_HEADER_NAMES.idp_org,
    org_uuid: h.org_uuid ?? DEFAULT_HEADER_NAMES.org_uuid,
    team_uuids: h.team_uuids ?? DEFAULT_HEADER_NAMES.team_uuids,
    idp_username: h.idp_username ?? DEFAULT_HEADER_NAMES.idp_username,
    permissions: h.permissions ?? DEFAULT_HEADER_NAMES.permissions,
    is_admin: h.is_admin ?? DEFAULT_HEADER_NAMES.is_admin,
    is_system: h.is_system ?? DEFAULT_HEADER_NAMES.is_system,
    locale: h.locale ?? DEFAULT_HEADER_NAMES.locale,
  };

  const headers: Record<string, string> = {};

  headers[names.user_id] = user.id;
  if (user.email) headers[names.email] = user.email;
  if (user.name) headers[names.name] = user.name;
  headers[names.roles] = user.roles.join(",");
  headers[names.idp_code] = user.idp_code;
  if (user.idp_org) headers[names.idp_org] = user.idp_org;
  if (user.org_uuid) headers[names.org_uuid] = user.org_uuid;
  if (user.team_uuids && user.team_uuids.length > 0) headers[names.team_uuids] = user.team_uuids.join(",");
  if (user.idp_username) headers[names.idp_username] = user.idp_username;
  headers[names.permissions] = Array.from(user.permissions).join(",");
  headers[names.is_admin] = String(user.isAdmin);
  headers[names.is_system] = String(user.isSystem);
  if (user.locale) headers[names.locale] = user.locale;

  // No secret is stamped anymore — the internal funnel seals these headers
  // into the AES-GCM blob and signs the request proof-of-possession; nothing
  // sensitive travels cleartext and no secret ever rides the wire.

  return headers;
}

/**
 * Deserialize an AuthUser from headers (microservice side, GATEWAY-RESOLVED mode).
 * Anti-spoofing is the proof-of-possession provenance verified at the
 * transport edge before this chain runs — there is no secret to verify.
 */
export function deserializeAuthUserFromHeaders(
  headers: HeaderProvider,
  config: AuthConfig,
): AuthUser {
  const h = config.gateway.headers;
  const names = {
    user_id: h.user_id ?? DEFAULT_HEADER_NAMES.user_id,
    email: h.email ?? DEFAULT_HEADER_NAMES.email,
    name: h.name ?? DEFAULT_HEADER_NAMES.name,
    roles: h.roles ?? DEFAULT_HEADER_NAMES.roles,
    idp_code: h.idp_code ?? DEFAULT_HEADER_NAMES.idp_code,
    idp_org: h.idp_org ?? DEFAULT_HEADER_NAMES.idp_org,
    org_uuid: h.org_uuid ?? DEFAULT_HEADER_NAMES.org_uuid,
    team_uuids: h.team_uuids ?? DEFAULT_HEADER_NAMES.team_uuids,
    idp_username: h.idp_username ?? DEFAULT_HEADER_NAMES.idp_username,
    permissions: h.permissions ?? DEFAULT_HEADER_NAMES.permissions,
    is_admin: h.is_admin ?? DEFAULT_HEADER_NAMES.is_admin,
    is_system: h.is_system ?? DEFAULT_HEADER_NAMES.is_system,
    locale: h.locale ?? DEFAULT_HEADER_NAMES.locale,
  };

  const id = headers.getHeader(names.user_id) ?? "";
  const email = headers.getHeader(names.email) ?? null;
  const name = headers.getHeader(names.name) ?? null;
  const rolesStr = headers.getHeader(names.roles) ?? "";
  const roles = rolesStr ? rolesStr.split(",").filter(Boolean) : [];
  const idpCode = headers.getHeader(names.idp_code) ?? "";
  const idpOrg = headers.getHeader(names.idp_org) ?? null;
  const orgUuid = headers.getHeader(names.org_uuid) ?? null;
  const teamUuidsStr = headers.getHeader(names.team_uuids) ?? "";
  const team_uuids = teamUuidsStr ? teamUuidsStr.split(",").filter(Boolean) : [];
  const idpUsername = headers.getHeader(names.idp_username) ?? null;
  const permsStr = headers.getHeader(names.permissions) ?? "";
  const permissions = new Set(permsStr ? permsStr.split(",").filter(Boolean) : []);
  const isAdmin = headers.getHeader(names.is_admin) === "true";
  const isSystem = headers.getHeader(names.is_system) === "true";
  const locale = headers.getHeader(names.locale) ?? undefined;

  return {
    id,
    idp_code: idpCode,
    locale,
    email,
    name,
    roles,
    permissions,
    isAdmin,
    isSystem,
    idp_org: idpOrg,
    org_uuid: orgUuid,
    team_uuids,
    idp_username: idpUsername,
  };
}
