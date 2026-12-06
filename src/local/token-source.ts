import type { AccessTokenSource } from "../freeagent/client.js";
import { refreshTokens, type FreeAgentOAuthOptions, type FreeAgentTokens } from "../freeagent/oauth.js";

/** Refresh when the access token has less than this left. */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface LocalTokenSourceOptions {
  oauth: FreeAgentOAuthOptions;
  initial: FreeAgentTokens;
  /** Persists refreshed tokens. Omit to keep them in memory only (env-token mode). */
  persist?: (tokens: FreeAgentTokens) => Promise<void>;
  now?: () => number;
}

/**
 * In-process token source for stdio. One refresh at a time: concurrent
 * callers share the same in-flight refresh.
 */
export class LocalTokenSource implements AccessTokenSource {
  #tokens: FreeAgentTokens;
  #inflight: Promise<FreeAgentTokens> | undefined;
  readonly #options: LocalTokenSourceOptions;
  readonly #now: () => number;

  constructor(options: LocalTokenSourceOptions) {
    this.#options = options;
    this.#tokens = options.initial;
    this.#now = options.now ?? Date.now;
  }

  async getAccessToken(): Promise<string> {
    if (this.#tokens.accessToken !== "" && this.#tokens.accessExpiresAt - this.#now() > REFRESH_MARGIN_MS) {
      return this.#tokens.accessToken;
    }
    return (await this.#refresh()).accessToken;
  }

  async refreshAfterRejection(staleToken: string): Promise<string> {
    if (this.#tokens.accessToken !== staleToken) return this.#tokens.accessToken;
    return (await this.#refresh()).accessToken;
  }

  #refresh(): Promise<FreeAgentTokens> {
    this.#inflight ??= (async () => {
      try {
        const next = await refreshTokens(this.#options.oauth, this.#tokens.refreshToken);
        this.#tokens = next;
        await this.#options.persist?.(next);
        return next;
      } finally {
        this.#inflight = undefined;
      }
    })();
    return this.#inflight;
  }
}
