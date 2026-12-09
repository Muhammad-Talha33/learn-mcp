// Creates this step's Hyperdrive configs in your Cloudflare account, one per
// tenant database:
//   npm run hyperdrive:create                   all of them
//   npm run hyperdrive:create -- DEDICATED_DB_1 just one (for example a new one)
// Each points at a database on the step-09 branch as the stockroom_app
// connector role (STEP09_CONNECTOR_URL_<BINDING> in .env, written by
// npm run neon:connector:step09), with query caching turned off:
//   HYPERDRIVE      → learn-mcp-step-09               (the shared database)
//   DEDICATED_DB_1  → learn-mcp-step-09-dedicated-1   (db/tenant-databases.json)
//
// Why caching is off: Hyperdrive's cache keys a result on the query text and
// its parameters. It doesn't see the company set by set_config in our
// transaction, so if two companies sent the same query, the second could be
// handed the first company's cached rows (book lesson 19.10). With caching off,
// every query reaches Neon, where row-level security decides what it sees.
//
// Why a script: the connection strings hold the role's password, so they are
// read from .env and passed straight to Wrangler, never typed into the shell
// (where they would land in your history). Wrangler prints each new config's
// id: paste it into wrangler.jsonc under the matching binding.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { connectionStringFrom } from "./migrations.ts";
import { SHARED_BINDING, dedicatedDatabases } from "./tenant-databases.ts";

const configs = [
  { binding: SHARED_BINDING, name: "learn-mcp-step-09" },
  ...dedicatedDatabases().map((db) => ({ binding: db.binding, name: db.hyperdrive })),
];
const only = process.argv[2];
const chosen = only ? configs.filter((c) => c.binding === only) : configs;
if (!chosen.length) throw new Error(`No tenant database has the binding ${only}.`);

const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
for (const { binding, name } of chosen) {
  const variable = `STEP09_CONNECTOR_URL_${binding}`;
  const url = new URL(connectionStringFrom(variable));
  if (url.username !== "stockroom_app") {
    throw new Error(`${variable} must log in as stockroom_app. Run npm run neon:connector:step09 first.`);
  }
  // Hyperdrive takes host, port, user, password and database; it always uses TLS.
  url.search = "";
  console.log(`Creating Hyperdrive config ${name} for the ${binding} binding`);
  // execFileSync with an argument list runs no shell, so the & and ? in a
  // connection string can't be misread as shell syntax.
  execFileSync(
    process.execPath,
    [wrangler, "hyperdrive", "create", name, `--connection-string=${url.toString()}`, "--caching-disabled"],
    { stdio: "inherit" },
  );
}
