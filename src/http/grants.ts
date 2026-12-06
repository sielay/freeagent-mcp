import type { KeyRing } from "../crypto/keyring.js";
import type { FreeAgentTokens } from "../freeagent/oauth.js";
import type { GrantCiphertext, GrantRecord } from "../store/types.js";

/** AAD binds each ciphertext to its record, its company, and its field. */
export function grantAad(grantId: string, companyId: string, field: "access" | "refresh"): string {
  return `${grantId}|${companyId}|${field}`;
}

export async function encryptGrantTokens(
  keys: KeyRing,
  grantId: string,
  companyId: string,
  tokens: FreeAgentTokens,
): Promise<GrantCiphertext> {
  const access = await keys.encrypt(tokens.accessToken, grantAad(grantId, companyId, "access"));
  const refresh = await keys.encrypt(tokens.refreshToken, grantAad(grantId, companyId, "refresh"));
  return {
    keyVersion: access.keyVersion,
    accessIv: access.iv,
    accessCt: access.ciphertext,
    refreshIv: refresh.iv,
    refreshCt: refresh.ciphertext,
    accessExpiresAt: new Date(tokens.accessExpiresAt),
  };
}

export async function decryptGrantTokens(keys: KeyRing, grant: GrantRecord): Promise<FreeAgentTokens> {
  const accessToken = await keys.decrypt(
    { keyVersion: grant.keyVersion, iv: grant.accessIv, ciphertext: grant.accessCt },
    grantAad(grant.id, grant.companyId, "access"),
  );
  const refreshToken = await keys.decrypt(
    { keyVersion: grant.keyVersion, iv: grant.refreshIv, ciphertext: grant.refreshCt },
    grantAad(grant.id, grant.companyId, "refresh"),
  );
  return { accessToken, refreshToken, accessExpiresAt: grant.accessExpiresAt.getTime() };
}
