import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";
import { ConfigError } from "../config/errors.js";
import type { Migration } from "../store/migrate.js";
import { neonSql, pgSql, type Sql } from "../store/sql.js";

/**
 * Opens DATABASE_URL for CLI commands. Neon hosts use the HTTP driver; any
 * other Postgres needs the optional `pg` package.
 */
export async function openSql(databaseUrl: string | undefined): Promise<{ sql: Sql; close: () => Promise<void> }> {
  if (!databaseUrl) throw new ConfigError(["DATABASE_URL is required"]);
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new ConfigError(["DATABASE_URL must be a postgres:// URL"]);
  }
  if (url.hostname.endsWith(".neon.tech")) {
    return { sql: neonSql(neon(databaseUrl)), close: () => Promise.resolve() };
  }
  let pg: { Pool: new (options: { connectionString: string; max: number }) => { query: (t: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; connect: () => Promise<{ query: (t: string, p?: unknown[]) => Promise<unknown>; release: () => void }>; end: () => Promise<void> } };
  try {
    const mod: unknown = await import("pg");
    // pg is CommonJS: the Pool class may sit on the default export.
    pg = ((mod as { default?: unknown }).default ?? mod) as typeof pg;
  } catch {
    throw new ConfigError(["DATABASE_URL is not a Neon host; install the `pg` package to use another Postgres"]);
  }
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  return { sql: pgSql(pool), close: () => pool.end() };
}

/** Reads the package's SQL migrations, shipped beside `dist/`. */
export async function loadMigrations(): Promise<Migration[]> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
  const files = (await readdir(dir)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  return Promise.all(files.map(async (f) => ({ id: f.replace(/\.sql$/, ""), text: await readFile(join(dir, f), "utf8") })));
}
