import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createFreeAgentServer } from "../core/server.js";
import { hashToken, isTokenOfKind } from "../crypto/tokens.js";
import { FreeAgentClient } from "../freeagent/client.js";
import { freeAgentOAuth, MCP_BODY_LIMIT, type HttpContext } from "./context.js";
import { DbTokenSource } from "./db-token-source.js";
import { BodyTooLargeError, json, readBody } from "./response.js";

function unauthorized(ctx: HttpContext, error?: "invalid_token"): Response {
  const metadata = `${ctx.config.baseUrl}/.well-known/oauth-protected-resource`;
  const challenge = error
    ? `Bearer resource_metadata="${metadata}", scope="freeagent.read", error="${error}"`
    : `Bearer resource_metadata="${metadata}", scope="freeagent.read"`;
  return json({ error: error ?? "unauthorized" }, 401, { "WWW-Authenticate": challenge });
}

function rpcError(status: number, code: number, message: string): Response {
  return json({ jsonrpc: "2.0", error: { code, message }, id: null }, status);
}

/** POST /mcp: authenticate, rate-limit, then run one stateless MCP request. */
export async function mcpPost(ctx: HttpContext, request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin !== null && !ctx.config.allowedOrigins.includes(origin)) return rpcError(403, -32000, "Origin not allowed");

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  if (!match?.[1]) return unauthorized(ctx);
  const presented = match[1];
  // Prefix check first: refresh tokens and codes are never looked up as access tokens.
  if (!isTokenOfKind(presented, "access")) return unauthorized(ctx, "invalid_token");
  const info = await ctx.store.getAccessToken(await hashToken(presented));
  if (!info) return unauthorized(ctx, "invalid_token");
  // Audience: the token must have been issued for this MCP endpoint.
  if (info.resource !== ctx.config.resource) return unauthorized(ctx, "invalid_token");

  if (!(await ctx.store.hitRateLimit(`family:${info.familyId}`, 60, ctx.config.rateLimitPerMinute))) {
    return json({ jsonrpc: "2.0", error: { code: -32000, message: "Rate limit reached. Retry in a minute." }, id: null }, 429, { "Retry-After": "60" });
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(await readBody(request, MCP_BODY_LIMIT));
  } catch (error) {
    if (error instanceof BodyTooLargeError) return rpcError(413, -32600, "Request body too large");
    return rpcError(400, -32700, "Parse error");
  }

  const keys = await ctx.keys();
  const client = new FreeAgentClient({
    environment: ctx.config.freeagent.environment,
    timeoutMs: ctx.config.freeagent.timeoutMs,
    ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    tokens: new DbTokenSource({ store: ctx.store, keys, oauth: freeAgentOAuth(ctx), grantId: info.grantId }),
  });
  const familyId = info.familyId;
  const server = createFreeAgentServer({
    client,
    enableWriteTools: ctx.config.enableWriteTools,
    enableClientFacingWrites: ctx.config.enableClientFacingWrites,
    logger: ctx.logger,
    onToolCall: (event) =>
      ctx.store.audit({ familyId, event: "tool_call", toolName: event.tool, ok: event.ok, errorCode: event.errorCode ?? null }),
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, {
      parsedBody,
      authInfo: { token: "", clientId: info.clientId, scopes: info.scope.split(" "), expiresAt: Math.floor(info.expiresAt.getTime() / 1000) },
    });
  } finally {
    await server.close();
  }
}
