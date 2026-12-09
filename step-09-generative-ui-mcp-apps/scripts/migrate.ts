// Applies db/migrations/ to every tenant database on one Neon branch, as the
// owner role:
//   npm run neon:migrate:dev      the step-09-dev branch (DEV_OWNER_URL in .env)
//   npm run neon:migrate:step09   the step-09 branch     (STEP09_OWNER_URL in .env)
// First the shared database (the one in the connection string), then each
// dedicated database in db/tenant-databases.json, creating any that don't
// exist yet. Every database gets the same numbered migrations, so no tool ever
// needs to know which kind it is talking to. Already-applied files are
// skipped, so running it again is safe; it stops at the first failure and
// says which database failed.
// The argument names the .env entry, so no connection string is ever typed
// on the command line or stored in git.

import { applyMigrations, connectionStringFrom, describeTarget } from "./migrations.ts";
import { dedicatedDatabases, ensureDatabase, withDatabase } from "./tenant-databases.ts";

const variable = process.argv[2];
if (!variable) {
  console.error("Usage: node scripts/migrate.ts <VARIABLE_IN_.env>");
  process.exit(1);
}

const shared = connectionStringFrom(variable);
const targets = [
  { label: "shared", url: shared, create: null as string | null },
  ...dedicatedDatabases().map((db) => ({ label: db.binding, url: withDatabase(shared, db.database), create: db.database })),
];

for (const target of targets) {
  if (target.create && (await ensureDatabase(shared, target.create))) {
    console.log(`Created database ${target.create} for ${target.label}`);
  }
  console.log(`Migrating ${describeTarget(target.url)} (${target.label})`);
  try {
    const applied = await applyMigrations(target.url);
    console.log(applied.length ? `  ${applied.length} migration(s) applied.` : "  Already up to date.");
  } catch (error) {
    console.error(`  Failed on ${target.label}; the databases before it are migrated, the rest are not.`);
    throw error;
  }
}
console.log(`Done: ${targets.length} tenant database(s) up to date.`);
