/**
 * HTTP convenience wrapper for verifyAuth / verifyAuthGatewayResolved.
 *
 * Works with raw Node.js IncomingMessage (microservices using createHttpServer)
 * and Express Request (BE — via a thin adapter).
 *
 * When `ports` is provided → STANDALONE mode (BE).
 * When `ports` is omitted → GATEWAY-RESOLVED mode (microservices).
 */

import type { IncomingMessage } from "node:http";
import type { AuthConfig, AuthUser } from "./types.js";
import { AuthMode } from "./types.js";
import { HttpHeaderProvider } from "./header-provider.js";
import { verifyAuth, verifyAuthGatewayResolved, type AuthPorts } from "./verify.js";

/**
 * The platform session cookies — the browser's credential transports. Canon
 * since the first BE: the session token is the same credential whether it
 * arrives as an Authorization bearer or in this cookie. Cookie names are
 * engine-parameterized per the E2.1 ratification — the ory engine mints
 * `pb_at`, the casdoor engine keeps `access_token` — and BOTH are accepted
 * here for the whole migration window (only one engine mints cookies at a
 * time, so acceptance order is unobservable; the token itself is the
 * self-describing credential validated downstream either way).
 */
const SESSION_COOKIES = ["pb_at", "access_token"];

/**
 * Cookie bridging — the same semantics the BE's legacy authMiddleware has
 * always applied: in a STANDALONE deployment the cookie IS the bearer
 * credential, so a missing Authorization header is synthesized from it.
 * Never shadows an explicit bearer header; never applies in GATEWAY mode
 * (the reverse proxy owns the credential contract there).
 */
function bridgeSessionCookie(req: IncomingMessage, config: AuthConfig): void {
  if (config.mode !== AuthMode.STANDALONE) return;
  if (req.headers["authorization"]) return;
  const cookieHeader = req.headers["cookie"];
  if (!cookieHeader) return;
  const bridged = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!SESSION_COOKIES.includes(name)) continue;
    const value = decodeURIComponent(part.slice(eq + 1).trim());
    if (value) bridged.set(name, value);
  }
  // Preference order follows SESSION_COOKIES: the ory-era name first, the
  // legacy casdoor-era name as the migration-window fallback.
  for (const name of SESSION_COOKIES) {
    const value = bridged.get(name);
    if (value) {
      req.headers["authorization"] = `Bearer ${value}`;
      return;
    }
  }
}

/**
 * Verify auth from an HTTP request.
 *
 * @param req - Raw Node.js IncomingMessage (or Express Request which extends it)
 * @param config - Auth configuration
 * @param ports - Auth ports (UserResolverPort + RoleMappingPort). Required for STANDALONE mode (BE). Omit for GATEWAY-RESOLVED mode (microservices).
 */
export async function verifyHttpRequest(
  req: IncomingMessage,
  config: AuthConfig,
  ports?: AuthPorts,
): Promise<AuthUser> {
  if (ports) {
    bridgeSessionCookie(req, config);
    return verifyAuth(new HttpHeaderProvider(req), config, ports);
  }
  return verifyAuthGatewayResolved(new HttpHeaderProvider(req), config);
}
