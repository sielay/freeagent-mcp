import type { NeonQueryFunction } from "@neondatabase/serverless";

/**
 * The smallest SQL surface the Postgres store needs: one parameterised
 * statement at a time, plus a batch that runs in one transaction (for
 * migrations only). Adapters exist for the Neon HTTP driver and for `pg`.
 */

export type Row = Record<string, unknown>;

export interface Sql {
  query(text: string, params?: readonly unknown[]): Promise<Row[]>;
  batch(statements: readonly { text: string; params?: readonly unknown[] }[]): Promise<void>;
}

/** Wraps `neon(url)` from `@neondatabase/serverless`. */
export function neonSql(neon: NeonQueryFunction<false, false>): Sql {
  return {
    async query(text, params = []) {
      return (await neon.query(text, params.map(toNeonParam))) as Row[];
    },
    async batch(statements) {
      await neon.transaction(statements.map((s) => neon.query(s.text, (s.params ?? []).map(toNeonParam))));
    },
  };
}

/** Sends binary values as Postgres hex `bytea` text, which the HTTP driver passes through unchanged. */
function toNeonParam(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    let hex = "\\x";
    for (const byte of value) hex += byte.toString(16).padStart(2, "0");
    return hex;
  }
  return value;
}

/** Structural type of a `pg` Pool. */
interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: Row[] }>;
  connect(): Promise<{
    query(text: string, params?: unknown[]): Promise<unknown>;
    release(): void;
  }>;
}

/** Wraps a `pg` Pool, for self-hosting and tests. */
export function pgSql(pool: PgPoolLike): Sql {
  return {
    async query(text, params = []) {
      return (await pool.query(text, [...params])).rows;
    },
    async batch(statements) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const s of statements) await client.query(s.text, [...(s.params ?? [])]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
