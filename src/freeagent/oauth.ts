import { z } from "zod";
import { endpointsFor, USER_AGENT, type FreeAgentEnvironment } from "./endpoints.js";
import { fetchWithTimeout } from "./http.js";

/** FreeAgent token set. Refresh responses may rotate the refresh token, so callers always store the returned one. */
export interface FreeAgentTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  accessExpiresAt: number;
}

export interface FreeAgentOAuthOptions {
  environment: FreeAgentEnvironment;
  clientId: string;
  clientSecret: string;
  timeoutMs: number;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Error that never carries FreeAgent's response body or any credential. */
export class FreeAgentOAuthError extends Error {
  override name = "FreeAgentOAuthError";
  constructor(
    readonly code: "invalid_grant" | "rate_limited" | "timeout" | "upstream" | "bad_response",
    readonly status?: number,
  ) {
    super(`FreeAgent token endpoint failed: ${code}${status ? ` (HTTP ${status})` : ""}`);
  }
}

const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().int().positive().max(86400 * 7).default(3600),
});

export function buildAuthorizeUrl(
  environment: FreeAgentEnvironment,
  clientId: string,
  redirectUri: string,
  state: string,
): string {
  const url = new URL(endpointsFor(environment).authorizeUrl);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

async function tokenRequest(
  options: FreeAgentOAuthOptions,
  body: URLSearchParams,
  previousRefreshToken?: string,
): Promise<FreeAgentTokens> {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const basic = btoa(`${options.clientId}:${options.clientSecret}`);
  let response: Response;
  try {
    response = await fetchWithTimeout(
      doFetch,
      endpointsFor(options.environment).tokenUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
        body: body.toString(),
        redirect: "error",
      },
      options.timeoutMs,
    );
  } catch (error) {
    throw new FreeAgentOAuthError(isTimeout(error) ? "timeout" : "upstream");
  }
  if (response.status === 429) throw new FreeAgentOAuthError("rate_limited", 429);
  if (response.status === 400 || response.status === 401) {
    throw new FreeAgentOAuthError("invalid_grant", response.status);
  }
  if (!response.ok) throw new FreeAgentOAuthError("upstream", response.status);
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new FreeAgentOAuthError("bad_response", response.status);
  }
  const parsed = tokenResponse.safeParse(json);
  if (!parsed.success) throw new FreeAgentOAuthError("bad_response", response.status);
  const refreshToken = parsed.data.refresh_token ?? previousRefreshToken;
  if (!refreshToken) throw new FreeAgentOAuthError("bad_response", response.status);
  return {
    accessToken: parsed.data.access_token,
    refreshToken,
    accessExpiresAt: now() + parsed.data.expires_in * 1000,
  };
}

export function exchangeCode(
  options: FreeAgentOAuthOptions,
  code: string,
  redirectUri: string,
): Promise<FreeAgentTokens> {
  return tokenRequest(
    options,
    new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
  );
}

export function refreshTokens(
  options: FreeAgentOAuthOptions,
  refreshToken: string,
): Promise<FreeAgentTokens> {
  return tokenRequest(
    options,
    new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    refreshToken,
  );
}

export function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}
