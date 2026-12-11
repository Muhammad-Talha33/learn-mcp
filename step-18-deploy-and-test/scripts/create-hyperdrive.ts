// Creates Hyperdrive configs in your Cloudflare account, one per tenant
// database, for one Neon target:
//   npm run hyperdrive:create -- production                 all of production's
//   npm run hyperdrive:create -- production DEDICATED_DB_1  just one
//   npm run hyperdrive:create -- step13                     step 13's (already
//                                                           made; staging reuses them)
// Each points at a database as the stockroom_app connector role, with query
// caching turned off:
//   production  PROD_CONNECTOR_URL_<BINDING> (npm run neon:connector:production)
//     HYPERDRIVE      → learn-mcp-step-18                (shared database)
//     DEDICATED_DB_1  → learn-mcp-step-18-dedicated-1
//   step13      STEP13_CONNECTOR_URL_<BINDING> (npm run neon:connector:step13)
//     HYPERDRIVE      → learn-mcp-step-13
//     DEDICATED_DB_1  → learn-mcp-step-13-dedicated-1    (db/tenant-databases.json)
//
// Why caching is off: Hyperdrive's cache keys a result on the query text and
// its parameters. It doesn't see the company set by set_config in our
// transaction, so if two companies sent the same query, the second could be
// handed the first company's cached rows (book lesson 19.10). With caching off,
// every query reaches Neon, where row-level security decides what it sees.
//
// Why a script: the connection strings hold the role's password, so they are
// read from .env and passed straight to cf, never typed into the shell
// (where they would land in your history). cf prints each new config's id:
// it goes into environments.ts under production's matching binding.

import { cf } from "./cf.ts";
import { connectionStringFrom } from "./migrations.ts";
import { SHARED_BINDING, dedicatedDatabases } from "./tenant-databases.ts";

const TARGETS = {
  production: { prefix: "PROD_CONNECTOR_URL_", name: "learn-mcp-step-18", script: "neon:connector:production" },
  step13: { prefix: "STEP13_CONNECTOR_URL_", name: "learn-mcp-step-13", script: "neon:connector:step13" },
} as const;
const targetName = process.argv[2];
if (targetName !== "production" && targetName !== "step13") {
  console.error("Usage: npm run hyperdrive:create -- <production|step13> [BINDING]");
  process.exit(1);
}
const target = TARGETS[targetName];
const configs = [
  { binding: SHARED_BINDING, name: target.name },
  // The dedicated config is named after the shared one: learn-mcp-step-18-dedicated-1.
  ...dedicatedDatabases().map((db) => ({ binding: db.binding, name: db.hyperdrive.replace("learn-mcp-step-13", target.name) })),
];
const only = process.argv[3];
const chosen = only ? configs.filter((c) => c.binding === only) : configs;
if (!chosen.length) throw new Error(`No tenant database has the binding ${only}.`);

for (const { binding, name } of chosen) {
  const variable = `${target.prefix}${binding}`;
  const url = new URL(connectionStringFrom(variable));
  if (url.username !== "stockroom_app") {
    throw new Error(`${variable} must log in as stockroom_app. Run npm run ${target.script} first.`);
  }
  console.log(`Creating Hyperdrive config ${name} for the ${binding} binding`);
  // One JSON request body: Hyperdrive always connects with TLS, and caching
  // is off. quiet, because the body holds the role's password.
  const body = {
    name,
    origin: {
      scheme: "postgres",
      host: url.hostname,
      port: Number(url.port || 5432),
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    },
    caching: { disabled: true },
  };
  console.log(`> cf hyperdrive create --body <the request for ${name}, password hidden>`);
  const created = JSON.parse(cf(["hyperdrive", "create", "--body", JSON.stringify(body)], { quiet: true, capture: true })) as {
    id?: string;
    result?: { id?: string };
  };
  console.log(`  ${binding}: ${created.id ?? created.result?.id ?? "(no id in the reply: check cf hyperdrive list)"}`);
}
