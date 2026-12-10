// The migration runner, used by `npm run neon:migrate:*` (scripts/migrate.ts)
// and by the tests (vitest.config.ts). It runs in Node, not in the Worker, as
// the owner role: the Worker's stockroom_app role can't change the schema.
//
// How it works:
//   - Migrations are the numbered files in db/migrations/ (0001_name.sql,
//     0002_name.sql, ...), applied in order of their names.
//   - public.schema_migrations records each file that ran, with a checksum of
//     its contents. A file that already ran is skipped, so running the
//     command again is safe.
//   - A file that changed after it ran is refused: the fix for a migration
//     that is already applied is a new migration, never an edit.
//   - Each file runs in its own transaction, together with the row that
//     records it. If any statement fails, the whole file is rolled back and
//     nothing is recorded, so you can fix it and run again.
//   - A transaction-level advisory lock means two runs at the same time take
//     turns instead of applying the same file twice. It is released at COMMIT,
//     so it also works through Neon's pooled (PgBouncer) connection string.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

/** The migration files, in the order they must run. */
export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => {
      if (!FILE_NAME.test(name)) {
        throw new Error(`${name}: migration files are named like 0006_add_returns.sql`);
      }
      const sql = readFileSync(join(dir, name), "utf8");
      return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    });
}

/** A pg Client that logs a dropped connection instead of crashing the process. */
export function connect(connectionString: string): pg.Client {
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error(`Postgres connection error: ${error.message}`));
  return client;
}

/** Applies every migration that hasn't run yet. Returns the names it applied. */
export async function applyMigrations(
  connectionString: string,
  log: (line: string) => void = console.log,
): Promise<string[]> {
  const migrations = readMigrations();
  const client = connect(connectionString);
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name       text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    for (const migration of migrations) {
      await client.query("BEGIN");
      try {
        // The lock is held until COMMIT or ROLLBACK.
        await client.query("SELECT pg_advisory_xact_lock(hashtext('learn-mcp schema_migrations'))");
        const done = await client.query<{ checksum: string }>(
          "SELECT checksum FROM public.schema_migrations WHERE name = $1",
          [migration.name],
        );
        const previous = done.rows[0];
        if (previous) {
          if (previous.checksum !== migration.checksum) {
            throw new Error(
              `${migration.name} changed after it was applied. Put the change in a new numbered migration instead, and restore this file.`,
            );
          }
          await client.query("ROLLBACK");
          continue;
        }
        // No parameters, so pg sends it as a simple query and the file may
        // hold many statements.
        await client.query(migration.sql);
        await client.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [
          migration.name,
          migration.checksum,
        ]);
        await client.query("COMMIT");
        applied.push(migration.name);
        log(`applied ${migration.name}`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    }
  } finally {
    await client.end();
  }
  return applied;
}

/** Where the scripts' connection strings live: the step's git-ignored .env file. */
export const ENV_FILE = join(import.meta.dirname, "..", ".env");

/**
 * Loads KEY=value lines from .env (git-ignored) into process.env, and returns
 * the named value. Connection strings live there, never in git, and never in
 * .dev.vars, which would make them Worker variables.
 */
export function connectionStringFrom(variable: string, what = "Neon connection string"): string {
  try {
    process.loadEnvFile(ENV_FILE);
  } catch {
    // No .env: the value may already be in the environment.
  }
  const value = process.env[variable];
  if (!value) {
    throw new Error(`${variable} is not set. Add ${variable}=<${what}> to .env (see .env.example).`);
  }
  return value;
}

/** The host and database of a connection string, without the password, for logs. */
export function describeTarget(connectionString: string): string {
  const url = new URL(connectionString);
  return `${url.hostname}${url.pathname}`;
}
