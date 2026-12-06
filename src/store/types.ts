import type { FreeAgentEnvironment } from "../freeagent/endpoints.js";

/**
 * Storage for the HTTP deployment. Every method is one atomic statement, so
 * an adapter needs no interactive transactions (the Neon HTTP driver has none).
 * Hash arguments are SHA-256 digests of raw tokens.
 */

export interface ClientRecord {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
}

export interface PendingAuthorization {
  idHash: Uint8Array;
  csrfHash: Uint8Array;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  clientState: string | null;
  resource: string;
  scope: string;
  expiresAt: Date;
}

export interface GrantRecord {
  id: string;
  companyId: string;
  environment: FreeAgentEnvironment;
  keyVersion: string;
  accessIv: Uint8Array<ArrayBuffer>;
  accessCt: Uint8Array<ArrayBuffer>;
  refreshIv: Uint8Array<ArrayBuffer>;
  refreshCt: Uint8Array<ArrayBuffer>;
  accessExpiresAt: Date;
  updatedAt: Date;
}

export type GrantCiphertext = Pick<
  GrantRecord,
  "keyVersion" | "accessIv" | "accessCt" | "refreshIv" | "refreshCt" | "accessExpiresAt"
>;

export interface AuthCodeRecord {
  codeHash: Uint8Array;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  grantId: string;
  expiresAt: Date;
}

export interface IssueTokens {
  familyId: string;
  accessHash: Uint8Array;
  refreshHash: Uint8Array;
  accessTtlSeconds: number;
  refreshIdleSeconds: number;
}

export interface IssuedTokens {
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  scope: string;
}

export interface AccessTokenInfo {
  familyId: string;
  clientId: string;
  grantId: string;
  resource: string;
  scope: string;
  expiresAt: Date;
}

export type RotateResult =
  | ({ status: "ok"; familyId: string } & IssuedTokens)
  | { status: "reused"; familyId: string }
  | { status: "invalid" };

export type TakeCodeResult =
  | { status: "ok"; code: AuthCodeRecord }
  | { status: "expired"; grantId: string }
  | { status: "reused" }
  | { status: "unknown" };

export interface AuditEvent {
  familyId?: string | null;
  event: string;
  toolName?: string | null;
  ok: boolean;
  errorCode?: string | null;
}

export interface CleanupCounts {
  [table: string]: number;
}

export interface TokenStore {
  // clients
  putClient(client: ClientRecord, maxClients: number): Promise<boolean>;
  getClient(clientId: string): Promise<ClientRecord | null>;

  // authorization flow
  putPendingAuth(pending: PendingAuthorization): Promise<void>;
  /** Marks a pending authorization consented and binds the FreeAgent state. Returns it once. */
  consentPendingAuth(idHash: Uint8Array, csrfHash: Uint8Array, stateHash: Uint8Array): Promise<PendingAuthorization | null>;
  /** Returns the pending authorization for an unexpired, consented, unconsumed state, once. */
  takePendingAuthByState(stateHash: Uint8Array): Promise<PendingAuthorization | null>;
  putAuthCode(code: AuthCodeRecord): Promise<void>;
  /** Single use. A second use revokes anything issued from the code. */
  takeAuthCode(codeHash: Uint8Array): Promise<TakeCodeResult>;

  // FreeAgent grants
  putGrant(grant: Omit<GrantRecord, "updatedAt">): Promise<void>;
  getGrant(id: string): Promise<GrantRecord | null>;
  /** Returns the grant if this caller won the refresh lease, else null. */
  acquireRefreshLease(id: string, leaseId: string, leaseMs: number): Promise<GrantRecord | null>;
  /** Writes refreshed ciphertext only if `leaseId` still holds the lease. */
  completeRefresh(id: string, leaseId: string, next: GrantCiphertext): Promise<boolean>;
  releaseRefreshLease(id: string, leaseId: string): Promise<void>;
  /** Re-encrypts with a new key; `expectedUpdatedAt` guards against a concurrent refresh. */
  replaceGrantCiphertext(id: string, expectedUpdatedAt: Date, next: GrantCiphertext): Promise<boolean>;
  listGrants(afterId: string | null, limit: number): Promise<GrantRecord[]>;
  deleteGrant(id: string): Promise<void>;

  // MCP tokens
  /** Creates the family and its first access and refresh tokens. */
  issueFamily(input: IssueTokens & { clientId: string; grantId: string; resource: string; scope: string; absoluteSeconds: number }): Promise<IssuedTokens>;
  getAccessToken(accessHash: Uint8Array): Promise<AccessTokenInfo | null>;
  /** Rotates a refresh token. Reuse or a client mismatch revokes the whole family. */
  rotateRefreshToken(oldHash: Uint8Array, clientId: string, next: Omit<IssueTokens, "familyId">): Promise<RotateResult>;
  /** RFC 7009. Revokes the family the token belongs to, if `clientId` owns it. */
  revokeByToken(tokenHash: Uint8Array, clientId: string): Promise<string | null>;
  revokeFamily(familyId: string): Promise<void>;
  revokeAll(): Promise<number>;

  // operations
  /** Counts a hit in the current window. Returns false when over `max`. */
  hitRateLimit(key: string, windowSeconds: number, max: number): Promise<boolean>;
  audit(event: AuditEvent): Promise<void>;
  cleanup(auditRetentionDays: number): Promise<CleanupCounts>;
}
