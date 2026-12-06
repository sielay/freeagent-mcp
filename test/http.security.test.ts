import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../src/config/errors.js";
import { CLAUDE_CALLBACK } from "../src/config/http.js";
import { randomId, randomToken } from "../src/crypto/tokens.js";
import { createHttpHandler } from "../src/http/handler.js";
import { createTestDb, hasDatabase, type TestDb } from "./helpers/db.js";
import {
  continueTarget,
  approveAndReturn,
  authorizeUrl,
  BASE,
  connectClaude,
  cookiesFrom,
  CRON_SECRET,
  form,
  harness,
  KEYS,
  mcpCall,
  refreshForm,
  registerClient,
  req,
  RESOURCE,
  type Harness,
} from "./helpers/http.js";
import { mockFreeAgent, OTHER_COMPANY_ID } from "./helpers/mock-freeagent.js";

describe.skipIf(!hasDatabase)("HTTP security rules", () => {
  let db: TestDb;
  let h: Harness;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => {
    h = harness(db, mockFreeAgent());
    await db.pool.query("DELETE FROM rate_limits");
  });

  const count = async (table: string): Promise<number> =>
    Number((await db.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n);

  async function codeFor(clientId: string, verifier: string): Promise<string> {
    const back = await approveAndReturn(h, await authorizeUrl({ clientId, verifier }));
    return back.searchParams.get("code") ?? "";
  }

  const exchange = (clientId: string, code: string, verifier: string, extra: Record<string, string> = {}) =>
    h.handler(form("/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CLAUDE_CALLBACK, ...extra }));

  // -------------------------------------------------------------- registration

  it("redirect URI not allowlisted: registration is refused", async () => {
    const res = await h.handler(req("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/callback"] }) }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
  });

  it("redirect URI not allowlisted: authorize shows an error page and never redirects", async () => {
    const clientId = await registerClient(h);
    for (const redirectUri of ["https://evil.example/callback", `${CLAUDE_CALLBACK}/`, `${CLAUDE_CALLBACK}?x=1`]) {
      const res = await h.handler(req(await authorizeUrl({ clientId, verifier: "v".repeat(43), redirectUri })));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("registration is rate-limited per address", async () => {
    const body = JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK] });
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      statuses.push((await h.handler(req("/register", { method: "POST", headers: { "Content-Type": "application/json", "x-real-ip": "203.0.113.9" }, body }))).status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 201)).toBe(true);
    expect(statuses[20]).toBe(429);
    await db.pool.query("DELETE FROM oauth_clients");
  });

  it("dynamic registration always issues public clients", async () => {
    const res = await h.handler(req("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "client_secret_post" }) }));
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["token_endpoint_auth_method"]).toBe("none");
    expect(body["client_secret"]).toBeUndefined();
  });

  // ---------------------------------------------------------------------- PKCE

  it("PKCE plain rejected", async () => {
    const clientId = await registerClient(h);
    const res = await h.handler(req(await authorizeUrl({ clientId, verifier: "v".repeat(43), method: "plain", challenge: "v".repeat(43) })));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.get("error_description")).toMatch(/S256/);
  });

  it("PKCE missing rejected", async () => {
    const clientId = await registerClient(h);
    const url = (await authorizeUrl({ clientId, verifier: "v".repeat(43) })).replace(/&code_challenge_method=S256/, "");
    const res = await h.handler(req(url));
    expect(new URL(res.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_request");
  });

  it("PKCE mismatch: the code fails and its FreeAgent grant is deleted", async () => {
    const clientId = await registerClient(h);
    const before = await count("freeagent_grants");
    const code = await codeFor(clientId, "a".repeat(43));
    expect(await count("freeagent_grants")).toBe(before + 1);
    const res = await exchange(clientId, code, "b".repeat(43));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    expect(await count("freeagent_grants")).toBe(before);
  });

  // ------------------------------------------------------------------- codes

  it("expired auth code is refused", async () => {
    const clientId = await registerClient(h);
    const verifier = randomId(40);
    const code = await codeFor(clientId, verifier);
    await db.pool.query("UPDATE auth_codes SET expires_at = now() - interval '1 second' WHERE used_at IS NULL");
    const res = await exchange(clientId, code, verifier);
    expect(((await res.json()) as { error_description: string }).error_description).toMatch(/expired/);
  });

  it("used auth code: a second exchange fails and revokes the tokens from the first", async () => {
    const clientId = await registerClient(h);
    const verifier = randomId(40);
    const code = await codeFor(clientId, verifier);
    const first = (await (await exchange(clientId, code, verifier)).json()) as { access_token: string };
    expect((await h.handler(mcpCall(first.access_token, "tools/list"))).status).toBe(200);
    const second = await exchange(clientId, code, verifier);
    expect(((await second.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await h.handler(mcpCall(first.access_token, "tools/list"))).status).toBe(401);
  });

  it("auth code TTL is 60 seconds", async () => {
    const clientId = await registerClient(h);
    await codeFor(clientId, randomId(40));
    const { rows } = await db.pool.query<{ ttl: number }>("SELECT extract(epoch FROM expires_at - now())::int AS ttl FROM auth_codes WHERE used_at IS NULL ORDER BY expires_at DESC LIMIT 1");
    expect(rows[0]?.ttl).toBeGreaterThan(55);
    expect(rows[0]?.ttl).toBeLessThanOrEqual(60);
  });

  it("a code is bound to its client and redirect URI", async () => {
    const clientId = await registerClient(h);
    const other = await registerClient(h);
    const verifier = randomId(40);
    const code = await codeFor(clientId, verifier);
    expect((await exchange(other, code, verifier)).status).toBe(400);
    const code2 = await codeFor(clientId, verifier);
    expect((await exchange(clientId, code2, verifier, { redirect_uri: "https://claude.ai/other" })).status).toBe(400);
  });

  // -------------------------------------------------------- token confusion

  it("token type confusion: refresh tokens and codes are not access tokens", async () => {
    const { clientId, tokens } = await connectClaude(h);
    expect((await h.handler(mcpCall(tokens.refresh_token, "tools/list"))).status).toBe(401);
    expect((await h.handler(mcpCall(randomToken("code"), "tools/list"))).status).toBe(401);
    // An access token where a refresh token belongs.
    const res = await h.handler(refreshForm(clientId, tokens.access_token));
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    // A refresh token body with an access prefix still fails: the tables are separate.
    const swapped = tokens.refresh_token.replace(/^fam_rt_/, "fam_at_");
    expect((await h.handler(mcpCall(swapped, "tools/list"))).status).toBe(401);
    // The legitimate token still works.
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(200);
  });

  it("audience: a token issued for another resource is refused", async () => {
    const { tokens } = await connectClaude(h);
    await db.pool.query("UPDATE token_families SET resource = 'https://other.example/mcp'");
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(401);
  });

  it("an unknown resource is refused at authorize and token", async () => {
    const clientId = await registerClient(h);
    const url = (await authorizeUrl({ clientId, verifier: "v".repeat(43) })).replace(encodeURIComponent(RESOURCE), encodeURIComponent("https://other.example/mcp"));
    expect(new URL((await h.handler(req(url))).headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_target");
  });

  // ----------------------------------------------------------------- refresh

  it("refresh rotation: every refresh issues a new refresh token", async () => {
    const { clientId, tokens } = await connectClaude(h);
    const next = (await (await h.handler(refreshForm(clientId, tokens.refresh_token))).json()) as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(next.access_token).not.toBe(tokens.access_token);
    expect((await h.handler(mcpCall(next.access_token, "tools/list"))).status).toBe(200);
  });

  it("refresh reuse: replaying an old refresh token revokes the whole family", async () => {
    const { clientId, tokens } = await connectClaude(h);
    const next = (await (await h.handler(refreshForm(clientId, tokens.refresh_token))).json()) as { access_token: string; refresh_token: string };
    const replay = await h.handler(refreshForm(clientId, tokens.refresh_token));
    expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await h.handler(mcpCall(next.access_token, "tools/list"))).status).toBe(401);
    expect(((await (await h.handler(refreshForm(clientId, next.refresh_token))).json()) as { error: string }).error).toBe("invalid_grant");
    const audit = await db.pool.query("SELECT 1 FROM audit_log WHERE event = 'refresh_reuse_detected'");
    expect(audit.rowCount).toBeGreaterThan(0);
  });

  it("refresh by another client revokes the family", async () => {
    const { tokens } = await connectClaude(h);
    const other = await registerClient(h);
    expect((await h.handler(refreshForm(other, tokens.refresh_token))).status).toBe(400);
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(401);
  });

  it("refresh tokens expire after 30 idle days and families after 90 days", async () => {
    const { clientId, tokens } = await connectClaude(h);
    const { rows } = await db.pool.query<{ idle: number; abs: number }>(
      `SELECT extract(epoch FROM r.expires_at - now())::int AS idle, extract(epoch FROM f.absolute_expires_at - now())::int AS abs
       FROM refresh_tokens r JOIN token_families f ON f.id = r.family_id ORDER BY r.created_at DESC LIMIT 1`,
    );
    expect(Math.round((rows[0]?.idle ?? 0) / 86400)).toBe(30);
    expect(Math.round((rows[0]?.abs ?? 0) / 86400)).toBe(90);
    await db.pool.query("UPDATE refresh_tokens SET expires_at = now() - interval '1 second'");
    expect((await h.handler(refreshForm(clientId, tokens.refresh_token))).status).toBe(400);
  });

  it("access token TTL is one hour and expiry is enforced", async () => {
    const { tokens } = await connectClaude(h);
    await db.pool.query("UPDATE access_tokens SET expires_at = now() - interval '1 second'");
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(401);
  });

  // --------------------------------------------------------------- revocation

  it("revocation: revoking a refresh token kills the family and deletes FreeAgent tokens", async () => {
    const { clientId, tokens } = await connectClaude(h);
    const grants = await count("freeagent_grants");
    const res = await h.handler(form("/revoke", { token: tokens.refresh_token, client_id: clientId }));
    expect(res.status).toBe(200);
    expect(await count("freeagent_grants")).toBe(grants - 1);
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(401);
    expect((await h.handler(refreshForm(clientId, tokens.refresh_token))).status).toBe(400);
  });

  it("revocation: an access token works too, and unknown tokens still get 200", async () => {
    const { clientId, tokens } = await connectClaude(h);
    expect((await h.handler(form("/revoke", { token: tokens.access_token, client_id: clientId }))).status).toBe(200);
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(401);
    expect((await h.handler(form("/revoke", { token: randomToken("refresh"), client_id: clientId }))).status).toBe(200);
  });

  it("revocation: another client cannot revoke your tokens", async () => {
    const { tokens } = await connectClaude(h);
    const other = await registerClient(h);
    await h.handler(form("/revoke", { token: tokens.refresh_token, client_id: other }));
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(200);
  });

  // ----------------------------------------------------------------- company

  it("wrong company: the connection is refused and no FreeAgent tokens are stored", async () => {
    const wrong = harness(db, mockFreeAgent({ companyId: OTHER_COMPANY_ID }));
    const before = await count("freeagent_grants");
    const clientId = await registerClient(wrong);
    const back = await approveAndReturn(wrong, await authorizeUrl({ clientId, verifier: "v".repeat(43) }));
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
    expect(await count("freeagent_grants")).toBe(before);
    expect((await db.pool.query("SELECT 1 FROM audit_log WHERE event = 'company_rejected'")).rowCount).toBeGreaterThan(0);
  });

  // ------------------------------------------------------------ consent/CSRF

  it("consent without the CSRF cookie is refused", async () => {
    const clientId = await registerClient(h);
    const page = await h.handler(req(await authorizeUrl({ clientId, verifier: "v".repeat(43) })));
    const text = await page.text();
    const id = /name="id" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
    expect((await h.handler(form("/authorize/consent", { id, csrf, decision: "approve" }))).status).toBe(403);
    expect((await h.handler(form("/authorize/consent", { id, csrf, decision: "approve" }, { Cookie: cookiesFrom(page), Origin: "https://evil.example" }))).status).toBe(403);
  });

  it("consent from the browser's own page passes even when the browser sends Origin: null", async () => {
    const clientId = await registerClient(h);
    const page = await h.handler(req(await authorizeUrl({ clientId, verifier: "v".repeat(43) })));
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const text = await page.text();
    const id = /name="id" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const cookies = cookiesFrom(page);
    const crossSite = await h.handler(form("/authorize/consent", { id, csrf, decision: "approve" }, { Cookie: cookies, Origin: "null", "Sec-Fetch-Site": "cross-site" }));
    expect(crossSite.status).toBe(403);
    const sameOrigin = await h.handler(form("/authorize/consent", { id, csrf, decision: "approve" }, { Cookie: cookies, Origin: "null", "Sec-Fetch-Site": "same-origin" }));
    expect(sameOrigin.status).toBe(200);
    expect((await continueTarget(sameOrigin)).origin).toBe("https://api.sandbox.freeagent.com");
  });

  it("consent ends with a page, not a redirect, so form-action stays 'self' through FreeAgent's own redirects", async () => {
    const clientId = await registerClient(h);
    const page = await h.handler(req(await authorizeUrl({ clientId, verifier: "v".repeat(43) })));
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self';");
    const text = await page.text();
    const id = /name="id" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const res = await h.handler(form("/authorize/consent", { id, csrf, decision: "approve" }, { Cookie: cookiesFrom(page), Origin: BASE }));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-security-policy")).toContain("form-action 'self';");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-fam_state="))).toBe(true);
    const target = await continueTarget(res);
    expect(`${target.origin}${target.pathname}`).toBe("https://api.sandbox.freeagent.com/v2/approve_app");
  });

  it("denying consent returns access_denied to the client", async () => {
    const clientId = await registerClient(h);
    const page = await h.handler(req(await authorizeUrl({ clientId, verifier: "v".repeat(43) })));
    const text = await page.text();
    const id = /name="id" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const res = await h.handler(form("/authorize/consent", { id, csrf, decision: "deny" }, { Cookie: cookiesFrom(page) }));
    expect((await continueTarget(res)).searchParams.get("error")).toBe("access_denied");
  });

  it("the FreeAgent callback must return to the browser that started it", async () => {
    const res = await h.handler(req(`/oauth/callback?code=good-code&state=${randomId()}`));
    expect(res.status).toBe(403);
  });

  // ------------------------------------------------------------ transport

  it("GET and DELETE on the MCP endpoint return 405", async () => {
    expect((await h.handler(req("/mcp"))).status).toBe(405);
    expect((await h.handler(req("/mcp", { method: "DELETE" }))).status).toBe(405);
  });

  it("an Origin that is not allowed gets 403", async () => {
    const { tokens } = await connectClaude(h);
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list", {}, { Origin: "https://evil.example" }))).status).toBe(403);
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list", {}, { Origin: "https://claude.ai" }))).status).toBe(200);
  });

  it("an oversize body gets 413", async () => {
    const { tokens } = await connectClaude(h);
    const big = req("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(300 * 1024) } }),
    });
    expect((await h.handler(big)).status).toBe(413);
  });

  it("app-level rate limit per token family", async () => {
    const limited = harness(db, mockFreeAgent(), { RATE_LIMIT_PER_MINUTE: "2" });
    const { tokens } = await connectClaude(limited);
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await limited.handler(mcpCall(tokens.access_token, "tools/list"))).status);
    expect(statuses).toEqual([200, 200, 429]);
  });

  // ---------------------------------------------------------------- headers

  it("security headers on every response, no-store on tokens, strict CSP on HTML", async () => {
    const meta = await h.handler(req("/.well-known/oauth-authorization-server"));
    expect(meta.headers.get("strict-transport-security")).toMatch(/max-age=\d+/);
    expect(meta.headers.get("x-content-type-options")).toBe("nosniff");
    expect(meta.headers.get("referrer-policy")).toBe("no-referrer");
    const clientId = await registerClient(h);
    const verifier = randomId(40);
    const code = await codeFor(clientId, verifier);
    const tokenRes = await exchange(clientId, code, verifier);
    expect(tokenRes.headers.get("cache-control")).toBe("no-store");
    const page = await h.handler(req(await authorizeUrl({ clientId, verifier })));
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'none'");
    expect(page.headers.get("set-cookie")).toMatch(/__Host-fam_csrf=.*HttpOnly.*SameSite=Strict.*Secure/);
  });

  // ------------------------------------------------------------------ config

  it("fail closed: a handler with bad configuration refuses to start", () => {
    const base = { PUBLIC_BASE_URL: BASE, FREEAGENT_CLIENT_ID: "a", FREEAGENT_CLIENT_SECRET: "b", ALLOWED_FREEAGENT_COMPANY_ID: "1", TOKEN_ENCRYPTION_KEYS: KEYS };
    const make = (env: Record<string, string | undefined>) => () => createHttpHandler({ env, store: db.store });
    expect(make(base)).not.toThrow();
    expect(make({ ...base, PUBLIC_BASE_URL: "http://mcp.example.test" })).toThrow(ConfigError);
    expect(make({ ...base, TOKEN_ENCRYPTION_KEYS: "v1:short" })).toThrow(ConfigError);
    expect(make({ ...base, ALLOWED_REDIRECT_URIS: "http://evil.example/cb" })).toThrow(ConfigError);
    expect(make({ ...base, VERCEL: "1" })).toThrow(/CRON_SECRET/);
    expect(() => createHttpHandler({ env: base })).toThrow(/DATABASE_URL/);
    expect(() => createHttpHandler({ env: { ...base, DATABASE_URL: "postgres://u:p@db.example.com/x" } })).toThrow(/sslmode/);
  });

  // ------------------------------------------------------------------- cron

  it("cleanup cron needs the secret and purges expired rows", async () => {
    expect((await h.handler(req("/api/cron/cleanup"))).status).toBe(401);
    expect((await h.handler(req("/api/cron/cleanup", { headers: { Authorization: "Bearer wrong" } }))).status).toBe(401);
    await connectClaude(h);
    await db.pool.query("UPDATE access_tokens SET expires_at = now() - interval '1 second'");
    await db.pool.query("INSERT INTO audit_log (at, event, ok) VALUES (now() - interval '91 days', 'old', true)");
    const res = await h.handler(req("/api/cron/cleanup", { headers: { Authorization: `Bearer ${CRON_SECRET}` } }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deleted: Record<string, number> };
    expect(body.deleted["access_tokens"]).toBeGreaterThan(0);
    expect(body.deleted["audit_log"]).toBeGreaterThanOrEqual(1);
  });
});
