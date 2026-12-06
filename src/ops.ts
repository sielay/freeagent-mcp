import type { KeyRing } from "./crypto/keyring.js";
import { decryptGrantTokens, encryptGrantTokens } from "./http/grants.js";
import type { TokenStore } from "./store/types.js";

export interface RotateReport {
  rotated: number;
  alreadyCurrent: number;
  /** Rows that changed underneath (a refresh ran). Rerun to finish them. */
  conflicts: number;
}

/**
 * Re-encrypts every FreeAgent grant with the newest key, with a fresh IV per
 * value. Safe to rerun. A grant refreshed mid-run is skipped and counted, so
 * no write ever loses a newer token.
 */
export async function rotateGrantKeys(store: TokenStore, keys: KeyRing, batchSize = 100): Promise<RotateReport> {
  const report: RotateReport = { rotated: 0, alreadyCurrent: 0, conflicts: 0 };
  let after: string | null = null;
  for (;;) {
    const batch = await store.listGrants(after, batchSize);
    if (batch.length === 0) break;
    for (const grant of batch) {
      if (grant.keyVersion === keys.currentVersion) {
        report.alreadyCurrent += 1;
        continue;
      }
      const tokens = await decryptGrantTokens(keys, grant);
      const next = await encryptGrantTokens(keys, grant.id, grant.companyId, tokens);
      if (await store.replaceGrantCiphertext(grant.id, grant.updatedAt, next)) report.rotated += 1;
      else report.conflicts += 1;
    }
    after = batch[batch.length - 1]?.id ?? null;
  }
  return report;
}
