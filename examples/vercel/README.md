# Deploy the FreeAgent MCP server on Vercel

This app runs `@sielay/freeagent-mcp` as one Vercel Function in London
(`lhr1`), backed by Neon Postgres. One deployment serves one FreeAgent
company.

## Before you start

You need:

- A Vercel account with a custom domain you control.
- A Neon project in **AWS Europe (London), `aws-eu-west-2`**.
- A FreeAgent developer app from [dev.freeagent.com](https://dev.freeagent.com).
  Start with sandbox credentials.

## Steps

1. Create the FreeAgent app. Set its redirect URI to
   `https://<your-domain>/oauth/callback`. Use the stable custom domain,
   never a `*.vercel.app` deployment URL.
2. Find your company ID:

   ```sh
   FREEAGENT_CLIENT_ID=… FREEAGENT_CLIENT_SECRET=… npx @sielay/freeagent-mcp login --discover
   ```

   For this step only, also add `http://127.0.0.1:53682/callback` as a
   redirect URI in the FreeAgent app.
3. Generate secrets:

   ```sh
   echo "v1:$(openssl rand -base64 32)"   # TOKEN_ENCRYPTION_KEYS
   openssl rand -base64 48                # CRON_SECRET
   ```

4. Create the database tables:

   ```sh
   DATABASE_URL='postgres://…?sslmode=require' npx @sielay/freeagent-mcp migrate
   ```

5. Deploy, then add every variable from `.env.example` in
   **Settings → Environment Variables** (see the hardening list below).
6. Attach your custom domain and redeploy.
7. In Claude, add a custom connector with the URL `https://<your-domain>/mcp`.

## Hardening checklist

Apply each of these. The server enforces its own controls too; these
add the platform layer.

| Control | Where | Setting |
|---|---|---|
| UK data residency | `vercel.json` | `"regions": ["lhr1"]` (already set). Neon in `aws-eu-west-2`. |
| Secrets | Settings → Environment Variables | Mark each secret **Sensitive**, scope to **Production** only. Give **Preview** separate sandbox credentials and its own database branch. |
| Preview protection | Settings → Deployment Protection | Turn on Vercel Authentication for **Preview**. Only the production custom domain stays public. |
| Stable callback | FreeAgent app, `PUBLIC_BASE_URL` | Use the custom domain. Per-deploy URLs never receive OAuth callbacks. |
| Rate limits | Firewall → Rules | Add rate-limit rules (see below). The app also limits per token in the database. |
| Function timeout | `vercel.json` | `maxDuration: 30`. FreeAgent calls time out after 15 seconds. |
| Cleanup | `vercel.json` | Daily cron at 03:00 UTC calls `/api/cron/cleanup` with `CRON_SECRET`. |
| Node version | `package.json` | `22.x`. Vercel no longer accepts new Node 20 deployments. |

### Firewall rate-limit rules

Create one rule per row in **Firewall → Rules → Add rule → Rate limit**,
keyed on IP address:

| Path | Method | Limit | Window | Action |
|---|---|---|---|---|
| `/token` | POST | 30 | 60 s | Deny (429) |
| `/register` | POST | 10 | 3600 s | Deny (429) |
| `/authorize` | GET | 30 | 60 s | Deny (429) |
| `/mcp` | POST | 120 | 60 s | Deny (429) |

Claude's servers call `/token` and `/mcp` from `160.79.104.0/21`. If many
users share one deployment, raise those two limits rather than blocking
that range.

## Local development

```sh
cp .env.example .env.local   # fill in sandbox values; PUBLIC_BASE_URL=http://localhost:3000
npm install
npx vercel dev
```

`PUBLIC_BASE_URL` accepts `http://` only for `localhost`.

## Use Supabase or another Postgres

Any Postgres works. For a host other than Neon, add the `pg` package:

```sh
npm install pg
```

For Supabase:

1. In the SQL editor, create a login role that owns its own schema:

   ```sql
   CREATE ROLE freeagent_mcp LOGIN PASSWORD '<random>' NOINHERIT;
   GRANT freeagent_mcp TO postgres;
   CREATE SCHEMA freeagent_mcp AUTHORIZATION freeagent_mcp;
   ALTER ROLE freeagent_mcp SET search_path = freeagent_mcp;
   ```

2. Set `DATABASE_URL` to the transaction pooler (port `6543`) as user
   `freeagent_mcp.<project-ref>`, with `sslmode=verify-full`.
3. Set `DATABASE_CA_CERT` to Supabase's root certificate, from **Project
   Settings → Database → SSL configuration**.
4. Run `migrate` against the session pooler (port `5432`).
