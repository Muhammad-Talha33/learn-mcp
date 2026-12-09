// Throwaway databases for each test run, so the tests check real SQL and real
// row-level security against real Postgres (a mock can't catch a wrong policy)
// without touching any data you care about.
//
// TEST_DATABASE_URL in .env points at a Neon branch kept for tests
// (step-09-test), as the owner role. Each run creates its own shared database
// on that branch, plus one for every dedicated database in
// db/tenant-databases.json, applies every migration to each (which also
// creates the stockroom_app role the first time), gives stockroom_app a fresh
// random password, and drops them all at the end (test/global-setup.ts). A run
// that crashed leaves its databases behind, so the next run drops any that are
// more than an hour old.

import { randomBytes } from "node:crypto";
import { applyMigrations, connect, connectionStringFrom } from "./migrations.ts";
import { SHARED_BINDING, dedicatedDatabases, withDatabase } from "./tenant-databases.ts";

const PREFIX = "test_run_";
const STALE_SECONDS = 60 * 60;
// test_run_<unix seconds>_<random>, then _d1, _d2 ... for the dedicated ones.
const NAME = /^test_run_(\d+)_[a-z0-9]+(_d[0-9]+)?$/;

export interface TestTenantDatabase {
  /** The Worker's Hyperdrive binding: HYPERDRIVE or DEDICATED_DB_n. */
  binding: string;
  name: string;
  /** This database as the owner role: migrations, seeds and test setup. */
  ownerUrl: string;
  /** This database as stockroom_app: what the Worker's Hyperdrive binding uses. */
  connectorUrl: string;
}

export interface TestDatabase extends TestTenantDatabase {
  /** The shared database comes first; then one per dedicated binding. */
  all: TestTenantDatabase[];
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

/** Creates and migrates this run's shared database and its dedicated ones. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const branchUrl = connectionStringFrom("TEST_DATABASE_URL");
  const now = Math.floor(Date.now() / 1000);

  // Database names can't be parameters in SQL, so the names here are built
  // only from digits and letters we generate, never from input.
  const existing = await run(branchUrl, `SELECT datname FROM pg_database WHERE datname LIKE '${PREFIX}%'`);
  for (const name of existing) {
    const created = Number(NAME.exec(name)?.[1]);
    if (Number.isFinite(created) && now - created > STALE_SECONDS) {
      await run(branchUrl, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  }

  const base = `${PREFIX}${now}_${Math.random().toString(36).slice(2, 8)}`;
  const layout = [
    { binding: SHARED_BINDING, name: base },
    ...dedicatedDatabases().map((db, i) => ({ binding: db.binding, name: `${base}_d${i + 1}` })),
  ];

  // Roles belong to the branch, so one password works for every database on
  // it. Base64url only, so it is safe as a SQL literal and in a URL.
  const password = randomBytes(32).toString("base64url");
  const all: TestTenantDatabase[] = [];
  for (const { binding, name } of layout) {
    await run(branchUrl, `CREATE DATABASE "${name}"`);
    const ownerUrl = withDatabase(branchUrl, name);
    await applyMigrations(ownerUrl, () => {});
    const connector = new URL(ownerUrl);
    connector.username = "stockroom_app";
    connector.password = password;
    all.push({ binding, name, ownerUrl, connectorUrl: connector.toString() });
  }
  await run(all[0].ownerUrl, `ALTER ROLE stockroom_app WITH LOGIN PASSWORD '${password}'`);

  return { ...all[0], all };
}

/** Drops the databases a run created. */
export async function dropTestDatabase(name: string): Promise<void> {
  if (!NAME.test(name)) throw new Error(`refusing to drop ${name}`);
  await run(connectionStringFrom("TEST_DATABASE_URL"), `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}
