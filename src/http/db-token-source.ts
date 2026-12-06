import type { KeyRing } from "../crypto/keyring.js";
import { FreeAgentApiError, type AccessTokenSource } from "../freeagent/client.js";
import { FreeAgentOAuthError, refreshTokens, type FreeAgentOAuthOptions } from "../freeagent/oauth.js";
import type { TokenStore } from "../store/types.js";
import { decryptGrantTokens, encryptGrantTokens } from "./grants.js";

export const REFRESH_MARGIN_MS = 5 * 60 * 1000;
export const LEASE_MS = 20_000;
const WAIT_MS = 10_000;
const POLL_MS = 200;

export interface DbTokenSourceOptions {
  store: TokenStore;
  keys: KeyRing;
  oauth: FreeAgentOAuthOptions;
  grantId: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * FreeAgent tokens for one grant, shared by every serverless instance.
 * A refresh runs under a database lease, so concurrent instances make one
 * FreeAgent refresh call; the others wait for the row to change.
 */
export class DbTokenSource implements AccessTokenSource {
  readonly #o: DbTokenSourceOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: DbTokenSourceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async getAccessToken(): Promise<string> {
    const grant = await this.#o.store.getGrant(this.#o.grantId);
    if (!grant) throw new FreeAgentApiError("unauthorized");
    if (grant.accessExpiresAt.getTime() - this.#now() > REFRESH_MARGIN_MS) {
      return (await decryptGrantTokens(this.#o.keys, grant)).accessToken;
    }
    return this.#refresh(grant.updatedAt);
  }

  async refreshAfterRejection(staleToken: string): Promise<string> {
    const grant = await this.#o.store.getGrant(this.#o.grantId);
    if (!grant) throw new FreeAgentApiError("unauthorized");
    const current = (await decryptGrantTokens(this.#o.keys, grant)).accessToken;
    if (current !== staleToken) return current;
    return this.#refresh(grant.updatedAt);
  }

  async #refresh(seenUpdatedAt: Date): Promise<string> {
    const { store, keys, grantId, oauth } = this.#o;
    const leaseId = crypto.randomUUID();
    const leased = await store.acquireRefreshLease(grantId, leaseId, LEASE_MS);
    if (leased) {
      // Another instance may have refreshed between our read and the lease.
      if (leased.updatedAt.getTime() !== seenUpdatedAt.getTime() && leased.accessExpiresAt.getTime() - this.#now() > REFRESH_MARGIN_MS) {
        await store.releaseRefreshLease(grantId, leaseId);
        return (await decryptGrantTokens(keys, leased)).accessToken;
      }
      try {
        const current = await decryptGrantTokens(keys, leased);
        const next = await refreshTokens(oauth, current.refreshToken);
        const ciphertext = await encryptGrantTokens(keys, grantId, leased.companyId, next);
        if (!(await store.completeRefresh(grantId, leaseId, ciphertext))) {
          // Lease expired mid-refresh; the token we hold is still the newest FreeAgent issued.
          throw new FreeAgentApiError("upstream");
        }
        return next.accessToken;
      } catch (error) {
        await store.releaseRefreshLease(grantId, leaseId);
        if (error instanceof FreeAgentOAuthError && error.code === "invalid_grant") {
          // FreeAgent revoked the authorisation: remove the grant so the client must reconnect.
          await store.deleteGrant(grantId);
        }
        throw error;
      }
    }
    // Someone else holds the lease: wait for the row to change.
    const deadline = this.#now() + WAIT_MS;
    while (this.#now() < deadline) {
      await this.#sleep(POLL_MS);
      const grant = await store.getGrant(grantId);
      if (!grant) throw new FreeAgentApiError("unauthorized");
      if (grant.updatedAt.getTime() !== seenUpdatedAt.getTime()) {
        return (await decryptGrantTokens(keys, grant)).accessToken;
      }
    }
    throw new FreeAgentApiError("timeout");
  }
}
