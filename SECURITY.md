# Security

This server gives an AI model read access to a company's accounts. This
page describes what it protects, how, and what it does not cover.

## Report a vulnerability

Report vulnerabilities privately through
[GitHub security advisories](https://github.com/sielay/freeagent-mcp/security/advisories/new).
Do not open a public issue.

Include the version, the steps to reproduce, and the impact you expect.
You get a reply within 7 days. Fixes go to the latest minor version only.

## What the server protects

- The company's FreeAgent access and refresh tokens.
- The MCP tokens that Claude holds.
- The financial and personal data that the tools return.

## Controls

Each control links to the code that implements it and the test that
proves it. Paths are relative to the repository root.

### Tokens the server issues

| Control | Code | Test |
|---|---|---|
| Tokens are 32 random bytes, base64url, with a type prefix (`fam_at_`, `fam_rt_`, `fam_ac_`). | [src/crypto/tokens.ts:16-17](src/crypto/tokens.ts#L16-L17) | [token type confusion](test/http.security.test.ts#L154) |
| The database stores only the SHA-256 hash of each token. | [src/crypto/tokens.ts:33](src/crypto/tokens.ts#L33) | [stores FreeAgent tokens encrypted](test/http.flow.test.ts#L62) |
| Access tokens last 1 hour. | [src/http/context.ts:17](src/http/context.ts#L17) | [access token TTL](test/http.security.test.ts#L220) |
| Refresh tokens rotate on every use, expire after 30 idle days, and a connection ends after 90 days. | [src/http/context.ts:18-19](src/http/context.ts#L18-L19), [src/store/postgres.ts:224-243](src/store/postgres.ts#L224-L243) | [rotation](test/http.security.test.ts#L182), [expiry](test/http.security.test.ts#L208) |
| Reusing a refresh token, or presenting it from another client, ends the whole connection and deletes its FreeAgent tokens. | [src/store/postgres.ts:254-262](src/store/postgres.ts#L254-L262) | [reuse](test/http.security.test.ts#L190), [another client](test/http.security.test.ts#L201) |
| `/mcp` accepts only access tokens issued for this server's own resource URL. | [src/http/mcp.ts:31-35](src/http/mcp.ts#L31-L35) | [audience](test/http.security.test.ts#L168) |
| Revocation ([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)) deletes the connection and its FreeAgent tokens. | [src/http/oauth.ts:456](src/http/oauth.ts#L456) | [revocation](test/http.security.test.ts#L228), [another client cannot revoke](test/http.security.test.ts#L245) |

### Sign-in flow

| Control | Code | Test |
|---|---|---|
| PKCE with `S256` only. `plain` and missing challenges are refused. | [src/http/oauth.ts:185-186](src/http/oauth.ts#L185-L186) | [plain](test/http.security.test.ts#L85), [missing](test/http.security.test.ts#L94), [mismatch](test/http.security.test.ts#L101) |
| Authorisation codes last 60 seconds, live in the database, and work once. A second use revokes the tokens from the first. | [src/http/context.ts:20](src/http/context.ts#L20), [src/store/postgres.ts:88-111](src/store/postgres.ts#L88-L111) | [TTL](test/http.security.test.ts#L134), [used code](test/http.security.test.ts#L123), [expired code](test/http.security.test.ts#L114) |
| Clients may register only allowlisted redirect URIs. The default list holds Claude's callback alone. | [src/config/http.ts:127](src/config/http.ts#L127), [src/http/oauth.ts:103](src/http/oauth.ts#L103) | [registration refused](test/http.security.test.ts#L50) |
| Redirect URIs must match exactly. | [src/http/oauth.ts:176](src/http/oauth.ts#L176) | [authorize never redirects](test/http.security.test.ts#L56), [code bound to redirect](test/http.security.test.ts#L142) |
| A consent page with a CSRF token, `__Host-` cookies, and a strict content security policy. | [src/http/response.ts:89-118](src/http/response.ts#L89-L118) | [CSRF](test/http.security.test.ts#L267), [deny](test/http.security.test.ts#L309), [headers](test/http.security.test.ts#L357) |
| Consent accepts form posts only from its own page. It ends with a page that moves on by itself, so `form-action` stays `'self'` through FreeAgent's own redirects. | [src/http/oauth.ts:231](src/http/oauth.ts#L231), [src/http/response.ts:46](src/http/response.ts#L46) | [Origin: null](test/http.security.test.ts#L277), [continue page](test/http.security.test.ts#L292) |
| The FreeAgent callback must reach the same browser that started the sign-in. | [src/http/oauth.ts:276](src/http/oauth.ts#L276) | [callback binding](test/http.security.test.ts#L319) |
| After sign-in, the server checks the FreeAgent company ID and discards tokens for any other company. | [src/http/oauth.ts:307](src/http/oauth.ts#L307) | [wrong company](test/http.security.test.ts#L254) |

### FreeAgent tokens at rest

| Control | Code | Test |
|---|---|---|
| AES-256-GCM with a random 96-bit IV for each value. | [src/crypto/keyring.ts:73-76](src/crypto/keyring.ts#L73-L76) | [round-trip](test/crypto.keyring.test.ts#L8), [tampering](test/crypto.keyring.test.ts#L38) |
| The associated data binds each value to its record, company, and field, so ciphertext cannot be moved. | [src/http/grants.ts:6-7](src/http/grants.ts#L6-L7) | [AAD mismatch](test/crypto.keyring.test.ts#L30) |
| Versioned keys and a `rotate-keys` command that never overwrites a newer token. | [src/ops.ts:17-36](src/ops.ts#L17-L36) | [rotation](test/ops.test.ts#L22), [refreshed during the run](test/ops.test.ts#L42) |
| Concurrent instances refresh FreeAgent tokens once, under a database lease. | [src/http/db-token-source.ts:56-59](src/http/db-token-source.ts#L56-L59) | [20 parallel instances](test/http.refresh.test.ts#L24) |
| The local token file is encrypted, written with mode `600`, and refused if other users can read it. | [src/store/token-file.ts:69-89](src/store/token-file.ts#L69-L89) | [mode 0600](test/local.test.ts#L47), [readable file refused](test/local.test.ts#L55) |

### HTTP surface

| Control | Code | Test |
|---|---|---|
| `GET` and `DELETE` on `/mcp` return `405`. | [src/http/handler.ts:83](src/http/handler.ts#L83) | [405](test/http.security.test.ts#L326) |
| Browser origins outside `ALLOWED_ORIGINS` get `403`. | [src/http/mcp.ts:24](src/http/mcp.ts#L24) | [Origin](test/http.security.test.ts#L331) |
| Body limits: 256 KB on `/mcp`, 16 KB on OAuth routes. | [src/http/context.ts:22-23](src/http/context.ts#L22-L23) | [413](test/http.security.test.ts#L337) |
| Rate limits per connection on `/mcp` and per address on registration. | [src/http/mcp.ts:37](src/http/mcp.ts#L37), [src/http/oauth.ts:89](src/http/oauth.ts#L89) | [per connection](test/http.security.test.ts#L347), [registration](test/http.security.test.ts#L65) |
| HSTS, `nosniff`, `no-referrer`, and `no-store` on token responses. | [src/http/response.ts:6-29](src/http/response.ts#L6-L29) | [headers](test/http.security.test.ts#L357) |

### Configuration and operations

| Control | Code | Test |
|---|---|---|
| Sandbox unless `FREEAGENT_ENV=production`. | [src/config/http.ts:61](src/config/http.ts#L61) | [sandbox default](test/config.test.ts#L24) |
| Bad configuration stops the server. Errors name the variable, never its value. A remote database must use TLS. | [src/config/http.ts:115-124](src/config/http.ts#L115-L124) | [fail closed](test/http.security.test.ts#L376), [no echo](test/config.test.ts#L57) |
| A Postgres host other than Neon is reached over TLS. `sslmode=verify-full` verifies the certificate, with `DATABASE_CA_CERT` for roots Node does not trust. | [src/store/pg.ts:45](src/store/pg.ts#L45) | [TLS settings](test/store.pg.test.ts#L10), [bad certificate](test/store.pg.test.ts#L29) |
| Logs drop tokens, secrets, and authorisation headers. Tool calls log the tool name and outcome only. | [src/logging/logger.ts:21-40](src/logging/logger.ts#L21-L40) | [logs](test/logs.no-secrets.test.ts#L7), [full connection](test/http.refresh.test.ts#L74) |
| Every tool is read-only. Write tools would need `ENABLE_WRITE_TOOLS`, and tools that reach clients a second flag. | [src/core/server.ts:34-43](src/core/server.ts#L34-L43) | [read-only](test/server.write-tools.test.ts#L21), [flags](test/server.write-tools.test.ts#L39) |
| `revoke-all` ends every session and deletes every stored FreeAgent token. | [src/bin/cli.ts:127](src/bin/cli.ts#L127) | [revoke-all](test/ops.test.ts#L56) |
| The cleanup job needs `CRON_SECRET`. | [src/http/handler.ts:111](src/http/handler.ts#L111) | [cleanup](test/http.security.test.ts#L390) |

## Threat model

| Threat | Controls | What remains |
|---|---|---|
| Leaked MCP access token | 1-hour lifetime, audience check, rate limit, read-only tools, revocation | Read access for up to 1 hour or until revoked. |
| Leaked MCP refresh token | Rotation, reuse detection, 30-day idle and 90-day absolute limits | If the attacker refreshes first, the real client's next refresh ends the connection for both. |
| Database read | Token hashes only. FreeAgent tokens encrypted with a key held outside the database. | None without the key. |
| Database write | Associated data binds each ciphertext to its record. | The attacker can delete rows, which denies service. |
| Key and database together | None. | Full FreeAgent access as the user who signed in. Run the [emergency revoke](README.md#emergency-revoke). |
| Malicious MCP client | Redirect allowlist, exact match, PKCE, consent page, client cap | A client can only receive codes at an allowlisted URI. |
| Wrong FreeAgent company | Company ID check after sign-in | None. |
| Compromised dependency | Three runtime dependencies at exact versions, lockfile, `npm audit` in CI, Dependabot, actions pinned by commit, npm provenance | A compromised dependency runs with the server's full rights. |

## Out of scope

- A compromised Vercel, Neon, GitHub, or FreeAgent account.
- A malicious user who signs in with valid FreeAgent access.
- Prompt injection through text stored in FreeAgent, such as a contact
  name or an invoice comment. The tools are read-only, so injected text
  cannot change the books through this server, but it can mislead the
  model.
- Data that Claude keeps in its own conversation history.

## Known limits

- FreeAgent has no documented endpoint to revoke an app's tokens. After
  `revoke-all`, also remove the app's access in FreeAgent's settings.
- Refresh token reuse has no grace period. A client that retries a
  refresh after a network failure must reconnect.
- Automated tests use a simulated FreeAgent API. Version 0.1 has also run
  against FreeAgent production for one UK limited company, over stdio and
  as a claude.ai connector. Test it in the FreeAgent sandbox before you
  use production with your own books.
