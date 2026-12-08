// Applies db/migrations/ to one Neon branch.
//   npm run neon:migrate:dev      the dev branch     (DATABASE_URL in .dev.vars)
//   npm run neon:migrate:step05   the step-05 branch (STEP05_DATABASE_URL in .dev.vars)
// The argument names the .dev.vars entry, so no connection string is ever typed
// on the command line or stored in git.

import { applyMigrations, connectionStringFrom, describeTarget } from "./migrations.ts";

const variable = process.argv[2];
if (!variable) {
  console.error("Usage: node scripts/migrate.ts <VARIABLE_IN_.dev.vars>");
  process.exit(1);
}

const connectionString = connectionStringFrom(variable);
console.log(`Migrating ${describeTarget(connectionString)} (${variable})`);
const applied = await applyMigrations(connectionString);
console.log(applied.length ? `Done: ${applied.length} migration(s) applied.` : "Already up to date.");
