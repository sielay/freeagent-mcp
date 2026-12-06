# FreeAgent MCP server: plan

Status: draft for review. No code is written until you approve this plan.

## 1. Research findings that shape the design

Each finding names its source. Items marked **unverified** need a check
before the code relies on them.

### MCP specification

- The latest revision is **2026-07-28**
  ([authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization),
  [Streamable HTTP](https://modelcontextprotocol.io/specification/latest/basic/transports/streamable-http)).
- Servers must publish RFC 9728 protected resource metadata and return
  `401` with `WWW-Authenticate: Bearer resource_metadata="…"`.
- Clients send the RFC 8707 `resource` parameter. Servers must accept
  only tokens issued for themselves. Token passthrough is forbidden.
- PKCE: clients must use `S256`. The server must advertise
  `code_challenge_methods_supported`.
- Client registration: Client ID Metadata Documents (CIMD) are
  recommended. Dynamic client registration (DCR) is **deprecated as of
  2026-07-28** but still allowed.
- RFC 9207: the authorization response carries `iss`, and clients check it.
- Streamable HTTP 2026-07-28 removes sessions and the GET stream. A
  server answers GET and DELETE with `405`, ignores `Mcp-Session-Id`, and
  rejects a present but invalid `Origin` header with `403`.

### Claude connectors

Source: [claude.com/docs/connectors/building/authentication](https://claude.com/docs/connectors/building/authentication)
and [support article 11175166](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp).

- Callback for claude.ai, Desktop, mobile, and Cowork:
  **`https://claude.ai/api/mcp/auth_callback`** (verified, quoted in both
  pages). `https://claude.com/api/mcp/auth_callback` appears in neither
  page, so it is **not** a default.
- Claude Code uses a loopback redirect on a random port, such as
  `http://localhost:3118/callback`, and expects the server to ignore the
  port. That conflicts with exact redirect URI matching (see decision D2).
- Claude supports DCR and CIMD. It picks CIMD only when the server
  advertises `client_id_metadata_document_supported: true` and `none` in
  `token_endpoint_auth_methods_supported`. Otherwise it uses DCR.
- Claude follows the 2025-03-26, 2025-06-18, and 2025-11-25 authorization
  specifications. It does not yet state support for 2026-07-28.
- Claude sends PKCE S256 on every request, needs a real `401` (not a `200`
  with a header), uses only the first `authorization_servers` entry, and
  requests `offline_access` only if `scopes_supported` lists it.
- Timeouts: 10 seconds for discovery, registration, and token; 30 seconds
  for refresh. Anthropic's outbound range is `160.79.104.0/21`.

### FreeAgent API

Source: [dev.freeagent.com/docs](https://dev.freeagent.com/docs).

| Item | Value |
|---|---|
| Authorize | `https://api.freeagent.com/v2/approve_app` (sandbox: `api.sandbox.freeagent.com`) |
| Token | `https://api.freeagent.com/v2/token_endpoint`, HTTP Basic client auth |
| Scopes | None. Access equals the approving user's FreeAgent permission level. |
| Access token | 1 hour |
| Refresh token | About 20 years (`refresh_token_expires_in: 631151957`). Rotation on use: **unverified**. |
| Token revocation endpoint | Not documented (**unverified**). Emergency cut-off is "remove app" in FreeAgent settings. |
| Rate limits | 120 requests per minute, 3,600 per hour, 15 token refreshes per minute, per user. `429` with `Retry-After`. |
| Pagination | `page`, `per_page` (max 100), `Link` header, `X-Total-Count` |
| User-Agent | Required |
| Company identity | `GET /v2/company` returns `url`, `id`, `subdomain`. The documented `url` is the fixed string `https://api.freeagent.com/v2/company` for every company, so it cannot identify one. The allowlist uses `id` plus the environment. |

Access levels matter: profit and loss, balance sheet, trial balance, and
VAT returns need the "Tax, Accounting and Users" level. A leaked FreeAgent
token therefore carries near-full write power, whatever our tools allow.

### Package names

| Name | npm status |
|---|---|
| `freeagent-mcp` | Free |
| `@sielay/freeagent-mcp` | Free |
| `freeagent-secure-mcp` | Free |
| `freeagent-mcp-server` | **Taken** (the upstream reference) |

Recommendation: **`@sielay/freeagent-mcp`**. The scope tells readers the
package is unofficial, which matters because "FreeAgent" is a trade mark.
`npx @sielay/freeagent-mcp` works for the stdio bin.

### Upstream reference, pinned

`WavingCatApps/freeagent-mcp-vercel` at commit
`486ee9b61ccec63c2d8a1a04989012d1999385da` (2 December 2026). Used for
FreeAgent API knowledge only. Facts recorded now for the final comparison:

- FreeAgent access and refresh tokens sit in the signed (not encrypted)
  access-token JWT: `src/services/oauth-jwt.ts:351-363`.
- Revocation is a no-op: `src/services/oauth-jwt.ts:552-563`.
- `jwt.verify` is called without an `algorithms` option:
  `src/services/oauth-jwt.ts:123,131,419,530`. Signing pins HS256 (`:117,361`).
- Access-token verification checks no token type: `src/services/oauth-jwt.ts:528-537`.
- Your brief says "no token-type checks". That is only partly true:
  upstream checks `typ` on auth requests and codes (`:124,132`) and `type`
  on refresh tokens (`:424`). The comparison will say so.
- Unknown client IDs get a placeholder with empty redirect URIs after a
  cold start: `src/services/oauth-jwt.ts:150-170`.
- The FreeAgent callback base comes from the request `Host` header:
  `src/services/oauth-jwt.ts:203-206`.
- No company allowlist (no match for "ALLOWED" or "allowlist" in `src/` or `api/`).
- 52 tool files in `src/tools/`; exact tool count to be measured for the table.

## 2. Architecture

```mermaid
flowchart LR
  subgraph clients[MCP clients]
    CW[Claude web, desktop, mobile]
    CC[Claude Code]
  end
  subgraph pkg[Package]
    core[core: createFreeAgentServer<br/>tools + FreeAgent client]
    http[http: createHttpHandler<br/>OAuth AS + MCP endpoint]
    stdio[bin: stdio + login + CLI]
    store[TokenStore interface]
    pg[PostgresTokenStore]
    file[EncryptedFileStore]
  end
  CW -- HTTPS, opaque bearer --> http
  CC -- stdio --> stdio
  http --> core
  stdio --> core
  http --> store
  stdio --> store
  store --- pg
  store --- file
  pg --> DB[(Neon Postgres, London)]
  core -- HTTPS, timeouts --> FA[FreeAgent API]
```

### Modules

| Path | Purpose | Platform imports |
|---|---|---|
| `src/core/` | `createFreeAgentServer(options)`, tool registry, FreeAgent client, formatters | None (Web `fetch` only) |
| `src/crypto/` | AES-256-GCM via WebCrypto, key ring, token generation and hashing | None (`crypto.subtle`) |
| `src/auth/` | OAuth authorization server logic, independent of HTTP framework | None |
| `src/http/` | `createHttpHandler(options)`: `(req: Request) => Promise<Response>` | None |
| `src/store/` | `TokenStore` interface, Postgres adapter, file adapter | Adapter-only |
| `src/config/` | Env parsing with zod; fail closed | None |
| `src/bin/` | stdio server, `login`, `rotate-keys`, `revoke-all`, `migrate`, `cleanup` | `node:` modules |

Runtime dependencies, three only: `@modelcontextprotocol/sdk`, `zod`,
`@neondatabase/serverless`. No Express, no JWT library, no Axios.

- The MCP endpoint uses the SDK's Web-standard Streamable HTTP transport in
  stateless mode, one server instance per request.
- The OAuth endpoints are written by hand. The SDK's auth router depends on
  Express, which breaks the "no framework" rule and the Cloudflare target.
- All crypto uses WebCrypto, so the same code runs on Node 22+, Vercel,
  and Cloudflare Workers.

### `TokenStore` interface (kept small)

```ts
interface TokenStore {
  // clients
  putClient(c: ClientRecord): Promise<void>;
  getClient(clientId: string): Promise<ClientRecord | null>;
  // authorization flow
  putPendingAuth(p: PendingAuth): Promise<void>;
  takePendingAuth(idHash: string, now: Date): Promise<PendingAuth | null>;   // atomic consume
  putAuthCode(c: AuthCodeRecord): Promise<void>;
  takeAuthCode(codeHash: string, now: Date): Promise<AuthCodeRecord | null>; // atomic consume
  // FreeAgent grants
  putGrant(g: GrantRecord): Promise<void>;
  getGrant(id: string): Promise<GrantRecord | null>;
  acquireRefreshLease(id: string, ms: number): Promise<GrantRecord | null>;
  updateGrantTokens(id: string, enc: EncryptedTokens, leaseToken: string): Promise<boolean>;
  deleteGrant(id: string): Promise<void>;
  // MCP tokens
  createFamily(f: FamilyRecord): Promise<void>;
  putAccessToken(t: AccessTokenRecord): Promise<void>;
  getAccessToken(hash: string): Promise<AccessTokenWithFamily | null>;
  rotateRefreshToken(oldHash: string, next: RefreshTokenRecord, at: AccessTokenRecord, now: Date):
    Promise<RotateResult>; // ok | reused (family revoked) | expired | unknown
  revokeFamily(familyId: string, reason: string): Promise<void>;
  revokeByToken(hash: string): Promise<void>;
  revokeAll(reason: string): Promise<number>;
  // operations
  hitRateLimit(key: string, windowMs: number, max: number): Promise<boolean>;
  audit(e: AuditEvent): Promise<void>;
  cleanup(now: Date, auditRetentionDays: number): Promise<CleanupCounts>;
  // key rotation
  listGrantCiphertexts(afterId: string | null, limit: number): Promise<GrantRecord[]>;
}
```

The Postgres adapter takes a tiny `Sql` function, not a driver. Factories:
`neonSql(url)` (default, Neon HTTP driver) and `pgSql(pool)` (tests, self
hosting). This lets CI run the same adapter against a stock Postgres
service container. `pg` is a dev dependency only.

### Concurrent FreeAgent refresh: lease, not `SELECT … FOR UPDATE`

The Neon HTTP driver cannot hold a transaction open across a FreeAgent
call. A row lease gives the same guarantee with one atomic statement:

```sql
UPDATE freeagent_grants
   SET refresh_lease_id = $2, refresh_lease_until = now() + interval '20 seconds'
 WHERE id = $1 AND (refresh_lease_until IS NULL OR refresh_lease_until < now())
RETURNING *;
```

- The winner refreshes, then writes new tokens only if it still holds the
  lease (`WHERE refresh_lease_id = $2`).
- A loser polls the row (up to 10 seconds) for a fresh access token.
- Refresh starts when the access token has under 5 minutes left.

## 3. Database schema

Migrations are plain SQL files in `migrations/`, applied by the `migrate`
CLI and tracked in `schema_migrations`. All `*_hash` columns are
SHA-256 of the raw token, stored as `bytea`.

```sql
CREATE TABLE oauth_clients (
  client_id      text PRIMARY KEY,            -- random, public
  client_name    text,
  redirect_uris  text[] NOT NULL,             -- each one on the allowlist
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pending_authorizations (         -- /authorize → FreeAgent → /oauth/callback
  id_hash        bytea PRIMARY KEY,           -- hash of our state sent to FreeAgent
  client_id      text NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,               -- S256 only
  client_state   text,
  resource       text NOT NULL,
  scope          text NOT NULL,
  expires_at     timestamptz NOT NULL,        -- 10 minutes
  consumed_at    timestamptz
);

CREATE TABLE freeagent_grants (
  id                  uuid PRIMARY KEY,
  company_id         text NOT NULL,          -- AAD part 2
  environment         text NOT NULL CHECK (environment IN ('sandbox','production')),
  key_version         text NOT NULL,
  access_iv           bytea NOT NULL,
  access_ct           bytea NOT NULL,         -- AAD: id|company_id|access
  refresh_iv          bytea NOT NULL,
  refresh_ct          bytea NOT NULL,         -- AAD: id|company_id|refresh
  access_expires_at   timestamptz NOT NULL,
  refresh_lease_id    uuid,
  refresh_lease_until timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_codes (
  code_hash      bytea PRIMARY KEY,
  client_id      text NOT NULL,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  resource       text NOT NULL,
  scope          text NOT NULL,
  grant_id       uuid NOT NULL REFERENCES freeagent_grants ON DELETE CASCADE,
  expires_at     timestamptz NOT NULL,        -- 60 seconds
  used_at        timestamptz
);

CREATE TABLE token_families (
  id                  uuid PRIMARY KEY,
  client_id           text NOT NULL,
  grant_id            uuid NOT NULL REFERENCES freeagent_grants ON DELETE CASCADE,
  resource            text NOT NULL,          -- audience
  scope               text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  absolute_expires_at timestamptz NOT NULL,   -- 90 days
  revoked_at          timestamptz,
  revoked_reason      text
);

CREATE TABLE access_tokens (
  token_hash  bytea PRIMARY KEY,
  family_id   uuid NOT NULL REFERENCES token_families ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,           -- 1 hour
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE refresh_tokens (
  token_hash  bytea PRIMARY KEY,
  family_id   uuid NOT NULL REFERENCES token_families ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,           -- min(now + 30 days, family absolute)
  used_at     timestamptz,                    -- set once; second use = reuse
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rate_limits (
  key          text NOT NULL,                 -- 'family:<id>' or 'ip:<hash>'
  window_start timestamptz NOT NULL,
  count        integer NOT NULL,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  family_id  uuid,
  event      text NOT NULL,                   -- tool_call, token_issued, token_refreshed,
                                              -- reuse_detected, revoked, company_rejected, …
  tool_name  text,
  ok         boolean NOT NULL,
  error_code text                             -- enum-like, never a message from FreeAgent
);
```

Design rules the schema enforces:

- **Token type confusion is impossible by construction.** Access, refresh,
  and code hashes live in separate tables. Raw tokens also carry a prefix
  (`fam_at_`, `fam_rt_`, `fam_ac_`) so the server rejects a wrong-type
  token before any lookup, and secret scanners can spot leaks.
- **Atomic single use.** `takeAuthCode` is
  `UPDATE … SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING *`.
  A second use of a code revokes any family issued from it (RFC 6749 §4.1.2).
- **Reuse detection.** `rotateRefreshToken` runs in one statement batch: mark
  old used where `used_at IS NULL`; if zero rows and the row exists, revoke
  the whole family and report `reused`.
- **AAD includes the field name** (`access` or `refresh`) beyond your
  required id and company. This stops an attacker with DB write access
  swapping the two ciphertexts.

## 4. Authorization sequences

### 4.1 Connecting Claude (first time)

```mermaid
sequenceDiagram
  autonumber
  participant C as Claude
  participant S as This server
  participant DB as Postgres
  participant U as User's browser
  participant FA as FreeAgent

  C->>S: POST /mcp (no token)
  S-->>C: 401 WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource"
  C->>S: GET /.well-known/oauth-protected-resource
  C->>S: GET /.well-known/oauth-authorization-server
  C->>S: POST /register {redirect_uris}
  S->>S: every redirect_uri on ALLOWED_REDIRECT_URIS?
  S->>DB: insert oauth_clients
  S-->>C: 201 {client_id}
  C->>U: open /authorize?client_id&redirect_uri&code_challenge(S256)&state&resource
  U->>S: GET /authorize
  S->>S: exact redirect_uri match, S256 only, resource == this server
  S-->>U: consent page (client name, redirect host, CSRF cookie)
  U->>S: POST /authorize/consent (CSRF token)
  S->>DB: insert pending_authorizations (10 min)
  S-->>U: 302 FreeAgent approve_app?state=<opaque>
  U->>FA: log in and approve
  FA-->>U: 302 /oauth/callback?code&state
  U->>S: GET /oauth/callback
  S->>DB: take pending authorization (atomic)
  S->>FA: POST token_endpoint (Basic auth, 10 s timeout)
  S->>FA: GET /v2/company
  alt company id != ALLOWED_FREEAGENT_COMPANY_ID
    S->>S: discard tokens, never stored
    S->>DB: audit company_rejected
    S-->>U: 302 redirect_uri?error=access_denied&iss
  else allowed
    S->>DB: insert freeagent_grants (encrypted)
    S->>DB: insert auth_codes (60 s)
    S-->>U: 302 redirect_uri?code&state&iss
  end
  U->>C: code
  C->>S: POST /token grant_type=authorization_code, code_verifier, resource
  S->>DB: take code (atomic), check client_id, redirect_uri, PKCE, resource
  S->>DB: insert token_families, access_tokens, refresh_tokens
  S-->>C: 200 {access_token, refresh_token, expires_in: 3600} Cache-Control: no-store
```

The consent page exists because the server uses one FreeAgent client for
all MCP clients. Without it, a malicious registered client could ride an
existing FreeAgent session (the confused-deputy problem in the MCP
security guidance).

### 4.2 Tool call with a FreeAgent refresh

```mermaid
sequenceDiagram
  autonumber
  participant C as Claude
  participant S as This server
  participant DB as Postgres
  participant FA as FreeAgent

  C->>S: POST /mcp Authorization: Bearer fam_at_…
  S->>S: prefix check, body size check, Origin check
  S->>DB: lookup sha256(token) in access_tokens join token_families
  S->>S: not expired, family not revoked, audience == this resource
  S->>DB: rate limit hit for family
  S->>DB: get grant, decrypt access token
  opt access token expires within 5 minutes
    S->>DB: acquire refresh lease
    alt lease won
      S->>FA: refresh (Basic auth, 10 s timeout)
      S->>DB: write new encrypted tokens if lease still held
    else lease held elsewhere
      S->>DB: poll until updated_at changes (max 10 s)
    end
  end
  S->>FA: GET resource (15 s timeout)
  S->>DB: audit tool_call ok/fail (no data)
  S-->>C: compact result
```

### 4.3 Refresh token rotation and reuse

```mermaid
sequenceDiagram
  autonumber
  participant C as Legit client
  participant A as Attacker
  participant S as This server
  participant DB as Postgres

  C->>S: POST /token grant_type=refresh_token (RT1)
  S->>DB: mark RT1 used, insert RT2 + new AT
  S-->>C: AT2, RT2
  A->>S: POST /token refresh_token=RT1 (stolen copy)
  S->>DB: RT1 already used → revoke whole family
  S->>DB: audit reuse_detected
  S-->>A: 400 invalid_grant
  C->>S: POST /mcp with AT2
  S-->>C: 401 (family revoked), user must reconnect
```

### 4.4 Local stdio

```mermaid
sequenceDiagram
  autonumber
  participant U as You
  participant B as npx … login
  participant FA as FreeAgent
  participant F as ~/.config/…/tokens.enc

  U->>B: npx @sielay/freeagent-mcp login
  B->>B: listen on 127.0.0.1:FREEAGENT_LOCAL_PORT
  B->>U: open approve_app URL
  U->>FA: approve
  FA-->>B: code on /callback
  B->>FA: exchange, GET /v2/company, check allowlist
  B->>F: write AES-256-GCM file, mode 0600
  Note over B,F: Claude Code then runs `npx … stdio`, which reads F
```

- Tokens can also come from `FREEAGENT_ACCESS_TOKEN` and
  `FREEAGENT_REFRESH_TOKEN`; the company check still runs at start-up.
- The file adapter refuses to read a file that is group- or world-readable.
- You register `http://127.0.0.1:<port>/callback` in the FreeAgent
  developer dashboard as a second redirect URI for your app.

## 5. HTTP surface

| Method and path | Purpose | Limits |
|---|---|---|
| `POST /mcp` | MCP Streamable HTTP, stateless | 256 KB body, auth required |
| `GET`, `DELETE /mcp` | `405` | |
| `GET /.well-known/oauth-protected-resource[/mcp]` | RFC 9728 | |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 | |
| `POST /register` | DCR, allowlisted redirect URIs, cap of 50 clients | 16 KB |
| `GET /authorize`, `POST /authorize/consent` | Consent page, CSP, CSRF | |
| `GET /oauth/callback` | FreeAgent redirect | |
| `POST /token` | Code and refresh grants, form-encoded | 16 KB |
| `POST /revoke` | RFC 7009; always `200` | 16 KB |
| `GET /api/cron/cleanup` | Vercel Cron, needs `CRON_SECRET` | |
| `GET /healthz` | `ok` only, no config echo | |

Metadata advertises: `code_challenge_methods_supported: ["S256"]`,
`token_endpoint_auth_methods_supported: ["none"]`,
`grant_types_supported: ["authorization_code","refresh_token"]`,
`scopes_supported: ["freeagent.read","offline_access"]`,
`authorization_response_iss_parameter_supported: true`. It does **not**
advertise CIMD in v1 (see decision D1).

Every response carries: `Strict-Transport-Security: max-age=63072000; includeSubDomains`,
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
Token, registration, and authorize responses add `Cache-Control: no-store`.
The consent page adds `Content-Security-Policy: default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`.

## 6. Tools (v1, read-only)

Every tool: `annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }`,
strict zod input (`.strict()`), dates as `YYYY-MM-DD`, money kept as the
decimal strings FreeAgent returns (never floats).

| Tool | FreeAgent call | Inputs |
|---|---|---|
| `get_company` | `GET /company` | none |
| `list_bank_accounts` | `GET /bank_accounts` | `type?` (standard, credit card, PayPal) |
| `list_bank_transactions` | `GET /bank_transactions` | `bank_account_id`, `from?`, `to?`, `unexplained_only?`, `limit?`, `cursor?` |
| `get_bank_transaction` | `GET /bank_transactions/:id` | `id` (includes its explanations) |
| `list_bank_transaction_explanations` | `GET /bank_transaction_explanations` | `bank_account_id`, `from?`, `to?`, `limit?`, `cursor?` |
| `list_contacts` | `GET /contacts` | `view?`, `updated_since?`, `limit?`, `cursor?` |
| `get_contact` | `GET /contacts/:id` | `id` |
| `list_invoices` | `GET /invoices` | `view?`, `contact_id?`, `from?`, `to?`, `limit?`, `cursor?` |
| `get_invoice` | `GET /invoices/:id` | `id` (with line items) |
| `list_bills` | `GET /bills` | `view?`, `contact_id?`, `from?`, `to?`, `limit?`, `cursor?` |
| `get_bill` | `GET /bills/:id` | `id` |
| `list_expenses` | `GET /expenses` | `from?`, `to?`, `limit?`, `cursor?` |
| `list_categories` | `GET /categories` | `group?` |
| `get_profit_and_loss` | `GET /accounting/profit_and_loss/summary` | `from?`, `to?` (max 12 months) or `accounting_period?` |
| `get_balance_sheet` | `GET /accounting/balance_sheet` | `as_at?` |
| `get_trial_balance` | `GET /accounting/trial_balance/summary` | `from?`, `to?` |
| `list_vat_returns` | `GET /vat_returns` | `status?` (filtered locally) |
| `get_vat_return` | `GET /vat_returns/:period_ends_on` | `period_ends_on` |

18 tools. Inputs take bare IDs; the client builds FreeAgent URLs, so a
model can never point the server at an arbitrary URL.

### Output shape

- First line: a summary, such as `42 transactions, 2026-10-01 to 2026-10-31, in £12,410.00, out £9,882.15, 7 unexplained.`
- Then compact rows, one per item, pipe-separated, fixed columns.
- Last line: `next_cursor: …` when more exist.
- `limit` defaults to 50, max 200. The client fetches `per_page=100`
  pages until it fills the limit. The cursor is an opaque base64url of
  `{page, offset, filters hash}`.
- `invoices` has no documented date filter. `from` and `to` filter on
  `dated_on` locally after fetching, capped at 10 pages, and the summary
  says when the cap was hit.
- Errors: map `401` to "reconnect", `403` to "your FreeAgent user lacks
  access level X", `429` to "rate limited, retry after N s". Never echo
  FreeAgent's body.

### Write tools (later, not in v1)

- Registered only when `ENABLE_WRITE_TOOLS=true`.
- Each carries `readOnlyHint: false` and `destructiveHint` where it applies.
- Anything that emails a client or changes invoice state also needs
  `ENABLE_CLIENT_FACING_WRITES=true`.
- I ask you before adding any write tool.

## 7. Environment variables

The server validates all of these at start-up with zod and refuses to run
on any error, naming the variable but never printing its value.

| Variable | Required | Default | Notes |
|---|---|---|---|
| `PUBLIC_BASE_URL` | HTTP | — | `https://` only; your stable custom domain. Issuer and resource derive from it. |
| `FREEAGENT_CLIENT_ID` | yes | — | |
| `FREEAGENT_CLIENT_SECRET` | yes | — | |
| `FREEAGENT_ENV` | no | `sandbox` | `production` must be set explicitly |
| `ALLOWED_FREEAGENT_COMPANY_ID` | yes | — | Numeric FreeAgent company ID. `login --discover` prints it. Replaces the brief's company URL variable, because FreeAgent's company `url` is the same for every company. |
| `TOKEN_ENCRYPTION_KEYS` | yes | — | `v2:<base64 32 bytes>,v1:…`; first is newest; unique versions |
| `DATABASE_URL` | HTTP | — | Must include `sslmode=require` unless `localhost` |
| `ALLOWED_REDIRECT_URIS` | no | `https://claude.ai/api/mcp/auth_callback` | Comma list; `https://` or loopback only |
| `ENABLE_WRITE_TOOLS` | no | `false` | |
| `ENABLE_CLIENT_FACING_WRITES` | no | `false` | Ignored unless write tools are on |
| `AUDIT_RETENTION_DAYS` | no | `90` | 1 to 3650 |
| `RATE_LIMIT_PER_MINUTE` | no | `60` | Per token family; under FreeAgent's 120 |
| `CRON_SECRET` | Vercel | — | Vercel sends it as a bearer token |
| `FREEAGENT_TIMEOUT_MS` | no | `15000` | |
| `LOG_LEVEL` | no | `info` | |
| `FREEAGENT_LOCAL_PORT` | stdio login | `53682` | |
| `FREEAGENT_TOKEN_FILE` | stdio | `~/.config/freeagent-mcp/tokens.enc` | |

## 8. CLI

```sh
npx @sielay/freeagent-mcp            # stdio server (default)
npx @sielay/freeagent-mcp login      # local FreeAgent OAuth, writes encrypted file
npx @sielay/freeagent-mcp migrate    # apply SQL migrations
npx @sielay/freeagent-mcp rotate-keys  # re-encrypt every grant with the newest key
npx @sielay/freeagent-mcp revoke-all   # revoke every family and delete every grant
npx @sielay/freeagent-mcp cleanup      # purge expired rows and old audit entries
```

- `rotate-keys` works in batches of 100, re-encrypts with a fresh IV,
  reports counts, and is safe to rerun.
- `revoke-all` asks for `--yes`, then tells you to remove the app in
  FreeAgent settings too, because FreeAgent has no documented revoke
  endpoint.

## 9. Vercel example (`examples/vercel/`)

- One catch-all function `api/[[...path]].ts` exporting
  `createHttpHandler(...)` for `GET` and `POST`; `vercel.json` rewrites
  `/mcp`, `/.well-known/*`, `/authorize`, `/token`, `/register`,
  `/revoke`, `/oauth/callback` to it.
- `vercel.json`: `"regions": ["lhr1"]`, `maxDuration: 30`, a daily cron at
  03:00 UTC for `/api/cron/cleanup`, `fluid: true`.
- `migrations/`, `.env.example` with no values, and a "Deploy to Vercel"
  button that prompts for the required variables.
- README instructions for: Neon in `aws-eu-west-2` (London), Sensitive
  variables scoped to Production, sandbox credentials for Preview,
  Deployment Protection on Preview, Firewall rate-limit rules for
  `/token`, `/register`, `/authorize`, `/mcp`.

## 10. Logging and audit

- One JSON line per request: time, request id, route, status, duration,
  family id when known, tool name. Nothing else.
- A redactor sits in front of the logger and drops any key matching
  `token|secret|authorization|code|password|key|cookie`, and any string
  matching the token prefixes or `Bearer `.
- FreeAgent response bodies are never logged.
- Audit rows hold no data beyond the schema columns.

## 11. Threat model (draft)

| Threat | Controls | Residual risk |
|---|---|---|
| Leaked MCP access token | 1 h TTL; DB revocation; audience check; per-family rate limit; read-only tools | Read access to books for up to 1 h or until revoked |
| Leaked MCP refresh token | Rotation; reuse detection revokes family; 30-day idle, 90-day max | If the attacker refreshes first, the legit client's next refresh trips reuse detection and kills the family |
| Leaked database (read) | Only token hashes; FreeAgent tokens encrypted; key not in DB | None without the key |
| Leaked database (write) | AAD binds ciphertext to id, company, and field | Attacker can delete or revoke (denial of service) |
| Leaked encryption key alone | Useless without DB | Rotate with `rotate-keys` |
| Leaked key plus DB | Full FreeAgent access as the approving user | `revoke-all`, remove app in FreeAgent, rotate key and FreeAgent secret |
| Leaked FreeAgent client secret | Needs a victim's FreeAgent code too; redirect URI fixed in FreeAgent dashboard | Rotate in FreeAgent dashboard |
| Malicious MCP client | DCR redirect allowlist; exact redirect match; PKCE S256; consent page; client cap | A client registered with an allowlisted redirect cannot receive codes elsewhere |
| Wrong FreeAgent company | `/v2/company` check, tokens discarded before storage | |
| Compromised dependency | Three runtime deps; lockfile; `npm audit`; Renovate; Actions pinned by SHA; npm provenance | A compromised SDK or driver still runs with full privileges |
| Token type confusion | Separate tables and prefixes | |
| CSRF on consent | Double-submit token, `SameSite=Strict`, `form-action 'self'` | |
| Open redirect | Redirects only to stored, exact, allowlisted URIs | |

Out of scope: a compromised Vercel or Neon account, a compromised
FreeAgent account, a malicious approving user, and prompt injection
through FreeAgent data (read-only tools limit the damage).

## 12. Tests (vitest)

- FreeAgent: a mock built on `fetch` injection (no network), with fixtures
  for each endpoint, `429`, `401`, and slow responses.
- Postgres: a real `postgres:16` service container in CI; locally via
  Docker or `DATABASE_URL`.
- One named test per security rule, so the README can link to it:
  revocation; refresh rotation; refresh reuse revokes family; wrong
  company discards tokens; PKCE `plain` rejected; PKCE mismatch;
  redirect URI not allowlisted at register and at authorize; expired
  code; used code; access token used as refresh and the reverse; code
  used as access token; key rotation round-trip; decrypt with old key;
  AAD swap fails; concurrent refresh issues one FreeAgent call (20
  parallel callers); write tools absent by default; logs contain no
  token, header, or amount (captured-log assertion); fail closed on each
  bad env var; `GET /mcp` returns `405`; bad `Origin` returns `403`;
  oversize body returns `413`.
- Smoke test: `vercel build` then run `.vercel/output` functions via a
  small Node adapter, and drive the full OAuth flow against the mocked
  FreeAgent. `vercel dev` needs a linked project and login, which CI
  lacks.

## 13. Build order (matches your steps)

1. Core, stdio, and three tools (`get_company`, `list_bank_accounts`,
   `list_bank_transactions`), with the file store and `login`.
2. `TokenStore`, Postgres adapter, migrations, OAuth server, HTTP
   handler, Vercel example.
3. The remaining 15 tools.
4. Hardening: headers, limits, rate limits, logging redactor, cron,
   CLI commands, CI, Renovate.
5. Docs, SECURITY.md, then the comparison.

Each step ends with typecheck, lint, and tests passing, and a local
commit. Nothing is pushed or published until you say so.

## 14. Decisions for you

- **D1. Client registration: decided, DCR only in v1.** CIMD follows in
  v1.1 behind a client ID URL allowlist, once the claude.ai client ID URL
  is verified.
- **D6. Deployment model: decided, one deployment per company.** Each
  company self-hosts its own copy, locked by `ALLOWED_FREEAGENT_COMPANY_ID`.
  No hosted multi-tenant service. Records still carry `company_id`, so
  multi-tenancy stays possible later.
- **D2. Decided: Claude Code uses the stdio bin.** No loopback redirects over HTTP.
- **D3. Decided: package name `@sielay/freeagent-mcp`.**
- **D4. Decided: keep the consent page.**
- **D5. Decided: refresh lease** instead of `SELECT … FOR UPDATE`.
- **D7. Company allowlist uses the FreeAgent company ID**, not its URL (see section 1).
