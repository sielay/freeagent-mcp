import type { HttpConfig } from "../config/http.js";
import type { KeyRing } from "../crypto/keyring.js";
import type { FreeAgentOAuthOptions } from "../freeagent/oauth.js";
import type { Logger } from "../logging/logger.js";
import type { TokenStore } from "../store/types.js";

export interface HttpContext {
  config: HttpConfig;
  store: TokenStore;
  keys: () => Promise<KeyRing>;
  fetch: typeof fetch | undefined;
  logger: Logger;
  /** Secure cookies with the `__Host-` prefix; false only on http://localhost. */
  secureCookies: boolean;
}

export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_IDLE_SECONDS = 30 * 24 * 60 * 60;
export const FAMILY_ABSOLUTE_SECONDS = 90 * 24 * 60 * 60;
export const AUTH_CODE_TTL_MS = 60 * 1000;
export const PENDING_TTL_MS = 10 * 60 * 1000;
export const OAUTH_BODY_LIMIT = 16 * 1024;
export const MCP_BODY_LIMIT = 256 * 1024;

export const SCOPE_READ = "freeagent.read";
export const SCOPES_SUPPORTED = [SCOPE_READ, "offline_access"];

export function freeAgentOAuth(ctx: HttpContext): FreeAgentOAuthOptions {
  return {
    environment: ctx.config.freeagent.environment,
    clientId: ctx.config.freeagent.clientId,
    clientSecret: ctx.config.freeagent.clientSecret,
    timeoutMs: ctx.config.freeagent.timeoutMs,
    ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
  };
}

/** Best-effort client address for rate limiting. Trust only platform-set headers. */
export function clientAddress(request: Request): string {
  return (
    request.headers.get("x-vercel-forwarded-for") ??
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}
