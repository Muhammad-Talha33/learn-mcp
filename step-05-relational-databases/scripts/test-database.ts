// A throwaway database for each test run, so the tests check real SQL against
// real Postgres (a mock can't catch a wrong statement) without touching any
// data you care about.
//
// TEST_DATABASE_URL in .dev.vars points at a Neon branch kept for tests
// (step-05-test). Each run creates its own database on that branch, applies
// every migration to it, and drops it at the end (test/global-setup.ts). A run
// that crashed leaves its database behind, so the next run drops any that are
// more than an hour old.

import { applyMigrations, connect, connectionStringFrom } from "./migrations.ts";

const PREFIX = "test_run_";
const STALE_SECONDS = 60 * 60;

function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

async function run(connectionString: string, sql: string): Promise<string[]> {
  const client = connect(connectionString);
  await client.connect();
  try {
    const result = await client.query<{ datname: string }>(sql);
    return result.rows.map((row) => row.datname);
  } finally {
    await client.end();
  }
}

/** Creates and migrates a new database for this run. Returns its name and URL. */
export async function createTestDatabase(): Promise<{ name: string; url: string }> {
  const branchUrl = connectionStringFrom("TEST_DATABASE_URL");
  const now = Math.floor(Date.now() / 1000);

  // Database names can't be parameters in SQL, so the names here are built
  // only from digits and letters we generate, never from input.
  const existing = await run(branchUrl, `SELECT datname FROM pg_database WHERE datname LIKE '${PREFIX}%'`);
  for (const name of existing) {
    const created = Number(/^test_run_(\d+)_[a-z0-9]+$/.exec(name)?.[1]);
    if (Number.isFinite(created) && now - created > STALE_SECONDS) {
      await run(branchUrl, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  }

  const name = `${PREFIX}${now}_${Math.random().toString(36).slice(2, 8)}`;
  await run(branchUrl, `CREATE DATABASE "${name}"`);
  const url = withDatabase(branchUrl, name);
  await applyMigrations(url, () => {});
  return { name, url };
}

/** Drops the database a run created. */
export async function dropTestDatabase(name: string): Promise<void> {
  if (!/^test_run_\d+_[a-z0-9]+$/.test(name)) throw new Error(`refusing to drop ${name}`);
  await run(connectionStringFrom("TEST_DATABASE_URL"), `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}
