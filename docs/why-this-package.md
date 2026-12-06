# Why this package

This page compares `@sielay/freeagent-mcp` with
[WavingCatApps/freeagent-mcp-vercel](https://github.com/WavingCatApps/freeagent-mcp-vercel)
("upstream"), which also runs a FreeAgent MCP server on Vercel. Both are
useful. They make different trade-offs.

- Upstream facts refer to commit
  [`486ee9b`](https://github.com/WavingCatApps/freeagent-mcp-vercel/tree/486ee9b61ccec63c2d8a1a04989012d1999385da)
  of 2 December 2026. Later commits may change them.
- Facts about this package link to its code and tests. The full list of
  controls is in [SECURITY.md](../SECURITY.md).

[`oauth-jwt.ts`]: https://github.com/WavingCatApps/freeagent-mcp-vercel/blob/486ee9b61ccec63c2d8a1a04989012d1999385da/src/services/oauth-jwt.ts

## Summary

| Topic | Upstream | This package |
|---|---|---|
| Tools | About 170, read and write | 18, read-only |
| Where FreeAgent tokens live | Inside the MCP access and refresh tokens | Encrypted in Postgres, or in an encrypted local file |
| MCP token format | Signed JWTs, no server-side state | Random opaque tokens, hashed in Postgres |
| Revocation | Accepted, no effect | Deletes the connection and its FreeAgent tokens |
| Refresh token reuse | Not detected | Ends the connection |
| Company restriction | None | One company ID per install |
| Storage needed | None | Postgres for the remote server |

## Token design

**Upstream** keeps no server-side state. The MCP tokens carry everything:

- The access token JWT holds the FreeAgent access and refresh tokens.
  JWTs are signed, not encrypted, so anyone who holds the MCP token can
  decode the FreeAgent tokens from it.
  [`oauth-jwt.ts:351-363`][`oauth-jwt.ts`]
- Revocation returns success without changing anything. A code comment
  says so.
  [`oauth-jwt.ts:552-563`][`oauth-jwt.ts`]
- Refresh tokens are JWTs valid until they expire, with a 90-day fallback
  lifetime. With no record of use, the server cannot detect a replayed
  refresh token.
  [`oauth-jwt.ts:72`][`oauth-jwt.ts`]
- Signing pins HS256 (`:117`, `:361`, `:382`). Verification passes no
  `algorithms` option (`:123`, `:131`, `:419`, `:530`), so it relies on
  the defaults of `jsonwebtoken` 9.
  [`oauth-jwt.ts`][`oauth-jwt.ts`]
- Authorisation request and code JWTs check a `typ` claim (`:124`,
  `:132`), and refresh tokens check `type` (`:424`). Access token
  verification checks no type or audience.
  [`oauth-jwt.ts:528-537`][`oauth-jwt.ts`]

The benefit is that upstream needs no database.

**This package** issues random opaque tokens and keeps state in Postgres:

- FreeAgent tokens never leave the server. They are stored with AES-256-GCM
  and bound to their record and company.
  [Test](../test/http.flow.test.ts#L62),
  [test](../test/crypto.keyring.test.ts#L30)
- Revocation deletes the connection and its FreeAgent tokens.
  [Test](../test/http.security.test.ts#L228)
- Every refresh rotates the refresh token. Reusing an old one ends the
  connection. [Test](../test/http.security.test.ts#L190)
- Access tokens are checked for type and audience.
  [Test](../test/http.security.test.ts#L154),
  [test](../test/http.security.test.ts#L168)

The cost is a database, migrations, and an encryption key to manage.

## Sign-in flow

| Topic | Upstream | This package |
|---|---|---|
| Authorisation code | 10-minute signed JWT with no record of use ([`:39`, `:286-298`][`oauth-jwt.ts`]). A replay still fails at FreeAgent, which accepts each of its own codes once. | 60-second code in the database, single use. A second use revokes the tokens from the first. [Test](../test/http.security.test.ts#L123) |
| Unknown client after a cold start | Recreated as a placeholder with no redirect URIs ([`:150-170`][`oauth-jwt.ts`]) | Clients live in the database. Registration accepts only allowlisted redirect URIs. [Test](../test/http.security.test.ts#L50) |
| FreeAgent callback URL | Taken from the request's `Host` header when present ([`:203-206`][`oauth-jwt.ts`]) | Fixed by `PUBLIC_BASE_URL` |
| Company check | None found: no allowlist setting in `src/` or `api/` | Tokens for any other company are discarded. [Test](../test/http.security.test.ts#L254) |
| Consent page | None found | Consent page with CSRF protection. [Test](../test/http.security.test.ts#L267) |

## Tools

Upstream covers far more of FreeAgent. Its `src/tools/` folder has 33
source files and about 170 tool definitions. About half carry `readOnlyHint:
false`. They include invoices, estimates, credit notes, journals,
payroll, projects, timeslips, attachments, reconciliation, and sending
email.

This package has 18 read-only tools for reading the books: banking,
contacts, invoices, bills, expenses, categories, the main reports, and
VAT returns. [Test](../test/server.write-tools.test.ts#L21)

## When to use upstream instead

- You need write access: creating invoices, explaining transactions,
  uploading receipts, or sending email.
- You need FreeAgent areas this package does not cover, such as payroll,
  projects, timeslips, estimates, or journals.
- You do not want to run a database.
- You connect several companies to one deployment.
- You accept that a leaked MCP token exposes the FreeAgent tokens inside
  it, for example because only you use the server.

## When to use this package

- The server holds real company books, and you want leaked or replayed
  tokens to be contained and revocable.
- You want the server locked to one company.
- Read-only access is enough, or you prefer to add write access later
  behind explicit flags.
- You want a library: a Web-standard handler and an MCP server factory
  that you can host anywhere.
