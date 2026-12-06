import { endpointsFor, USER_AGENT, type FreeAgentEnvironment } from "./endpoints.js";
import { fetchWithTimeout } from "./http.js";
import { isTimeout } from "./oauth.js";

/**
 * Supplies FreeAgent access tokens. The HTTP deployment backs this with the
 * database grant and a refresh lease; stdio backs it with the local token file.
 */
export interface AccessTokenSource {
  getAccessToken(): Promise<string>;
  /** Called after FreeAgent rejects `staleToken` with 401. Returns a fresh token or throws. */
  refreshAfterRejection(staleToken: string): Promise<string>;
}

export type FreeAgentErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "timeout"
  | "bad_request"
  | "upstream"
  | "bad_response";

/** API error. Carries a status and a code only, never FreeAgent's response body. */
export class FreeAgentApiError extends Error {
  override name = "FreeAgentApiError";
  constructor(
    readonly code: FreeAgentErrorCode,
    readonly status?: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(`FreeAgent API error: ${code}${status ? ` (HTTP ${status})` : ""}`);
  }
}

export type Query = Record<string, string | number | boolean | undefined>;

export interface PageResult<T> {
  items: T[];
  hasMore: boolean;
  totalCount: number | undefined;
}

export interface FreeAgentClientOptions {
  environment: FreeAgentEnvironment;
  tokens: AccessTokenSource;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export const MAX_PER_PAGE = 100;

export class FreeAgentClient {
  readonly environment: FreeAgentEnvironment;
  readonly apiBase: string;
  readonly #origin: string;
  readonly #tokens: AccessTokenSource;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: FreeAgentClientOptions) {
    this.environment = options.environment;
    this.apiBase = endpointsFor(options.environment).apiBase;
    this.#origin = new URL(this.apiBase).origin;
    this.#tokens = options.tokens;
    this.#timeoutMs = options.timeoutMs ?? 15000;
    this.#fetch = options.fetch ?? fetch;
  }

  /** Full FreeAgent URL for a resource, as FreeAgent expects in filter parameters. */
  resourceUrl(collection: string, id: string): string {
    if (!/^[a-z_]+$/.test(collection) || !/^\d{1,20}$/.test(id)) {
      throw new FreeAgentApiError("bad_request");
    }
    return `${this.apiBase}/${collection}/${id}`;
  }

  async get(path: string, query: Query = {}): Promise<unknown> {
    const { body } = await this.#request(path, query);
    return body;
  }

  /** Fetches one page and reports whether more pages exist. */
  async getPage<T>(path: string, key: string, query: Query, page: number, perPage: number): Promise<PageResult<T>> {
    const { body, headers } = await this.#request(path, { ...query, page, per_page: perPage });
    const items = extractArray<T>(body, key);
    const totalRaw = headers.get("x-total-count");
    const totalCount = totalRaw !== null && /^\d+$/.test(totalRaw) ? Number(totalRaw) : undefined;
    // FreeAgent sometimes omits `Link: rel="next"` and sends only X-Total-Count.
    const hasMore =
      hasNextLink(headers.get("link")) ||
      (totalCount !== undefined ? page * perPage < totalCount : items.length === perPage);
    return { items, hasMore, totalCount };
  }

  #buildUrl(path: string, query: Query): URL {
    if (!/^\/[a-z0-9_/-]*$/i.test(path) || path.includes("..")) {
      throw new FreeAgentApiError("bad_request");
    }
    const url = new URL(this.apiBase + path);
    if (url.origin !== this.#origin || !url.pathname.startsWith("/v2/")) {
      throw new FreeAgentApiError("bad_request");
    }
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url;
  }

  async #request(path: string, query: Query): Promise<{ body: unknown; headers: Headers }> {
    const url = this.#buildUrl(path, query);
    let token = await this.#tokens.getAccessToken();
    let response = await this.#send(url, token);
    if (response.status === 401) {
      await response.body?.cancel();
      token = await this.#tokens.refreshAfterRejection(token);
      response = await this.#send(url, token);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw errorForStatus(response);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new FreeAgentApiError("bad_response", response.status);
    }
    return { body, headers: response.headers };
  }

  async #send(url: URL, token: string): Promise<Response> {
    try {
      return await fetchWithTimeout(
        this.#fetch,
        url.toString(),
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          redirect: "error",
        },
        this.#timeoutMs,
      );
    } catch (error) {
      throw new FreeAgentApiError(isTimeout(error) ? "timeout" : "upstream");
    }
  }
}

function errorForStatus(response: Response): FreeAgentApiError {
  const s = response.status;
  if (s === 401) return new FreeAgentApiError("unauthorized", s);
  if (s === 403) return new FreeAgentApiError("forbidden", s);
  if (s === 404) return new FreeAgentApiError("not_found", s);
  if (s === 429) {
    const raw = response.headers.get("retry-after");
    const seconds = raw !== null && /^\d{1,5}$/.test(raw) ? Number(raw) : undefined;
    return new FreeAgentApiError("rate_limited", s, seconds);
  }
  if (s === 400 || s === 422) return new FreeAgentApiError("bad_request", s);
  return new FreeAgentApiError("upstream", s);
}

function hasNextLink(link: string | null): boolean {
  if (!link) return false;
  return link.split(",").some((part) => /;\s*rel\s*=\s*["']?next["']?/i.test(part));
}

function extractArray<T>(body: unknown, key: string): T[] {
  if (body && typeof body === "object" && key in body) {
    const value = (body as Record<string, unknown>)[key];
    if (Array.isArray(value)) return value as T[];
  }
  throw new FreeAgentApiError("bad_response");
}
