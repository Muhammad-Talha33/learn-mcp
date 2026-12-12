// Creates the Hyperdrive config for one environment in your Cloudflare account
// (adapted from step 18):
//   npm run hyperdrive:create -- staging      STAGING_CONNECTOR_URL_HYPERDRIVE    → learn-mcp-step-21-staging
//   npm run hyperdrive:create -- production   PRODUCTION_CONNECTOR_URL_HYPERDRIVE → learn-mcp-step-21
// Each points at that environment's Neon project as the stockroom_app connector
// role (written to .env by npm run neon:connector:<env>), with query caching off.
//
// Why caching is off: Hyperdrive's cache keys a result on the query text and
// its parameters. It doesn't see the company set by set_config in our
// transaction, so if two companies sent the same query, the second could be
// handed the first company's cached rows (book lesson 19.10). With caching off,
// every query reaches Neon, where row-level security decides what it sees.
//
// Why a script: the connection string holds the role's password, so it is read
// from .env and passed straight to cf as an argument (no shell, so Windows
// PowerShell can't strip the JSON's quotes), never typed or printed. Only the
// new config's id is printed: it goes into environments.ts.

import { cf } from "./cf.ts";
import { connectionStringFrom } from "./migrations.ts";

const TARGETS = {
  staging: { variable: "STAGING_CONNECTOR_URL_HYPERDRIVE", name: "learn-mcp-step-21-staging", script: "neon:connector:staging" },
  production: { variable: "PRODUCTION_CONNECTOR_URL_HYPERDRIVE", name: "learn-mcp-step-21", script: "neon:connector:production" },
} as const;

const targetName = process.argv[2];
if (targetName !== "staging" && targetName !== "production") {
  console.error("Usage: npm run hyperdrive:create -- <staging|production>");
  process.exit(1);
}
const { variable, name, script } = TARGETS[targetName];

const url = new URL(connectionStringFrom(variable));
if (url.username !== "stockroom_app") {
  throw new Error(`${variable} must log in as stockroom_app. Run npm run ${script} first.`);
}

// One JSON request body: Hyperdrive always connects with TLS, and caching is off.
// The direct host, not the -pooler one: Hyperdrive does its own pooling.
const body = {
  name,
  origin: {
    scheme: "postgres",
    host: url.hostname.replace("-pooler.", "."),
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  },
  caching: { disabled: true },
};

console.log(`Creating Hyperdrive config ${name} (${targetName})`);
console.log(`> cf hyperdrive create --body <the request for ${name}, password hidden>`);
let reply: string;
try {
  // quiet: cf.ts doesn't echo the command, because the body holds the password.
  reply = cf(["hyperdrive", "create", "--body", JSON.stringify(body)], { quiet: true, capture: true });
} catch (error) {
  // execFileSync's error message repeats the whole command line, password
  // included, so it is never printed: only the exit status.
  const status = (error as { status?: number }).status;
  console.error(`cf hyperdrive create failed (exit status ${status ?? "unknown"}). cf's own message is above.`);
  process.exit(1);
}

let id: string | undefined;
try {
  const created = JSON.parse(reply) as { id?: string; result?: { id?: string } };
  id = created.id ?? created.result?.id;
} catch {
  id = /\b[0-9a-f]{32}\b/.exec(reply)?.[0];
}
console.log(id ? `${targetName} Hyperdrive id: ${id}` : "No id in cf's reply: check with npx cf hyperdrive list.");
