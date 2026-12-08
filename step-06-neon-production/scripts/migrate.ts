// Applies db/migrations/ to one Neon branch, as the owner role.
//   npm run neon:migrate:dev      the step-06-dev branch (DEV_OWNER_URL in .env)
//   npm run neon:migrate:step06   the step-06 branch     (STEP06_OWNER_URL in .env)
// The argument names the .env entry, so no connection string is ever typed
// on the command line or stored in git.

import { applyMigrations, connectionStringFrom, describeTarget } from "./migrations.ts";

const variable = process.argv[2];
if (!variable) {
  console.error("Usage: node scripts/migrate.ts <VARIABLE_IN_.env>");
  process.exit(1);
}

const connectionString = connectionStringFrom(variable);
console.log(`Migrating ${describeTarget(connectionString)} (${variable})`);
const applied = await applyMigrations(connectionString);
console.log(applied.length ? `Done: ${applied.length} migration(s) applied.` : "Already up to date.");
