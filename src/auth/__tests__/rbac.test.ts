import { describe, it, expect } from "vitest";
import { checkRbac } from "../rbac.js";
import { Permission } from "../permissions.js";
import type { AuthUser } from "../types.js";

/** Build a minimal AuthUser for tests. */
function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: "uuid-1",
    idp_code: "idp-1",
    email: "u@example.com",
    name: "u",
    roles: [],
    permissions: new Set<string>(),
    isAdmin: false,
    isSystem: false,
    idp_org: null,
    idp_username: null,
    ...overrides,
  } as AuthUser;
}

describe("checkRbac — AUTHENTICATED_USER vs AUTHENTICATED_ADMIN", () => {
  const nonAdmin = makeUser({ isAdmin: false });
  const admin = makeUser({ isAdmin: true });

  it("AUTHENTICATED_USER allows a non-admin authenticated user", () => {
    const result = checkRbac(nonAdmin, [Permission.AUTHENTICATED_USER]);
    expect(result.allowed).toBe(true);
  });

  it("AUTHENTICATED_ADMIN denies a non-admin authenticated user", () => {
    const result = checkRbac(nonAdmin, [Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(false);
  });

  it("AUTHENTICATED_USER allows an admin user", () => {
    const result = checkRbac(admin, [Permission.AUTHENTICATED_USER]);
    expect(result.allowed).toBe(true);
  });

  it("AUTHENTICATED_ADMIN allows an admin user", () => {
    const result = checkRbac(admin, [Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(true);
  });

  it("AUTHENTICATED_ADMIN does NOT fall through to pattern matching for a non-admin with USERS_UPDATE_SINGLE", () => {
    // A non-admin who happens to hold users.update.single must NOT pass the
    // admin-only gate. The sentinel short-circuits before pattern matching.
    const nonAdminWithUpdate = makeUser({
      isAdmin: false,
      permissions: new Set(["users.update.single"]),
    });
    const result = checkRbac(nonAdminWithUpdate, [Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(false);
  });

  it("AUTHENTICATED_USER does NOT grant admin-only access to a non-admin", () => {
    // Symmetric check: holding AUTHENTICATED_USER must not imply AUTHENTICATED_ADMIN.
    const result = checkRbac(nonAdmin, [Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(false);
  });
});

describe("checkRbac — sentinel isolation", () => {
  it("PUBLIC always allows, even for a non-admin", () => {
    const result = checkRbac(makeUser({ isAdmin: false }), [Permission.PUBLIC]);
    expect(result.allowed).toBe(true);
  });

  it("system identity WITHOUT permissions is denied on AUTHENTICATED_ADMIN — the isSystem bypass is dead", () => {
    // WP-B: the flag alone opens nothing. A synthetic system identity carries
    // no user permissions — where the route does not declare SYSTEM_PROCESS,
    // it is denied like anyone else.
    const systemUser = makeUser({ isSystem: true, isAdmin: false });
    const result = checkRbac(systemUser, [Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(false);
  });

  it("system API key shape (isSystem + `*` grant) still passes everywhere — god-mode lives in the grant, not the flag", () => {
    // Operator system keys carry the `*` wildcard grant (verify-api-key.ts):
    // wildcard matching in the normal permission path is what preserves
    // their power — never a flag bypass.
    const apiKeyUser = makeUser({ isSystem: true, isAdmin: false, permissions: new Set(["*"]) });
    const result = checkRbac(apiKeyUser, ["customer.create.single"]);
    expect(result.allowed).toBe(true);
  });
});

describe("checkRbac — SYSTEM_PROCESS sentinel (WP-B)", () => {
  it("system identity passes where the route declares SYSTEM_PROCESS", () => {
    const systemUser = makeUser({ isSystem: true });
    const result = checkRbac(systemUser, ["herald.send.email", Permission.SYSTEM_PROCESS]);
    expect(result.allowed).toBe(true);
  });

  it("system identity is DENIED on a user-permissioned route without the sentinel", () => {
    const systemUser = makeUser({ isSystem: true });
    const result = checkRbac(systemUser, ["customer.create.single"]);
    expect(result.allowed).toBe(false);
  });

  it("a user is DENIED on a sentinel-only list — the sentinel grants nothing to humans", () => {
    const user = makeUser({ isAdmin: false, permissions: new Set(["herald.send.email"]) });
    const result = checkRbac(user, [Permission.SYSTEM_PROCESS]);
    expect(result.allowed).toBe(false);
  });

  it("the sentinel is inert in a mixed list for users — the real permission still decides", () => {
    const holder = makeUser({ isAdmin: false, permissions: new Set(["herald.send.email"]) });
    expect(checkRbac(holder, ["herald.send.email", Permission.SYSTEM_PROCESS]).allowed).toBe(true);
    const plain = makeUser({ isAdmin: false });
    expect(checkRbac(plain, ["herald.send.email", Permission.SYSTEM_PROCESS]).allowed).toBe(false);
  });
});

describe("checkRbac — mixed sentinel + real permission lists (OR semantics)", () => {
  it("non-admin holding the real permission passes a mixed list — the inert sentinel never erases it", () => {
    // The M8 trap: `[galahad.initialize, AUTHENTICATED_ADMIN]` must allow the
    // non-admin operator who holds galahad.initialize — the sentinel is inert
    // for them, never a veto (admins already passed via the bypass above).
    const operator = makeUser({ isAdmin: false, permissions: new Set(["galahad.initialize"]) });
    const result = checkRbac(operator, ["galahad.initialize", Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(true);
  });

  it("non-admin WITHOUT the real permission is denied by a mixed list", () => {
    const plain = makeUser({ isAdmin: false });
    const result = checkRbac(plain, ["galahad.initialize", Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(false);
  });

  it("sentinel-only ADMIN list still denies a non-admin holding an unrelated real permission", () => {
    // The original defensive intent is preserved: the sentinel alone is a
    // pure admin gate — no real permission in the list means no pass.
    const nonAdminWithUpdate = makeUser({ isAdmin: false, permissions: new Set(["users.update.single"]) });
    const result = checkRbac(nonAdminWithUpdate, [Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(false);
  });

  it("admin passes a mixed list via the bypass even without the real permission", () => {
    const admin = makeUser({ isAdmin: true });
    const result = checkRbac(admin, ["galahad.initialize", Permission.AUTHENTICATED_ADMIN]);
    expect(result.allowed).toBe(true);
  });

  it("empty requirements stay vacuously allowed", () => {
    const result = checkRbac(makeUser({ isAdmin: false }), []);
    expect(result.allowed).toBe(true);
  });
});
