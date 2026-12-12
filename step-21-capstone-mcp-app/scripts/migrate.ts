// Applies db/migrations/ to one Neon branch, as the owner role:
//   npm run neon:migrate:dev          learn-mcp-step-21, branch dev   (DEV_OWNER_URL in .env)
//   npm run neon:migrate:staging      learn-mcp-step-21, branch main  (STAGING_OWNER_URL)
//   npm run neon:migrate:production   learn-mcp-step-21-production    (PRODUCTION_OWNER_URL)
// Already-applied files are skipped, so running it again is safe; a file that
// fails is rolled back whole (scripts/migrations.ts). The argument names the
// .env entry, so no connection string is ever typed on the command line or
// stored in git. Stockroom Inventory has one database per branch: every
// company shares its tables under row-level security (TENANCY.md).

import { applyMigrations, connectionStringFrom, describeTarget } from "./migrations.ts";

const variable = process.argv[2];
if (!variable) {
  console.error("Usage: node scripts/migrate.ts <VARIABLE_IN_.env>");
  process.exit(1);
}

const url = connectionStringFrom(variable);
console.log(`Migrating ${describeTarget(url)}`);
const applied = await applyMigrations(url);
console.log(applied.length ? `${applied.length} migration(s) applied.` : "Already up to date.");
