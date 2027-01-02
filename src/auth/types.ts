/**
 * Shared auth types — used by BE (STANDALONE mode) and microservices (GATEWAY-RESOLVED mode).
 *
 * No Express dependency. No DB dependency. Framework-agnostic.
 */

/**
 * Authentication operating modes.
 *
 *   STANDALONE — the service itself validates the Bearer token against the IDP
 *                via OIDC discovery (jose + JWKS). Used by the BE.
 *
 *   GATEWAY    — a trusted reverse proxy (or the BE proxy) forwards the fully
 *                resolved user identity via custom HTTP headers. The service
 *                verifies a shared secret header to defend against spoofing.
 *                Used by microservices (GATEWAY-RESOLVED — BE already resolved
 *                the user, microservice just deserializes headers).
 */
export const AuthMode = {
  STANDALONE: "STANDALONE",
  GATEWAY: "GATEWAY",
} as const;

export type AuthMode = (typeof AuthMode)[keyof typeof AuthMode];

/**
 * Authenticated user context. Produced by verifyAuth() (STANDALONE) or
 * deserializeAuthUserFromHeaders() (GATEWAY-RESOLVED).
 *
 * Identity model:
 *   - `id`         → internal Primebrick user UUID (from `user_profiles.uuid`).
 *                    The literal string `"system"` for system API keys.
 *   - `idp_code`   → original IDP subject (the JWT `sub`). Traceability only.
 *   - `roles`      → normalized role names from the IDP token.
 *   - `permissions`→ flattened set of permissions derived from `roles`.
 *   - `isAdmin`    → if true, user bypasses all permission checks (admin role).
 *   - `isSystem`   → if true, this is a system API key (not a user). Bypasses
 *                    all RBAC. Actor defaults to `"system"` for audit fields.
 */
export type AuthUser = {
  /** Internal Primebrick UUID. Use this for `created_by` / `updated_by` etc. */
  id: string;
  /** Original IDP subject (JWT `sub`). Read-only audit/log purposes. */
  idp_code: string;
  email: string | null;
  name: string | null;
  roles: string[];
  /** Flattened set of permissions granted by `roles`. */
  permissions: Set<string>;
  /** If true, user bypasses all permission checks (admin role). */
  isAdmin: boolean;
  /** If true, this is a system API key (not a user). Bypasses RBAC. Actor = "system". */
  isSystem: boolean;
  /** IDP organization (from `owner` or `organization` claim). */
  idp_org: string | null;
  /** Resolved internal organization UUID — the platform tenant key. The BE
   *  resolves it from `idp_org` at auth time; downstream services consume it
   *  for tenant scoping without cross-schema reads. Null for org-less users
   *  and system keys. */
  org_uuid?: string | null;
  /** Resolved team membership — the internal team UUIDs the user belongs to.
   *  Same doctrine as `org_uuid`: resolved by the BE at proxy time (cached),
   *  serialized downstream so services resolve team-granted access without
   *  cross-schema reads. Absent/empty for team-less users and system keys. */
  team_uuids?: string[];
  /** IDP username (from `name`, `username`, or `preferred_username` claim). */
  idp_username: string | null;
  /** User's preferred locale (BCP-47, e.g. `it-IT`) — resolved from the
   *  `ui_locale` preference by the BE port; rides the serialized headers
   *  (`x-user-locale`) so downstream services and event pipelines can
   *  localize without cross-schema reads. Absent for system keys/users
   *  with no stored preference. */
  locale?: string;
  /** Raw access token captured in STANDALONE mode for proxy forwarding. undefined in GATEWAY mode. */
  raw_access_token?: string;
};

/** OIDC configuration (STANDALONE mode only). */
export interface OidcConfig {
  issuer_url?: string;
  client_id?: string;
  client_secret?: string;
  audience?: string;
  idp_type?: string;
}

/** Gateway configuration (GATEWAY mode). */
export interface GatewayConfig {
  secret?: string;
  secret_header_name?: string;
  public_secret?: string;
  public_secret_header_name?: string;
  headers: {
    user_id?: string;
    email?: string;
    name?: string;
    roles?: string;
    idp_code?: string;
    idp_org?: string;
    /** Header name carrying the resolved internal organization UUID (tenant key). */
    org_uuid?: string;
    /** Header name carrying the resolved team membership UUIDs (comma-joined). */
    team_uuids?: string;
    idp_username?: string;
    /** Header name for the full resolved AuthUser (GATEWAY-RESOLVED mode) */
    permissions?: string;
    is_admin?: string;
    is_system?: string;
    /** Header name carrying the user's preferred locale (BCP-47). */
    locale?: string;
  };
}

/**
 * Three-level auth method policy (W3.5-B — user-ratified semantics):
 *   - `off`:      the method is inert in this deployment — enrollment is
 *                 refused, the login never branches to it, step-up passes
 *                 through. Even already-enrolled factors are not challenged.
 *   - `optional`: the method is available — users may enroll, the enforcer
 *                 prompt can be dismissed.
 *   - `required`: the user must HAVE the method — enrollment is enforced:
 *                 the enforcer cannot be dismissed server-side and the FE
 *                 dialog cannot be closed. The login itself stays free-choice
 *                 among the methods the user owns (verbatim ratification:
 *                 "l'obbligatorietà identifica che l'utente deve AVERLE, non
 *                 che deve usarle — nella login può scegliere"). Internal
 *                 step-ups are ALWAYS MFA, never webauthn.
 * Read from the `config_entries` rows `mfa_policy` / `passkey_policy`
 * (badge-typed, inline values — the password_policy precedent).
 */
export type AuthMethodPolicy = "off" | "optional" | "required";

/**
 * Fail-closed availability predicate: the method EXISTS in this deployment
 * only when the policy is exactly "optional" or "required". Garbage or
 * absent values degrade to inert, never to active.
 */
export function isAuthMethodAvailable(policy: AuthMethodPolicy | string | undefined): boolean {
  return policy === "optional" || policy === "required";
}

/**
 * Exact-match requirement predicate: enforcement applies only on the exact
 * "required" value — garbage or absence never enforces.
 */
export function isAuthMethodRequired(policy: AuthMethodPolicy | string | undefined): boolean {
  return policy === "required";
}

/** Full auth configuration loaded at startup from the service's config table. */
export interface AuthConfig {
  mode: AuthMode;
  /**
   * Path expression used to extract the roles array from a JWT payload.
   * Examples: "roles", "realm_access.roles", "resource_access.<client>.roles"
   */
  roles_path: string;
  oidc: OidcConfig;
  gateway: GatewayConfig;
  idp_endpoint?: string;
  idp_organization?: string;
  enable_email_verification_check: boolean;
  /**
   * Org posture for passkey (WebAuthn) enrollment and use.
   * `off` ⇒ the BE WebAuthn endpoints refuse and the FE hides every
   * passkey surface; `required` ⇒ enrollment is mandatory (enforcer
   * undismissable). Read as-is from the `passkey_policy` badge row.
   */
  passkey_policy: AuthMethodPolicy;
  /**
   * Org posture for MFA / 2FA (login MFA + step-up MFA).
   * `off` ⇒ login never branches to MFA and the step-up middleware passes
   * through — even for enrolled users; `required` ⇒ enrollment is mandatory.
   * Read as-is from the `mfa_policy` badge row.
   */
  mfa_policy: AuthMethodPolicy;
  /**
   * Redis cache URL (e.g. `redis://localhost:6379` or `rediss://host:6380` for TLS).
   * Empty string or `undefined` = cache disabled — the system runs without cache, with
   * `warn` logs. Cache is a feature, not a requirement; the system is fully valid without
   * it. Read from the `auth_configurations` table by the BE's `initCache()` at startup.
   */
  redis_url?: string;
  /** Organization/platform notification-language fallback, when configured. */
  default_language_iso?: string;
}
