import { CLAUDE_CALLBACK } from "../../src/config/http.js";
import { randomId, pkceChallenge } from "../../src/crypto/tokens.js";
import { createHttpHandler, type HttpHandler } from "../../src/http/handler.js";
import { createLogger } from "../../src/logging/logger.js";
import type { TestDb } from "./db.js";
import { COMPANY_ID, type MockFreeAgent } from "./mock-freeagent.js";

export const BASE = "https://mcp.example.test";
export const RESOURCE = `${BASE}/mcp`;
export const KEYS = `v1:${Buffer.alloc(32, 3).toString("base64")}`;
export const CRON_SECRET = "c".repeat(40);

export interface Harness {
  handler: HttpHandler;
  logs: string[];
  fa: MockFreeAgent;
  db: TestDb;
}

export function harness(db: TestDb, fa: MockFreeAgent, env: Record<string, string> = {}): Harness {
  const logs: string[] = [];
  const handler = createHttpHandler({
    env: {
      PUBLIC_BASE_URL: BASE,
      FREEAGENT_CLIENT_ID: "fa-client-id",
      FREEAGENT_CLIENT_SECRET: "fa-client-secret-value",
      ALLOWED_FREEAGENT_COMPANY_ID: COMPANY_ID,
      TOKEN_ENCRYPTION_KEYS: KEYS,
      CRON_SECRET,
      LOG_LEVEL: "debug",
      ...env,
    },
    store: db.store,
    fetch: fa.fetch,
    logger: createLogger({ level: "debug", sink: (line) => logs.push(line) }),
  });
  return { handler, logs, fa, db };
}

export function req(path: string, init: RequestInit = {}): Request {
  return new Request(`${BASE}${path}`, init);
}

export function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Request {
  return req(path, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

/** Collects `name=value` pairs from Set-Cookie headers into one Cookie header. */
export function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter((c) => !c.endsWith("="))
    .join("; ");
}

export async function registerClient(h: Harness, redirect = CLAUDE_CALLBACK): Promise<string> {
  const res = await h.handler(
    req("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude" }) }),
  );
  if (res.status !== 201) throw new Error(`register failed: ${res.status}`);
  return ((await res.json()) as { client_id: string }).client_id;
}

export interface AuthorizeParams {
  clientId: string;
  verifier: string;
  redirectUri?: string;
  state?: string;
  method?: string;
  challenge?: string;
}

export async function authorizeUrl(p: AuthorizeParams): Promise<string> {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri ?? CLAUDE_CALLBACK,
    code_challenge: p.challenge ?? (await pkceChallenge(p.verifier)),
    code_challenge_method: p.method ?? "S256",
    state: p.state ?? "client-state-123",
    resource: RESOURCE,
    scope: "freeagent.read",
  });
  return `/authorize?${q.toString()}`;
}

/** Runs consent and the FreeAgent round trip. Returns the redirect back to the client. */
/** Reads where a continue page sends the browser, from its link. Checks the meta refresh agrees. */
export async function continueTarget(res: Response): Promise<URL> {
  const text = await res.text();
  const unescape = (v: string): string => v.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  const link = /<a id="continue" href="([^"]+)"/.exec(text)?.[1];
  const refresh = /<meta http-equiv="refresh" content="0;url=([^"]+)"/.exec(text)?.[1];
  if (link === undefined || link !== refresh) throw new Error("continue page has no consistent target");
  return new URL(unescape(link));
}

export async function approveAndReturn(h: Harness, authorizePath: string, faCode = "good-code"): Promise<URL> {
  const page = await h.handler(req(authorizePath));
  if (page.status !== 200) throw new Error(`authorize failed: ${page.status} ${page.headers.get("location") ?? ""}`);
  const text = await page.text();
  const id = /name="id" value="([^"]+)"/.exec(text)?.[1] ?? "";
  const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
  const consent = await h.handler(form("/authorize/consent", { id, csrf, decision: "approve" }, { Cookie: cookiesFrom(page), Origin: BASE }));
  if (consent.status !== 200) throw new Error(`consent failed: ${consent.status}`);
  const toFreeAgent = await continueTarget(consent);
  const state = toFreeAgent.searchParams.get("state") ?? "";
  const callback = await h.handler(req(`/oauth/callback?code=${faCode}&state=${state}`, { headers: { Cookie: cookiesFrom(consent) } }));
  if (callback.status !== 302) throw new Error(`callback failed: ${callback.status}`);
  return new URL(callback.headers.get("location") ?? "");
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope: string;
}

/** Full connection as Claude does it. */
export async function connectClaude(h: Harness): Promise<{ clientId: string; tokens: Tokens }> {
  const clientId = await registerClient(h);
  const verifier = randomId(48);
  const back = await approveAndReturn(h, await authorizeUrl({ clientId, verifier }));
  const code = back.searchParams.get("code") ?? "";
  const res = await h.handler(
    form("/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CLAUDE_CALLBACK, resource: RESOURCE }),
  );
  if (res.status !== 200) throw new Error(`token failed: ${res.status} ${await res.text()}`);
  return { clientId, tokens: (await res.json()) as Tokens };
}

let rpcId = 1;
export function mcpCall(accessToken: string | undefined, method: string, params: unknown = {}, headers: Record<string, string> = {}): Request {
  return req("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
  });
}

export function refreshForm(clientId: string, refreshToken: string): Request {
  return form("/token", { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
}
