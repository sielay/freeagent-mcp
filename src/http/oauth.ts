import { z } from "zod";
import { sha256, timingSafeEqual, toBase64Url, utf8 } from "../crypto/encoding.js";
import { hashToken, isTokenOfKind, pkceChallenge, randomId, randomToken } from "../crypto/tokens.js";
import { FreeAgentApiError, FreeAgentClient } from "../freeagent/client.js";
import { assertAllowedCompany, CompanyNotAllowedError } from "../freeagent/company.js";
import { endpointsFor } from "../freeagent/endpoints.js";
import { buildAuthorizeUrl, exchangeCode } from "../freeagent/oauth.js";
import type { IssuedTokens } from "../store/types.js";
import {
  ACCESS_TTL_SECONDS,
  AUTH_CODE_TTL_MS,
  clientAddress,
  FAMILY_ABSOLUTE_SECONDS,
  freeAgentOAuth,
  OAUTH_BODY_LIMIT,
  PENDING_TTL_MS,
  REFRESH_IDLE_SECONDS,
  SCOPE_READ,
  SCOPES_SUPPORTED,
  type HttpContext,
} from "./context.js";
import { encryptGrantTokens } from "./grants.js";
import {
  BodyTooLargeError,
  cookie,
  cookieName,
  escapeHtml,
  html,
  json,
  NO_STORE,
  oauthError,
  parseCookies,
  readBody,
  redirect,
} from "./response.js";

// ---------------------------------------------------------------- metadata

export function protectedResourceMetadata(ctx: HttpContext): Response {
  return json(
    {
      resource: ctx.config.resource,
      authorization_servers: [ctx.config.issuer],
      scopes_supported: SCOPES_SUPPORTED,
      bearer_methods_supported: ["header"],
      resource_name: "FreeAgent (read-only)",
    },
    200,
    { "Cache-Control": "public, max-age=300" },
  );
}

export function authorizationServerMetadata(ctx: HttpContext): Response {
  const base = ctx.config.baseUrl;
  return json(
    {
      issuer: ctx.config.issuer,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      revocation_endpoint: `${base}/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: SCOPES_SUPPORTED,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
    },
    200,
    { "Cache-Control": "public, max-age=300" },
  );
}

// ------------------------------------------------------------ registration

const registrationShape = z.object({
  redirect_uris: z.array(z.string().max(2048)).min(1).max(5),
  client_name: z.string().max(200).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
});

/** RFC 7591 dynamic registration, limited to allowlisted redirect URIs. */
export async function register(ctx: HttpContext, request: Request): Promise<Response> {
  if (!(await ctx.store.hitRateLimit(`register:${await addressKey(request)}`, 3600, 20))) {
    return oauthError("slow_down", "Too many registrations from this address", 429, { "Retry-After": "3600" });
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(request, OAUTH_BODY_LIMIT));
  } catch (error) {
    if (error instanceof BodyTooLargeError) return oauthError("invalid_client_metadata", "Request body too large", 413);
    return oauthError("invalid_client_metadata", "Body must be JSON");
  }
  const parsed = registrationShape.safeParse(body);
  if (!parsed.success) return oauthError("invalid_client_metadata", "redirect_uris must list 1 to 5 URIs");
  const meta = parsed.data;
  const allowed = new Set(ctx.config.allowedRedirectUris);
  if (!meta.redirect_uris.every((uri) => allowed.has(uri))) {
    await ctx.store.audit({ event: "registration_rejected", ok: false, errorCode: "redirect_not_allowed" });
    return oauthError("invalid_redirect_uri", "Every redirect URI must be on this server's allowlist");
  }
  if (meta.grant_types?.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    return oauthError("invalid_client_metadata", "Only authorization_code and refresh_token grants are supported");
  }
  if (meta.response_types?.some((r) => r !== "code")) {
    return oauthError("invalid_client_metadata", "Only the code response type is supported");
  }
  // eslint-disable-next-line no-control-regex
  const clientName = meta.client_name?.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100) ?? null;
  const clientId = `fam_client_${randomId(16)}`;
  const redirectUris = [...new Set(meta.redirect_uris)];
  const stored = await ctx.store.putClient({ clientId, clientName, redirectUris }, ctx.config.maxClients);
  if (!stored) {
    return oauthError("invalid_client_metadata", "This server has reached its client limit. Run cleanup or raise MAX_CLIENTS.", 400);
  }
  await ctx.store.audit({ event: "client_registered", ok: true });
  return json(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName ?? undefined,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // Public clients only. RFC 7591 lets the server override the requested method.
      token_endpoint_auth_method: "none",
    },
    201,
    NO_STORE,
  );
}

// ----------------------------------------------------------- authorization

async function errorPage(message: string, status = 400): Promise<Response> {
  return html("Authorisation failed", `<h1>Authorisation failed</h1><p>${escapeHtml(message)}</p>`, status);
}

function redirectToClient(ctx: HttpContext, redirectUri: string, params: Record<string, string | null | undefined>, headers: Record<string, string> = {}): Response {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(name, value);
  }
  url.searchParams.set("iss", ctx.config.issuer);
  return redirect(url.toString(), headers);
}

function normaliseScope(requested: string | null): string | null {
  if (requested === null || requested.trim() === "") return SCOPE_READ;
  const parts = new Set(requested.split(" ").filter((s) => s !== ""));
  for (const part of parts) if (!SCOPES_SUPPORTED.includes(part)) return null;
  parts.add(SCOPE_READ);
  return [...parts].sort().join(" ");
}

/** GET /authorize: validate the request, then show the consent page. */
export async function authorize(ctx: HttpContext, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  for (const name of ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"]) {
    if (params.getAll(name).length > 1) return errorPage(`The ${name} parameter appears more than once.`);
  }
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const client = clientId ? await ctx.store.getClient(clientId) : null;
  if (!client) return errorPage("Unknown client. Remove and re-add the connector.");
  // Exact match against the client's registration and the current allowlist. Never redirect on failure.
  if (!client.redirectUris.includes(redirectUri) || !ctx.config.allowedRedirectUris.includes(redirectUri)) {
    return errorPage("The redirect URI is not registered for this client.");
  }
  const state = params.get("state");
  if (state !== null && state.length > 1024) return errorPage("The state parameter is too long.");
  const fail = (error: string, description: string): Response =>
    redirectToClient(ctx, redirectUri, { error, error_description: description, state });

  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  if (params.get("code_challenge_method") !== "S256") {
    return fail("invalid_request", "PKCE with code_challenge_method=S256 is required; plain is not accepted");
  }
  const challenge = params.get("code_challenge") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "code_challenge must be a base64url SHA-256 digest");
  const resource = params.get("resource");
  if (resource !== null && resource !== ctx.config.resource) return fail("invalid_target", "Unknown resource");
  const scope = normaliseScope(params.get("scope"));
  if (scope === null) return fail("invalid_scope", `Supported scopes: ${SCOPES_SUPPORTED.join(" ")}`);

  const pendingId = randomId();
  const csrf = randomId();
  await ctx.store.putPendingAuth({
    idHash: await sha256(pendingId),
    csrfHash: await sha256(csrf),
    clientId,
    redirectUri,
    codeChallenge: challenge,
    clientState: state,
    resource: ctx.config.resource,
    scope,
    expiresAt: new Date(Date.now() + PENDING_TTL_MS),
  });
  const name = client.clientName ?? "An MCP client";
  const host = new URL(redirectUri).host;
  const body = `<h1>Allow access to FreeAgent?</h1>
<p><strong>${escapeHtml(name)}</strong> wants <strong>read-only</strong> access to your company's FreeAgent books through this server.</p>
<p>After you approve, FreeAgent asks you to sign in, then you return to <code>${escapeHtml(host)}</code>.</p>
<form method="post" action="/authorize/consent">
<input type="hidden" name="id" value="${pendingId}"><input type="hidden" name="csrf" value="${csrf}">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`;
  return html("Allow access to FreeAgent?", body, 200, {
    // With no-referrer, browsers send `Origin: null` on the form POST.
    "Referrer-Policy": "same-origin",
    "Set-Cookie": cookie("fam_csrf", csrf, { maxAge: 600, sameSite: "Strict", secure: ctx.secureCookies, path: "/authorize" }),
  }, [
    // Approve redirects to FreeAgent; deny redirects to the client.
    endpointsFor(ctx.config.freeagent.environment).authorizeUrl,
    redirectUri,
  ]);
}

/**
 * Accepts a form POST only from this server's own pages. `Origin` must match,
 * or, when a referrer policy made the browser send `Origin: null`, the
 * browser-set `Sec-Fetch-Site` must say same-origin. A request with neither
 * header (not a browser) falls through to the CSRF cookie check.
 */
function sameOriginForm(request: Request, baseUrl: string): boolean {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return false;
  if (origin === null || origin === baseUrl) return true;
  return origin === "null" && site === "same-origin";
}

/** POST /authorize/consent: check CSRF, then send the browser to FreeAgent. */
export async function consent(ctx: HttpContext, request: Request): Promise<Response> {
  if (!sameOriginForm(request, ctx.config.baseUrl)) return errorPage("Cross-site form submission refused.", 403);
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBody(request, OAUTH_BODY_LIMIT));
  } catch {
    return errorPage("The form was too large.", 413);
  }
  const id = form.get("id") ?? "";
  const csrf = form.get("csrf") ?? "";
  const cookieCsrf = parseCookies(request.headers.get("cookie")).get(cookieName("fam_csrf", ctx.secureCookies)) ?? "";
  if (csrf === "" || !timingSafeEqual(utf8(csrf), utf8(cookieCsrf))) {
    return errorPage("The form expired or came from another site. Start the connection again.", 403);
  }
  const state = randomId();
  const pending = await ctx.store.consentPendingAuth(await sha256(id), await sha256(csrf), await sha256(state));
  if (!pending) return errorPage("This request expired or was already used. Start the connection again.");
  const clearCsrf = cookie("fam_csrf", "", { maxAge: 0, sameSite: "Strict", secure: ctx.secureCookies, path: "/authorize" });
  if (form.get("decision") !== "approve") {
    await ctx.store.takePendingAuthByState(await sha256(state));
    await ctx.store.audit({ event: "consent_denied", ok: false });
    return redirectToClient(ctx, pending.redirectUri, { error: "access_denied", error_description: "The user denied access", state: pending.clientState }, { "Set-Cookie": clearCsrf });
  }
  const headers = new Headers({ Location: buildAuthorizeUrl(ctx.config.freeagent.environment, ctx.config.freeagent.clientId, `${ctx.config.baseUrl}/oauth/callback`, state), ...NO_STORE });
  headers.append("Set-Cookie", clearCsrf);
  headers.append("Set-Cookie", cookie("fam_state", state, { maxAge: 600, sameSite: "Lax", secure: ctx.secureCookies, path: "/oauth/callback" }));
  return new Response(null, { status: 302, headers });
}

/** GET /oauth/callback: FreeAgent returns here. Check the company, store the grant, issue a code. */
export async function freeAgentCallback(ctx: HttpContext, request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state") ?? "";
  const cookieState = parseCookies(request.headers.get("cookie")).get(cookieName("fam_state", ctx.secureCookies)) ?? "";
  if (state === "" || !timingSafeEqual(utf8(state), utf8(cookieState))) {
    return errorPage("This sign-in did not start in this browser. Start the connection again.", 403);
  }
  const pending = await ctx.store.takePendingAuthByState(await sha256(state));
  if (!pending) return errorPage("This sign-in expired or was already used. Start the connection again.");
  const clear = { "Set-Cookie": cookie("fam_state", "", { maxAge: 0, sameSite: "Lax", secure: ctx.secureCookies, path: "/oauth/callback" }) };
  const back = (params2: Record<string, string>) => redirectToClient(ctx, pending.redirectUri, { ...params2, state: pending.clientState }, clear);

  const code = params.get("code");
  if (params.has("error") || !code) return back({ error: "access_denied", error_description: "FreeAgent did not grant access" });

  const oauth = freeAgentOAuth(ctx);
  let tokens;
  try {
    tokens = await exchangeCode(oauth, code, `${ctx.config.baseUrl}/oauth/callback`);
  } catch {
    ctx.logger.warn("freeagent code exchange failed");
    return back({ error: "server_error", error_description: "FreeAgent token exchange failed" });
  }
  const accessToken = tokens.accessToken;
  const client = new FreeAgentClient({
    environment: ctx.config.freeagent.environment,
    timeoutMs: ctx.config.freeagent.timeoutMs,
    ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    tokens: {
      getAccessToken: () => Promise.resolve(accessToken),
      refreshAfterRejection: () => Promise.reject(new FreeAgentApiError("unauthorized", 401)),
    },
  });
  let companyId: string;
  try {
    companyId = (await assertAllowedCompany(client, ctx.config.freeagent.allowedCompanyId)).id;
  } catch (error) {
    // Tokens for another company are dropped here and never stored.
    if (error instanceof CompanyNotAllowedError) {
      await ctx.store.audit({ event: "company_rejected", ok: false, errorCode: "company_not_allowed" });
      return back({ error: "access_denied", error_description: "This server serves a different FreeAgent company" });
    }
    return back({ error: "server_error", error_description: "Could not confirm the FreeAgent company" });
  }

  const keys = await ctx.keys();
  const grantId = crypto.randomUUID();
  const ciphertext = await encryptGrantTokens(keys, grantId, companyId, tokens);
  await ctx.store.putGrant({ id: grantId, companyId, environment: ctx.config.freeagent.environment, ...ciphertext });
  const authCode = randomToken("code");
  await ctx.store.putAuthCode({
    codeHash: await hashToken(authCode),
    clientId: pending.clientId,
    redirectUri: pending.redirectUri,
    codeChallenge: pending.codeChallenge,
    resource: pending.resource,
    scope: pending.scope,
    grantId,
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
  });
  await ctx.store.audit({ event: "authorized", ok: true });
  return back({ code: authCode });
}

// ------------------------------------------------------------------ token

async function readForm(request: Request): Promise<URLSearchParams | Response> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return oauthError("invalid_request", "Use application/x-www-form-urlencoded");
  }
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBody(request, OAUTH_BODY_LIMIT));
  } catch {
    return oauthError("invalid_request", "Request body too large", 413);
  }
  for (const name of new Set(form.keys())) {
    if (form.getAll(name).length > 1) return oauthError("invalid_request", `${name} appears more than once`);
  }
  return form;
}

function tokenResponse(access: string, refresh: string, issued: IssuedTokens): Response {
  return json(
    {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.round((issued.accessExpiresAt.getTime() - Date.now()) / 1000)),
      refresh_token: refresh,
      scope: issued.scope,
    },
    200,
    NO_STORE,
  );
}

/** POST /token: authorization_code and refresh_token grants for public clients. */
export async function token(ctx: HttpContext, request: Request): Promise<Response> {
  const form = await readForm(request);
  if (form instanceof Response) return form;
  const clientId = form.get("client_id") ?? "";
  const client = clientId ? await ctx.store.getClient(clientId) : null;
  if (!client) return oauthError("invalid_client", "Unknown client", 401);
  if (!(await ctx.store.hitRateLimit(`token:${clientId}`, 60, 30))) {
    return oauthError("slow_down", "Too many token requests", 429, { "Retry-After": "60" });
  }
  const resource = form.get("resource");
  if (resource !== null && resource !== ctx.config.resource) return oauthError("invalid_target", "Unknown resource");

  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    if (!isTokenOfKind(code, "code")) return oauthError("invalid_grant", "Invalid authorization code");
    const taken = await ctx.store.takeAuthCode(await hashToken(code));
    if (taken.status === "reused") {
      await ctx.store.audit({ event: "code_reuse", ok: false, errorCode: "code_reuse" });
      return oauthError("invalid_grant", "Authorization code already used; tokens issued from it are revoked");
    }
    if (taken.status === "expired") {
      await ctx.store.deleteGrant(taken.grantId);
      return oauthError("invalid_grant", "Authorization code expired");
    }
    if (taken.status === "unknown") return oauthError("invalid_grant", "Invalid authorization code");
    const record = taken.code;
    const verifier = form.get("code_verifier") ?? "";
    const verifierOk = /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && timingSafeEqual(utf8(await pkceChallenge(verifier)), utf8(record.codeChallenge));
    const problem =
      record.clientId !== clientId ? "Code was issued to another client"
      : form.get("redirect_uri") !== record.redirectUri ? "redirect_uri does not match the authorization request"
      : resource !== null && resource !== record.resource ? "resource does not match the authorization request"
      : !verifierOk ? "PKCE verification failed"
      : null;
    if (problem !== null) {
      await ctx.store.deleteGrant(record.grantId);
      await ctx.store.audit({ event: "token_rejected", ok: false, errorCode: "code_binding" });
      return oauthError("invalid_grant", problem);
    }
    const access = randomToken("access");
    const refresh = randomToken("refresh");
    const familyId = crypto.randomUUID();
    const issued = await ctx.store.issueFamily({
      familyId,
      clientId,
      grantId: record.grantId,
      resource: record.resource,
      scope: record.scope,
      absoluteSeconds: FAMILY_ABSOLUTE_SECONDS,
      accessHash: await hashToken(access),
      refreshHash: await hashToken(refresh),
      accessTtlSeconds: ACCESS_TTL_SECONDS,
      refreshIdleSeconds: REFRESH_IDLE_SECONDS,
    });
    await ctx.store.audit({ familyId, event: "token_issued", ok: true });
    return tokenResponse(access, refresh, issued);
  }

  if (grantType === "refresh_token") {
    const presented = form.get("refresh_token") ?? "";
    if (!isTokenOfKind(presented, "refresh")) return oauthError("invalid_grant", "Invalid refresh token");
    const scope = form.get("scope");
    if (scope !== null && normaliseScope(scope) === null) return oauthError("invalid_scope", "Unknown scope");
    const access = randomToken("access");
    const refresh = randomToken("refresh");
    const result = await ctx.store.rotateRefreshToken(await hashToken(presented), clientId, {
      accessHash: await hashToken(access),
      refreshHash: await hashToken(refresh),
      accessTtlSeconds: ACCESS_TTL_SECONDS,
      refreshIdleSeconds: REFRESH_IDLE_SECONDS,
    });
    if (result.status === "reused") {
      await ctx.store.audit({ familyId: result.familyId, event: "refresh_reuse_detected", ok: false, errorCode: "reuse" });
      ctx.logger.warn("refresh token reuse detected; family revoked", { token_family_id: result.familyId });
      return oauthError("invalid_grant", "Refresh token already used; the session was revoked");
    }
    if (result.status === "invalid") return oauthError("invalid_grant", "Invalid or expired refresh token");
    await ctx.store.audit({ familyId: result.familyId, event: "token_refreshed", ok: true });
    return tokenResponse(access, refresh, result);
  }

  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

/** POST /revoke (RFC 7009). Answers 200 for unknown tokens. */
export async function revoke(ctx: HttpContext, request: Request): Promise<Response> {
  const form = await readForm(request);
  if (form instanceof Response) return form;
  const clientId = form.get("client_id") ?? "";
  const client = clientId ? await ctx.store.getClient(clientId) : null;
  if (!client) return oauthError("invalid_client", "Unknown client", 401);
  const presented = form.get("token") ?? "";
  if (isTokenOfKind(presented, "access") || isTokenOfKind(presented, "refresh")) {
    const familyId = await ctx.store.revokeByToken(await hashToken(presented), clientId);
    if (familyId) await ctx.store.audit({ familyId, event: "revoked", ok: true });
  }
  return new Response(null, { status: 200, headers: NO_STORE });
}

async function addressKey(request: Request): Promise<string> {
  return toBase64Url((await sha256(clientAddress(request))).slice(0, 12));
}
