/**
 * first-party boundary — the consolidated-responsibility namespace.
 *
 * Packages under the `@primebrick/*` namespace are PrimeBrick's own: their
 * license compliance is consolidated inside the first-party supply chain and
 * is NEVER re-examined when scanning a brick. Dependencies reachable only
 * through them live inside the same boundary; a dependency the brick pulls
 * through its own graph stays brick responsibility (shared-dep edge case).
 */
export const FIRST_PARTY_NAMESPACES = ['@primebrick/'] as const;

export function isFirstPartyName(name: string, namespaces: readonly string[] = FIRST_PARTY_NAMESPACES): boolean {
  return namespaces.some((ns) => name.startsWith(ns));
}
