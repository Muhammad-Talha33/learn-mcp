// Every tenant database this server uses, for the Node scripts (migrate,
// connector role, Hyperdrive, seed) and the tests.
//
//   - the shared database: the one in each owner connection string in .env.
//     Every shared-tier company lives here, kept apart by row-level security.
//     The Worker reaches it through the HYPERDRIVE binding.
//   - the dedicated databases, listed in db/tenant-databases.json: one per
//     enterprise company, on the same Neon branch, each with its own
//     Hyperdrive binding. Adding one is a line in that file, a binding in
//     environments.ts and cloudflare.config.ts and `npm run neon:migrate:*`; no tool code changes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "./migrations.ts";

export interface DedicatedDatabase {
  /** The Worker's Hyperdrive binding for it, such as DEDICATED_DB_1. */
  binding: string;
  /** The Postgres database name on each branch. */
  database: string;
  /** The Hyperdrive config's name in Cloudflare. */
  hyperdrive: string;
}

/** The shared database's binding. */
export const SHARED_BINDING = "HYPERDRIVE";

const BINDING = /^DEDICATED_DB_[0-9]+$/;
const DATABASE = /^[a-z][a-z0-9_]{0,62}$/;

/** The dedicated databases, checked so their names are safe to use in SQL. */
export function dedicatedDatabases(): DedicatedDatabase[] {
  const file = join(import.meta.dirname, "..", "db", "tenant-databases.json");
  const { dedicated } = JSON.parse(readFileSync(file, "utf8")) as { dedicated: DedicatedDatabase[] };
  for (const db of dedicated) {
    if (!BINDING.test(db.binding) || !DATABASE.test(db.database) || !/^[a-z0-9-]{1,64}$/.test(db.hyperdrive)) {
      throw new Error(`db/tenant-databases.json: bad entry ${JSON.stringify(db)}`);
    }
  }
  return dedicated;
}

/** The same server, role and options, pointed at another database. */
export function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Creates a database on the branch if it isn't there yet. Returns true if it made one. */
export async function ensureDatabase(ownerUrl: string, database: string): Promise<boolean> {
  // A database name can't be a SQL parameter; DATABASE above allows only
  // lowercase letters, digits and underscores, so quoting it is safe.
  if (!DATABASE.test(database)) throw new Error(`unsafe database name ${database}`);
  const client = connect(ownerUrl);
  await client.connect();
  try {
    const found = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (found.rowCount) return false;
    await client.query(`CREATE DATABASE "${database}"`);
    return true;
  } finally {
    await client.end();
  }
}
