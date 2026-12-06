import type { Row, Sql } from "./sql.js";
import type {
  AccessTokenInfo,
  AuditEvent,
  AuthCodeRecord,
  CleanupCounts,
  ClientRecord,
  GrantCiphertext,
  GrantRecord,
  IssueTokens,
  IssuedTokens,
  PendingAuthorization,
  RotateResult,
  TakeCodeResult,
  TokenStore,
} from "./types.js";

/**
 * Postgres TokenStore. Each method is a single statement, so it works over
 * the Neon HTTP driver. Revoking a family deletes its FreeAgent grant; the
 * foreign keys cascade to codes, families, and tokens.
 */
export class PostgresTokenStore implements TokenStore {
  constructor(private readonly sql: Sql) {}

  async putClient(client: ClientRecord, maxClients: number): Promise<boolean> {
    const rows = await this.sql.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
       SELECT $1, $2, $3 WHERE (SELECT count(*) FROM oauth_clients) < $4
       RETURNING client_id`,
      [client.clientId, client.clientName, client.redirectUris, maxClients],
    );
    return rows.length === 1;
  }

  async getClient(clientId: string): Promise<ClientRecord | null> {
    const [row] = await this.sql.query(
      "SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = $1",
      [clientId],
    );
    if (!row) return null;
    return {
      clientId: str(row["client_id"]),
      clientName: row["client_name"] === null ? null : str(row["client_name"]),
      redirectUris: (row["redirect_uris"] as unknown[]).map(str),
    };
  }

  async putPendingAuth(p: PendingAuthorization): Promise<void> {
    await this.sql.query(
      `INSERT INTO pending_authorizations
         (id_hash, csrf_hash, client_id, redirect_uri, code_challenge, client_state, resource, scope, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [p.idHash, p.csrfHash, p.clientId, p.redirectUri, p.codeChallenge, p.clientState, p.resource, p.scope, p.expiresAt],
    );
  }

  async consentPendingAuth(idHash: Uint8Array, csrfHash: Uint8Array, stateHash: Uint8Array): Promise<PendingAuthorization | null> {
    const [row] = await this.sql.query(
      `UPDATE pending_authorizations SET consented_at = now(), state_hash = $3
       WHERE id_hash = $1 AND csrf_hash = $2 AND consented_at IS NULL AND consumed_at IS NULL AND expires_at > now()
       RETURNING *`,
      [idHash, csrfHash, stateHash],
    );
    return row ? pendingFromRow(row) : null;
  }

  async takePendingAuthByState(stateHash: Uint8Array): Promise<PendingAuthorization | null> {
    const [row] = await this.sql.query(
      `UPDATE pending_authorizations SET consumed_at = now()
       WHERE state_hash = $1 AND consented_at IS NOT NULL AND consumed_at IS NULL AND expires_at > now()
       RETURNING *`,
      [stateHash],
    );
    return row ? pendingFromRow(row) : null;
  }

  async putAuthCode(c: AuthCodeRecord): Promise<void> {
    await this.sql.query(
      `INSERT INTO auth_codes (code_hash, client_id, redirect_uri, code_challenge, resource, scope, grant_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [c.codeHash, c.clientId, c.redirectUri, c.codeChallenge, c.resource, c.scope, c.grantId, c.expiresAt],
    );
  }

  async takeAuthCode(codeHash: Uint8Array): Promise<TakeCodeResult> {
    const [row] = await this.sql.query(
      `UPDATE auth_codes SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL
       RETURNING *, expires_at > now() AS fresh`,
      [codeHash],
    );
    if (row) {
      const code: AuthCodeRecord = {
        codeHash,
        clientId: str(row["client_id"]),
        redirectUri: str(row["redirect_uri"]),
        codeChallenge: str(row["code_challenge"]),
        resource: str(row["resource"]),
        scope: str(row["scope"]),
        grantId: str(row["grant_id"]),
        expiresAt: date(row["expires_at"]),
      };
      return row["fresh"] === true ? { status: "ok", code } : { status: "expired", grantId: code.grantId };
    }
    // Second use of a code: revoke everything issued from it (RFC 6749 section 4.1.2).
    const revoked = await this.sql.query(
      `DELETE FROM freeagent_grants WHERE id IN (SELECT grant_id FROM auth_codes WHERE code_hash = $1 AND used_at IS NOT NULL)
       RETURNING id`,
      [codeHash],
    );
    return revoked.length > 0 ? { status: "reused" } : { status: "unknown" };
  }

  async putGrant(g: Omit<GrantRecord, "updatedAt">): Promise<void> {
    await this.sql.query(
      `INSERT INTO freeagent_grants
         (id, company_id, environment, key_version, access_iv, access_ct, refresh_iv, refresh_ct, access_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [g.id, g.companyId, g.environment, g.keyVersion, g.accessIv, g.accessCt, g.refreshIv, g.refreshCt, g.accessExpiresAt],
    );
  }

  async getGrant(id: string): Promise<GrantRecord | null> {
    const [row] = await this.sql.query("SELECT * FROM freeagent_grants WHERE id = $1", [id]);
    return row ? grantFromRow(row) : null;
  }

  async acquireRefreshLease(id: string, leaseId: string, leaseMs: number): Promise<GrantRecord | null> {
    const [row] = await this.sql.query(
      `UPDATE freeagent_grants
         SET refresh_lease_id = $2, refresh_lease_until = now() + $3 * interval '1 millisecond'
       WHERE id = $1 AND (refresh_lease_until IS NULL OR refresh_lease_until < now())
       RETURNING *`,
      [id, leaseId, leaseMs],
    );
    return row ? grantFromRow(row) : null;
  }

  async completeRefresh(id: string, leaseId: string, n: GrantCiphertext): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE freeagent_grants
         SET key_version = $3, access_iv = $4, access_ct = $5, refresh_iv = $6, refresh_ct = $7,
             access_expires_at = $8, refresh_lease_id = NULL, refresh_lease_until = NULL, updated_at = clock_timestamp()
       WHERE id = $1 AND refresh_lease_id = $2
       RETURNING id`,
      [id, leaseId, n.keyVersion, n.accessIv, n.accessCt, n.refreshIv, n.refreshCt, n.accessExpiresAt],
    );
    return rows.length === 1;
  }

  async releaseRefreshLease(id: string, leaseId: string): Promise<void> {
    await this.sql.query(
      "UPDATE freeagent_grants SET refresh_lease_id = NULL, refresh_lease_until = NULL WHERE id = $1 AND refresh_lease_id = $2",
      [id, leaseId],
    );
  }

  async replaceGrantCiphertext(id: string, expectedUpdatedAt: Date, n: GrantCiphertext): Promise<boolean> {
    const rows = await this.sql.query(
      `UPDATE freeagent_grants
         SET key_version = $3, access_iv = $4, access_ct = $5, refresh_iv = $6, refresh_ct = $7, updated_at = clock_timestamp()
       WHERE id = $1 AND date_trunc('milliseconds', updated_at) = $2 AND (refresh_lease_until IS NULL OR refresh_lease_until < now())
       RETURNING id`,
      [id, expectedUpdatedAt, n.keyVersion, n.accessIv, n.accessCt, n.refreshIv, n.refreshCt],
    );
    return rows.length === 1;
  }

  async listGrants(afterId: string | null, limit: number): Promise<GrantRecord[]> {
    const rows = await this.sql.query(
      "SELECT * FROM freeagent_grants WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2",
      [afterId, limit],
    );
    return rows.map(grantFromRow);
  }

  async deleteGrant(id: string): Promise<void> {
    await this.sql.query("DELETE FROM freeagent_grants WHERE id = $1", [id]);
  }

  async issueFamily(input: IssueTokens & { clientId: string; grantId: string; resource: string; scope: string; absoluteSeconds: number }): Promise<IssuedTokens> {
    const [row] = await this.sql.query(
      `WITH fam AS (
         INSERT INTO token_families (id, client_id, grant_id, resource, scope, absolute_expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + $6 * interval '1 second')
         RETURNING id, absolute_expires_at, scope
       ), at AS (
         INSERT INTO access_tokens (token_hash, family_id, expires_at)
         SELECT $7, id, LEAST(now() + $9 * interval '1 second', absolute_expires_at) FROM fam
         RETURNING expires_at
       ), rt AS (
         INSERT INTO refresh_tokens (token_hash, family_id, expires_at)
         SELECT $8, id, LEAST(now() + $10 * interval '1 second', absolute_expires_at) FROM fam
         RETURNING expires_at
       )
       SELECT at.expires_at AS access_expires_at, rt.expires_at AS refresh_expires_at, fam.scope FROM fam, at, rt`,
      [
        input.familyId, input.clientId, input.grantId, input.resource, input.scope, input.absoluteSeconds,
        input.accessHash, input.refreshHash, input.accessTtlSeconds, input.refreshIdleSeconds,
      ],
    );
    if (!row) throw new Error("Token family insert returned no row");
    return { accessExpiresAt: date(row["access_expires_at"]), refreshExpiresAt: date(row["refresh_expires_at"]), scope: str(row["scope"]) };
  }

  async getAccessToken(accessHash: Uint8Array): Promise<AccessTokenInfo | null> {
    const [row] = await this.sql.query(
      `SELECT f.id AS family_id, f.client_id, f.grant_id, f.resource, f.scope, a.expires_at
       FROM access_tokens a JOIN token_families f ON f.id = a.family_id
       WHERE a.token_hash = $1 AND a.expires_at > now() AND f.absolute_expires_at > now()`,
      [accessHash],
    );
    if (!row) return null;
    return {
      familyId: str(row["family_id"]),
      clientId: str(row["client_id"]),
      grantId: str(row["grant_id"]),
      resource: str(row["resource"]),
      scope: str(row["scope"]),
      expiresAt: date(row["expires_at"]),
    };
  }

  async rotateRefreshToken(oldHash: Uint8Array, clientId: string, next: Omit<IssueTokens, "familyId">): Promise<RotateResult> {
    const [row] = await this.sql.query(
      `WITH old AS (
         UPDATE refresh_tokens r SET used_at = now()
         FROM token_families f
         WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.family_id = f.id AND f.client_id = $2
           AND r.expires_at > now() AND f.absolute_expires_at > now()
         RETURNING r.family_id, f.absolute_expires_at, f.scope
       ), at AS (
         INSERT INTO access_tokens (token_hash, family_id, expires_at)
         SELECT $3, family_id, LEAST(now() + $5 * interval '1 second', absolute_expires_at) FROM old
         RETURNING expires_at
       ), rt AS (
         INSERT INTO refresh_tokens (token_hash, family_id, expires_at)
         SELECT $4, family_id, LEAST(now() + $6 * interval '1 second', absolute_expires_at) FROM old
         RETURNING expires_at
       )
       SELECT old.family_id, old.scope, at.expires_at AS access_expires_at, rt.expires_at AS refresh_expires_at
       FROM old, at, rt`,
      [oldHash, clientId, next.accessHash, next.refreshHash, next.accessTtlSeconds, next.refreshIdleSeconds],
    );
    if (row) {
      return {
        status: "ok",
        familyId: str(row["family_id"]),
        scope: str(row["scope"]),
        accessExpiresAt: date(row["access_expires_at"]),
        refreshExpiresAt: date(row["refresh_expires_at"]),
      };
    }
    // Not rotated. A used token, or one presented by another client, means
    // theft: delete the grant, which revokes the whole family.
    const [revoked] = await this.sql.query(
      `DELETE FROM freeagent_grants g USING token_families f, refresh_tokens r
       WHERE r.token_hash = $1 AND r.family_id = f.id AND g.id = f.grant_id
         AND (r.used_at IS NOT NULL OR f.client_id <> $2)
       RETURNING f.id AS family_id`,
      [oldHash, clientId],
    );
    return revoked ? { status: "reused", familyId: str(revoked["family_id"]) } : { status: "invalid" };
  }

  async revokeByToken(tokenHash: Uint8Array, clientId: string): Promise<string | null> {
    const [row] = await this.sql.query(
      `DELETE FROM freeagent_grants g USING token_families f
       WHERE g.id = f.grant_id AND f.client_id = $2 AND f.id IN (
         SELECT family_id FROM access_tokens WHERE token_hash = $1
         UNION SELECT family_id FROM refresh_tokens WHERE token_hash = $1)
       RETURNING f.id AS family_id`,
      [tokenHash, clientId],
    );
    return row ? str(row["family_id"]) : null;
  }

  async revokeFamily(familyId: string): Promise<void> {
    await this.sql.query(
      "DELETE FROM freeagent_grants WHERE id IN (SELECT grant_id FROM token_families WHERE id = $1)",
      [familyId],
    );
  }

  async revokeAll(): Promise<number> {
    const rows = await this.sql.query("DELETE FROM freeagent_grants RETURNING id");
    await this.sql.query("DELETE FROM pending_authorizations");
    return rows.length;
  }

  async hitRateLimit(key: string, windowSeconds: number, max: number): Promise<boolean> {
    const [row] = await this.sql.query(
      `INSERT INTO rate_limits (key, window_start, count)
       VALUES ($1, date_bin($2 * interval '1 second', now(), timestamptz '2000-01-01'), 1)
       ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
       RETURNING count`,
      [key, windowSeconds],
    );
    return Number(row?.["count"] ?? 0) <= max;
  }

  async audit(e: AuditEvent): Promise<void> {
    await this.sql.query(
      "INSERT INTO audit_log (family_id, event, tool_name, ok, error_code) VALUES ($1, $2, $3, $4, $5)",
      [e.familyId ?? null, e.event, e.toolName ?? null, e.ok, e.errorCode ?? null],
    );
  }

  async cleanup(auditRetentionDays: number): Promise<CleanupCounts> {
    const run = async (name: string, text: string, params: unknown[] = []): Promise<[string, number]> => [
      name,
      (await this.sql.query(`${text} RETURNING 1`, params)).length,
    ];
    const results = [
      // Families past their absolute lifetime, or whose refresh tokens have all expired.
      await run(
        "expired_grants",
        `DELETE FROM freeagent_grants g USING token_families f
         WHERE f.grant_id = g.id AND (f.absolute_expires_at <= now()
           OR NOT EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.family_id = f.id AND r.expires_at > now()))`,
      ),
      // Grants never exchanged for tokens.
      await run(
        "orphan_grants",
        `DELETE FROM freeagent_grants g WHERE g.created_at < now() - interval '1 hour'
         AND NOT EXISTS (SELECT 1 FROM token_families f WHERE f.grant_id = g.id)`,
      ),
      await run("auth_codes", "DELETE FROM auth_codes WHERE expires_at < now() - interval '1 day'"),
      await run("pending_authorizations", "DELETE FROM pending_authorizations WHERE expires_at < now()"),
      await run("access_tokens", "DELETE FROM access_tokens WHERE expires_at < now()"),
      await run("refresh_tokens", "DELETE FROM refresh_tokens WHERE expires_at < now()"),
      await run("rate_limits", "DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'"),
      await run("audit_log", "DELETE FROM audit_log WHERE at < now() - $1 * interval '1 day'", [auditRetentionDays]),
    ];
    return Object.fromEntries(results);
  }
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  throw new Error("Unexpected column type");
}

function date(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string") return new Date(value);
  throw new Error("Unexpected timestamp type");
}

/** Accepts Buffer (pg) or `\x…` hex text (Neon HTTP). */
function bytes(value: unknown): Uint8Array<ArrayBuffer> {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (typeof value === "string" && value.startsWith("\\x")) {
    const hex = value.slice(2);
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  throw new Error("Unexpected bytea type");
}

function pendingFromRow(row: Row): PendingAuthorization {
  return {
    idHash: bytes(row["id_hash"]),
    csrfHash: bytes(row["csrf_hash"]),
    clientId: str(row["client_id"]),
    redirectUri: str(row["redirect_uri"]),
    codeChallenge: str(row["code_challenge"]),
    clientState: row["client_state"] === null ? null : str(row["client_state"]),
    resource: str(row["resource"]),
    scope: str(row["scope"]),
    expiresAt: date(row["expires_at"]),
  };
}

function grantFromRow(row: Row): GrantRecord {
  const environment = str(row["environment"]);
  if (environment !== "sandbox" && environment !== "production") throw new Error("Unexpected environment");
  return {
    id: str(row["id"]),
    companyId: str(row["company_id"]),
    environment,
    keyVersion: str(row["key_version"]),
    accessIv: bytes(row["access_iv"]),
    accessCt: bytes(row["access_ct"]),
    refreshIv: bytes(row["refresh_iv"]),
    refreshCt: bytes(row["refresh_ct"]),
    accessExpiresAt: date(row["access_expires_at"]),
    updatedAt: date(row["updated_at"]),
  };
}
