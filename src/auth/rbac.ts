/**
 * Framework-agnostic RBAC evaluation.
 *
 * Evaluates whether an authenticated user is allowed to access an endpoint
 * that requires one of the given permissions (OR semantics by default).
 *
 * Sentinel handling:
 *   - Permission.PUBLIC             → always allowed
 *   - Permission.AUTHENTICATED_USER → allowed if user is authenticated
 *   - Permission.AUTHENTICATED_ADMIN→ allowed only if user.isAdmin === true
 *   - user.isAdmin                  → bypasses all permission checks
 *   - user.isSystem                 → bypasses all permission checks (system API key)
 */

import type { AuthUser } from "./types.js";
import { isPermissionSentinel, isPermissionGranted, Permission } from "./permissions.js";

export interface RbacResult {
  allowed: boolean;
  /** Missing permissions (only populated when not allowed) */
  missing?: string[];
}

/**
 * Evaluate RBAC for a user against a list of required permissions.
 *
 * @param user - The authenticated AuthUser
 * @param requiredPermissions - List of accepted permissions for this endpoint
 * @param mode - "any" (OR, default) or "all" (AND)
 */
export function checkRbac(
  user: AuthUser,
  requiredPermissions: readonly string[],
  mode: "any" | "all" = "any",
): RbacResult {
  // Sentinel: PUBLIC → always allowed
  if (requiredPermissions.includes(Permission.PUBLIC)) {
    return { allowed: true };
  }

  // Sentinel: AUTHENTICATED_USER → allowed if user is authenticated
  if (requiredPermissions.includes(Permission.AUTHENTICATED_USER)) {
    return { allowed: true };
  }

  // Admin bypass
  if (user.isAdmin) {
    return { allowed: true };
  }

  // System bypass (system API keys)
  if (user.isSystem) {
    return { allowed: true };
  }

  // Sentinel: AUTHENTICATED_ADMIN — placed after the admin/system bypasses,
  // so for the caller reaching this point it is unsatisfiable. In a MIXED
  // list (OR semantics) it simply does not contribute — the real permissions
  // still decide; in a sentinel-only list nothing survives the filter below
  // and the caller is denied. Never an early return here: short-circuiting
  // false would silently erase the real permissions mixed into the same
  // list — the trap surfaced by the first mixed consumer (the M8 kms
  // ceremony routes: `kms.initialize` holders were denied by the inert
  // sentinel riding alongside).
  const realPerms = requiredPermissions.filter((p) => !isPermissionSentinel(p));
  if (realPerms.length === 0) {
    // Vacuous input (no requirements at all) stays vacuously allowed. A
    // non-empty list that filters down to nothing was sentinel-only:
    // PUBLIC/AUTHENTICATED_USER would have returned true above, so the only
    // way to land here is unsatisfiable AUTHENTICATED_ADMIN — deny.
    return { allowed: requiredPermissions.length === 0 };
  }

  if (mode === "all") {
    const missing = realPerms.filter((p) => !isPermissionGranted(user.permissions, p));
    return missing.length === 0 ? { allowed: true } : { allowed: false, missing };
  }

  // OR mode (default)
  const passes = realPerms.some((p) => isPermissionGranted(user.permissions, p));
  return passes ? { allowed: true } : { allowed: false, missing: realPerms };
}
