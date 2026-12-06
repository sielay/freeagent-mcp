import { neon } from "@neondatabase/serverless";
import { ConfigError } from "../config/errors.js";
import { loadHttpConfig, type HttpConfig } from "../config/http.js";
import { timingSafeEqual, utf8 } from "../crypto/encoding.js";
import { KeyRing } from "../crypto/keyring.js";
import { createLogger, type Logger } from "../logging/logger.js";
import { PostgresTokenStore } from "../store/postgres.js";
import { lazyPgSql } from "../store/pg.js";
import { neonSql } from "../store/sql.js";
import type { TokenStore } from "../store/types.js";
import type { HttpContext } from "./context.js";
import { mcpPost } from "./mcp.js";
import { authorizationServerMetadata, authorize, consent, freeAgentCallback, protectedResourceMetadata, register, revoke, token } from "./oauth.js";
import { json, methodNotAllowed, withSecurityHeaders } from "./response.js";

export interface HttpHandlerOptions {
  /** Environment variables. Defaults to `process.env` where it exists. */
  env?: Record<string, string | undefined>;
  /**
   * Storage. Defaults to Postgres at DATABASE_URL: the Neon HTTP driver for
   * Neon hosts, otherwise the optional `pg` package over TCP.
   */
  store?: TokenStore;
  /** Overrides `fetch` for FreeAgent calls, for tests. */
  fetch?: typeof fetch;
  logger?: Logger;
}

export type HttpHandler = (request: Request) => Promise<Response>;

function defaultEnv(): Record<string, string | undefined> {
  const maybe = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return maybe?.env ?? {};
}

/**
 * Builds a Web-standard request handler for Streamable HTTP and the OAuth
 * endpoints. Throws ConfigError at creation on bad configuration, so a
 * misconfigured deployment fails closed instead of serving requests.
 */
export function createHttpHandler(options: HttpHandlerOptions = {}): HttpHandler {
  const config: HttpConfig = loadHttpConfig(options.env ?? defaultEnv(), { requireDatabase: options.store === undefined });
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const store =
    options.store ??
    (() => {
      if (!config.databaseUrl) throw new ConfigError(["DATABASE_URL is required"]);
      const host = new URL(config.databaseUrl).hostname;
      const sql = host.endsWith(".neon.tech")
        ? neonSql(neon(config.databaseUrl))
        : lazyPgSql(config.databaseUrl, { ca: config.databaseCaCert });
      return new PostgresTokenStore(sql);
    })();
  let keyRing: Promise<KeyRing> | undefined;
  const ctx: HttpContext = {
    config,
    store,
    keys: () => (keyRing ??= KeyRing.parse(config.encryptionKeys)),
    fetch: options.fetch,
    logger,
    secureCookies: new URL(config.baseUrl).protocol === "https:",
  };

  return async (request: Request): Promise<Response> => {
    const started = Date.now();
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    let response: Response;
    try {
      response = await route(ctx, request, path);
    } catch (error) {
      logger.error("request failed", { path, error_name: error instanceof Error ? error.name : typeof error });
      response = json({ error: "server_error" }, 500);
    }
    logger.info("request", { method: request.method, path, status_code: response.status, duration_ms: Date.now() - started });
    return withSecurityHeaders(response);
  };
}

async function route(ctx: HttpContext, request: Request, path: string): Promise<Response> {
  const method = request.method;
  switch (path) {
    case "/mcp":
      return method === "POST" ? mcpPost(ctx, request) : methodNotAllowed("POST");
    case "/.well-known/oauth-protected-resource":
    case "/.well-known/oauth-protected-resource/mcp":
      return method === "GET" ? protectedResourceMetadata(ctx) : methodNotAllowed("GET");
    case "/.well-known/oauth-authorization-server":
      return method === "GET" ? authorizationServerMetadata(ctx) : methodNotAllowed("GET");
    case "/register":
      return method === "POST" ? register(ctx, request) : methodNotAllowed("POST");
    case "/authorize":
      return method === "GET" ? authorize(ctx, request) : methodNotAllowed("GET");
    case "/authorize/consent":
      return method === "POST" ? consent(ctx, request) : methodNotAllowed("POST");
    case "/oauth/callback":
      return method === "GET" ? freeAgentCallback(ctx, request) : methodNotAllowed("GET");
    case "/token":
      return method === "POST" ? token(ctx, request) : methodNotAllowed("POST");
    case "/revoke":
      return method === "POST" ? revoke(ctx, request) : methodNotAllowed("POST");
    case "/api/cron/cleanup":
      return method === "GET" ? cron(ctx, request) : methodNotAllowed("GET");
    case "/healthz":
      return new Response("ok", { headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
    default:
      return json({ error: "not_found" }, 404);
  }
}

async function cron(ctx: HttpContext, request: Request): Promise<Response> {
  const secret = ctx.config.cronSecret;
  if (!secret) return json({ error: "not_found" }, 404);
  const presented = request.headers.get("authorization") ?? "";
  if (!timingSafeEqual(utf8(presented), utf8(`Bearer ${secret}`))) return json({ error: "unauthorized" }, 401);
  const counts = await ctx.store.cleanup(ctx.config.auditRetentionDays);
  ctx.logger.info("cleanup", { deleted: counts });
  return json({ ok: true, deleted: counts });
}
