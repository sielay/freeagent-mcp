# FreeAgent MCP server

`@sielay/freeagent-mcp` lets Claude read one company's
[FreeAgent](https://www.freeagent.com) books through the
[Model Context Protocol](https://modelcontextprotocol.io) (MCP).

- **Read-only.** Version 0.1 has 18 tools and none of them can change
  your books.
- **One company.** Each install is locked to one FreeAgent company ID.
  The server refuses to sign in to any other company.
- **Two ways to run it:**
  - On your own computer over stdio, for Claude Code and Claude Desktop.
  - On Vercel as a remote connector for claude.ai, with its own OAuth 2.1
    sign-in and a Postgres database.
- **Sandbox first.** The server uses the FreeAgent sandbox unless you set
  `FREEAGENT_ENV=production`.

Overview and quick start: [sielay.github.io/freeagent-mcp](https://sielay.github.io/freeagent-mcp/).

For the security design, see [SECURITY.md](SECURITY.md). For how this
package differs from
[WavingCatApps/freeagent-mcp-vercel](https://github.com/WavingCatApps/freeagent-mcp-vercel),
see [Why this package](docs/why-this-package.md).

## Contents

- [Before you start](#before-you-start)
- [Quick start: your own computer](#quick-start-your-own-computer)
- [Deploy to Vercel](#deploy-to-vercel)
- [Connect Claude](#connect-claude)
- [Tools](#tools)
- [Environment variables](#environment-variables)
- [Command line](#command-line)
- [Rotate the encryption key](#rotate-the-encryption-key)
- [Emergency revoke](#emergency-revoke)
- [Use it as a library](#use-it-as-a-library)
- [Develop](#develop)

## Before you start

You need:

- Node.js 22 or later.
- A FreeAgent developer app from [dev.freeagent.com](https://dev.freeagent.com).
  Start with sandbox credentials.
- Your numeric FreeAgent company ID. The `login --discover` command
  prints it.

Reports such as profit and loss need the FreeAgent user who signs in to
have the **Tax, Accounting and Users** access level.

## Quick start: your own computer

1. In your FreeAgent app, add this redirect URI:

   ```text
   http://127.0.0.1:53682/callback
   ```

2. Find your company ID. This command signs in, prints the ID, and stores
   nothing:

   ```sh
   FREEAGENT_CLIENT_ID=… FREEAGENT_CLIENT_SECRET=… \
     npx -y @sielay/freeagent-mcp login --discover
   ```

3. Generate an encryption key for the local token file:

   ```sh
   echo "v1:$(openssl rand -base64 32)"
   ```

   Store the key in your password manager. Without it, the token file
   cannot be read.

4. Sign in and save the tokens:

   ```sh
   FREEAGENT_CLIENT_ID=… FREEAGENT_CLIENT_SECRET=… \
   ALLOWED_FREEAGENT_COMPANY_ID=… TOKEN_ENCRYPTION_KEYS='v1:…' \
     npx -y @sielay/freeagent-mcp login
   ```

   The tokens go to `~/.config/freeagent-mcp/tokens.enc`, encrypted, with
   file mode `600`.

5. Add the server to Claude Code:

   ```sh
   claude mcp add freeagent \
     -e FREEAGENT_CLIENT_ID=… \
     -e FREEAGENT_CLIENT_SECRET=… \
     -e ALLOWED_FREEAGENT_COMPANY_ID=… \
     -e TOKEN_ENCRYPTION_KEYS='v1:…' \
     -- npx -y @sielay/freeagent-mcp
   ```

   For Claude Desktop, add the same command and variables to
   `claude_desktop_config.json`.

## Deploy to Vercel

The [Vercel example](examples/vercel/) runs the server as one Vercel
Function in London (`lhr1`), backed by Neon Postgres. One deployment serves
one FreeAgent company.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fsielay%2Ffreeagent-mcp%2Ftree%2Fmain%2Fexamples%2Fvercel&env=PUBLIC_BASE_URL,FREEAGENT_CLIENT_ID,FREEAGENT_CLIENT_SECRET,ALLOWED_FREEAGENT_COMPANY_ID,TOKEN_ENCRYPTION_KEYS,DATABASE_URL,CRON_SECRET&envDescription=See%20examples%2Fvercel%2F.env.example&project-name=freeagent-mcp)

The example's [README](examples/vercel/README.md) covers each step:

1. Create the FreeAgent app with `https://<your-domain>/oauth/callback`
   as its redirect URI.
2. Create a Neon database in `aws-eu-west-2` and run `migrate`.
3. Add every variable as a **Sensitive** variable scoped to Production.
4. Turn on Deployment Protection for Preview deployments.
5. Add the Firewall rate-limit rules.

Use your own custom domain as `PUBLIC_BASE_URL`, never a `*.vercel.app`
deployment URL. The domain is part of every token's audience.

## Connect Claude

### claude.ai and Claude Desktop (remote)

1. Open **Settings → Connectors → Add custom connector**.
2. Enter `https://<your-domain>/mcp`.
3. Select **Connect**. Claude registers itself, then shows this server's
   consent page.
4. Select **Allow**. You go to FreeAgent to sign in.
5. Sign in to the company that matches `ALLOWED_FREEAGENT_COMPANY_ID`.
   Any other company is refused, and its tokens are discarded.

### Recommended tool permissions

All 18 tools are read-only, but some return personal data.

- Keep the report tools (`get_profit_and_loss`, `get_balance_sheet`,
  `get_trial_balance`, `list_vat_returns`, `get_vat_return`) on **Always
  allow**.
- Set `list_contacts`, `get_contact`, and the bank transaction tools to
  **Needs approval** if the chat might be shared.
- Turn off any tool you do not use. Fewer tools also means a shorter
  tool list for the model.

## Tools

Every tool returns a summary line first, then compact rows. Tools that
list records accept `limit` (1–200, default 50) and return a `next_cursor`
when more rows exist. Money totals are exact and kept per currency.

| Tool | Returns |
|---|---|
| `get_company` | Company name, ID, type, currency, registration, and VAT status |
| `list_bank_accounts` | Bank accounts and balances, by account type |
| `list_bank_transactions` | Transactions for one account, by date, optionally unexplained only |
| `get_bank_transaction` | One transaction with its explanations |
| `list_bank_transaction_explanations` | Explanations for one account, by date |
| `list_contacts` | Contacts by view, optionally changed since a time |
| `get_contact` | One contact |
| `list_invoices` | Invoices by view, contact, and date, with totals per currency |
| `get_invoice` | One invoice with line items |
| `list_bills` | Bills by view, supplier, and date |
| `get_bill` | One bill with line items |
| `list_expenses` | Expenses by date, with totals per currency |
| `list_categories` | Accounting categories by group, optionally with sub-accounts |
| `get_profit_and_loss` | Profit and loss for dates or an accounting year |
| `get_balance_sheet` | Balance sheet at a date |
| `get_trial_balance` | Trial balance for a period |
| `list_vat_returns` | VAT returns by status |
| `get_vat_return` | One VAT return with its nine boxes |

FreeAgent cannot filter invoices by date, so `list_invoices` filters
locally. It reads at most 10 pages per call and says so when it stops.

Write tools are not part of version 0.1. The `ENABLE_WRITE_TOOLS` and
`ENABLE_CLIENT_FACING_WRITES` flags exist so that later versions can add
them switched off by default.

## Environment variables

The server checks every variable at start-up. If any value is wrong, it
refuses to start and names the variable without printing its value.

| Variable | Used by | Default | Notes |
|---|---|---|---|
| `FREEAGENT_CLIENT_ID` | both | required | From your FreeAgent app. |
| `FREEAGENT_CLIENT_SECRET` | both | required | From your FreeAgent app. |
| `ALLOWED_FREEAGENT_COMPANY_ID` | both | required | Numeric. `login --discover` prints it. |
| `FREEAGENT_ENV` | both | `sandbox` | Set `production` to use real books. |
| `TOKEN_ENCRYPTION_KEYS` | both | required | Comma-separated `v<n>:<base64 32 bytes>`. The highest version encrypts. Local mode can skip it when it uses `FREEAGENT_REFRESH_TOKEN`. |
| `FREEAGENT_TIMEOUT_MS` | both | `15000` | Timeout for each FreeAgent call. |
| `LOG_LEVEL` | both | `info` | `debug`, `info`, `warn`, or `error`. Logs go to stderr. |
| `ENABLE_WRITE_TOOLS` | both | `false` | No write tools exist yet. |
| `ENABLE_CLIENT_FACING_WRITES` | both | `false` | Ignored unless write tools are on. |
| `FREEAGENT_TOKEN_FILE` | local | `~/.config/freeagent-mcp/tokens.enc` | Encrypted token file. |
| `FREEAGENT_LOCAL_PORT` | local | `53682` | Loopback port for `login`. |
| `FREEAGENT_REFRESH_TOKEN` | local | none | Use this token instead of the token file. |
| `FREEAGENT_ACCESS_TOKEN` | local | none | Optional, with `FREEAGENT_REFRESH_TOKEN`. |
| `PUBLIC_BASE_URL` | remote | required | `https://` custom domain, no trailing slash. |
| `DATABASE_URL` | remote | required | Postgres. Neon hosts use Neon's HTTP driver; any other host needs the `pg` package. A remote host needs `sslmode=require` or `verify-full`. |
| `DATABASE_CA_CERT` | remote | none | PEM of the database's root CA, for `sslmode=verify-full` when Node does not trust it (Supabase). |
| `CRON_SECRET` | remote | required on Vercel | At least 32 characters. |
| `ALLOWED_REDIRECT_URIS` | remote | `https://claude.ai/api/mcp/auth_callback` | Comma-separated. Clients may register only these. |
| `ALLOWED_ORIGINS` | remote | `https://claude.ai,https://claude.com` | Browser origins allowed to call `/mcp`. |
| `RATE_LIMIT_PER_MINUTE` | remote | `60` | Tool calls per connection per minute, 1–120. |
| `MAX_CLIENTS` | remote | `50` | Cap on registered clients. |
| `AUDIT_RETENTION_DAYS` | remote | `90` | Days to keep audit rows, 1–3650. |

## Command line

```sh
npx @sielay/freeagent-mcp                   # run over stdio (default)
npx @sielay/freeagent-mcp login             # sign in and save encrypted tokens
npx @sielay/freeagent-mcp login --discover  # print your company ID, store nothing
npx @sielay/freeagent-mcp migrate           # create or update the database tables
npx @sielay/freeagent-mcp rotate-keys       # re-encrypt stored tokens with the newest key
npx @sielay/freeagent-mcp revoke-all --yes  # end every session, delete every token
npx @sielay/freeagent-mcp cleanup           # delete expired rows and old audit rows
```

`rotate-keys`, `revoke-all`, and `cleanup` act on the database when
`DATABASE_URL` is set, and on the local token file otherwise.

## Rotate the encryption key

1. Generate a new key and add it with a higher version, keeping the old
   one:

   ```text
   TOKEN_ENCRYPTION_KEYS=v2:<new key>,v1:<old key>
   ```

2. Deploy. New tokens now use `v2`.
3. Re-encrypt every stored token:

   ```sh
   DATABASE_URL=… TOKEN_ENCRYPTION_KEYS='v2:…,v1:…' npx @sielay/freeagent-mcp rotate-keys
   ```

   If the command reports changed grants, run it again. It skips a grant
   that refreshed during the run rather than overwrite it.
4. Remove `v1` from `TOKEN_ENCRYPTION_KEYS` and deploy again.

## Emergency revoke

If you suspect a leak:

1. End every session and delete every stored FreeAgent token:

   ```sh
   DATABASE_URL=… npx @sielay/freeagent-mcp revoke-all --yes
   ```

2. In FreeAgent's settings, remove the app's access. FreeAgent has no
   documented API to revoke it.
3. Rotate the FreeAgent client secret at
   [dev.freeagent.com](https://dev.freeagent.com).
4. Rotate `TOKEN_ENCRYPTION_KEYS` and `CRON_SECRET`.
5. Reconnect Claude.

To end one connection only, send its refresh token to `POST /revoke`
([RFC 7009](https://www.rfc-editor.org/rfc/rfc7009)). The server deletes
that connection's tokens and its stored FreeAgent tokens.

## Use it as a library

```ts
import { createHttpHandler } from "@sielay/freeagent-mcp";

const handler = createHttpHandler(); // reads process.env, fails closed
export const GET = handler;
export const POST = handler;
export const DELETE = handler;
```

The handler takes a Web `Request` and returns a `Response`, so it runs on
any platform that supports Web-standard handlers. `createFreeAgentServer`
builds the MCP server alone, for your own transport. A `TokenStore`
interface lets you replace the Postgres store.

## Develop

```sh
npm ci
TEST_DATABASE_URL=postgres://… npm run check   # types, lint, tests, build
npm run smoke                                  # pack, install into the Vercel example, call it
```

Tests that need Postgres are skipped when `TEST_DATABASE_URL` is unset.
CI always sets it.

## Licence

[MIT](LICENSE)
