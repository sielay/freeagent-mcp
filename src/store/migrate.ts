import type { Sql } from "./sql.js";

export interface Migration {
  id: string;
  text: string;
}

const STATEMENT_SEPARATOR = /^\s*--\s*statement\s*$/m;
const LOCK_ID = 727_365_001; // arbitrary, fixed advisory lock key for this package

/** Applies unapplied migrations in id order, each inside one transaction. Returns the ids applied. */
export async function runMigrations(sql: Sql, migrations: readonly Migration[]): Promise<string[]> {
  await sql.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const applied = new Set((await sql.query("SELECT id FROM schema_migrations")).map((r) => String(r["id"])));
  const done: string[] = [];
  for (const migration of [...migrations].sort((a, b) => a.id.localeCompare(b.id))) {
    if (applied.has(migration.id)) continue;
    const statements = migration.text
      .split(STATEMENT_SEPARATOR)
      .map((s) => s.trim())
      .filter((s) => s.replace(/--.*$/gm, "").trim() !== "");
    await sql.batch([
      { text: "SELECT pg_advisory_xact_lock($1)", params: [LOCK_ID] },
      ...statements.map((text) => ({ text })),
      { text: "INSERT INTO schema_migrations (id) VALUES ($1)", params: [migration.id] },
    ]);
    done.push(migration.id);
  }
  return done;
}
