import { ConfigError } from "../config/errors.js";
import { pgSql, type Row, type Sql } from "./sql.js";

/**
 * Postgres over TCP with the optional `pg` package, for any host that is not
 * Neon (Supabase, RDS, self-hosted).
 *
 * TLS follows the URL's `sslmode`, with libpq meaning:
 * - `verify-full`: encrypt and verify the certificate and host name. Pass
 *   `ca` when the server's CA is not in Node's trust store, as with Supabase.
 * - `require`: encrypt without verifying the certificate.
 * - absent or `disable`: allowed by configuration for loopback hosts only.
 */

interface PgClientLike {
  query(text: string, params?: unknown[]): Promise<unknown>;
  release(): void;
}

interface PgPool {
  query(text: string, params?: unknown[]): Promise<{ rows: Row[] }>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface PgModule {
  Pool: new (options: {
    connectionString: string;
    max: number;
    idleTimeoutMillis: number;
    connectionTimeoutMillis: number;
    ssl: false | { rejectUnauthorized: boolean; ca?: string };
  }) => PgPool;
}

export interface PgOptions {
  /** PEM bundle for the server's certificate authority. */
  ca?: string | undefined;
  /** Pool size. Keep it small on serverless platforms. Default 3. */
  max?: number;
}

/** Splits `sslmode` out of the URL, because `pg` lets URL parameters override `ssl` options. */
export function pgConnection(databaseUrl: string, ca?: string): { connectionString: string; ssl: false | { rejectUnauthorized: boolean; ca?: string } } {
  const url = new URL(databaseUrl);
  const mode = url.searchParams.get("sslmode");
  url.searchParams.delete("sslmode");
  url.searchParams.delete("sslrootcert");
  const connectionString = url.toString();
  if (mode === null || mode === "disable") return { connectionString, ssl: false };
  if (mode === "verify-full" || mode === "verify-ca") {
    return { connectionString, ssl: ca === undefined ? { rejectUnauthorized: true } : { rejectUnauthorized: true, ca } };
  }
  return { connectionString, ssl: { rejectUnauthorized: false } };
}

async function loadPg(): Promise<PgModule> {
  try {
    const mod: unknown = await import("pg");
    // pg is CommonJS: the Pool class may sit on the default export.
    return ((mod as { default?: unknown }).default ?? mod) as PgModule;
  } catch {
    throw new ConfigError(["DATABASE_URL is not a Neon host; install the `pg` package to use another Postgres"]);
  }
}

/** Opens a pool now. For CLI commands, which close it when done. */
export async function openPgSql(databaseUrl: string, options: PgOptions = {}): Promise<{ sql: Sql; close: () => Promise<void> }> {
  const pg = await loadPg();
  const pool = new pg.Pool({ ...pgConnection(databaseUrl, options.ca), max: options.max ?? 2, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
  pool.on("error", () => undefined);
  return { sql: pgSql(pool), close: () => pool.end() };
}

/**
 * A Sql that loads `pg` and opens its pool on first use. Lets a synchronous
 * handler factory accept a TCP Postgres URL. The pool lives as long as the
 * function instance.
 */
export function lazyPgSql(databaseUrl: string, options: PgOptions = {}): Sql {
  let opened: Promise<Sql> | undefined;
  const open = (): Promise<Sql> =>
    (opened ??= loadPg().then((pg) => {
      const pool = new pg.Pool({ ...pgConnection(databaseUrl, options.ca), max: options.max ?? 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
      // An idle client dropped by the server must not crash the instance.
      pool.on("error", () => undefined);
      return pgSql(pool);
    }).catch((error: unknown) => {
      opened = undefined;
      throw error;
    }));
  return {
    async query(text, params) {
      return (await open()).query(text, params);
    },
    async batch(statements) {
      await (await open()).batch(statements);
    },
  };
}
