import pg from "pg";
import { loadMigrations } from "../../src/bin/db.js";
import { runMigrations } from "../../src/store/migrate.js";
import { PostgresTokenStore } from "../../src/store/postgres.js";
import { pgSql, type Sql } from "../../src/store/sql.js";

/**
 * Real Postgres for tests. Set TEST_DATABASE_URL. In CI the variable is
 * required; locally the database tests skip without it.
 */
export const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];

if (!TEST_DATABASE_URL && process.env["CI"]) {
  throw new Error("TEST_DATABASE_URL is required in CI");
}

export const hasDatabase = Boolean(TEST_DATABASE_URL);

export interface TestDb {
  sql: Sql;
  store: PostgresTokenStore;
  pool: pg.Pool;
  close: () => Promise<void>;
}

/** A fresh schema with migrations applied, isolated from other test files. */
export async function createTestDb(): Promise<TestDb> {
  const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 20, options: `-c search_path=${schema}` });
  const sql = pgSql(pool);
  await runMigrations(sql, await loadMigrations());
  return {
    sql,
    store: new PostgresTokenStore(sql),
    pool,
    close: async () => {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    },
  };
}
