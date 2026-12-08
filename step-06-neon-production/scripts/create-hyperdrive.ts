// Creates this step's Hyperdrive config in your Cloudflare account:
//   npm run hyperdrive:create
// It points Hyperdrive at the step-06 branch as the stockroom_app connector
// role (STEP06_CONNECTOR_URL in .env, written by npm run neon:connector:step06),
// with query caching turned off.
//
// Why caching is off: Hyperdrive's cache keys a result on the query text and
// its parameters. It doesn't see the company set by set_config in our
// transaction, so if two companies sent the same query, the second could be
// handed the first company's cached rows (book lesson 19.10). With caching off,
// every query reaches Neon, where row-level security decides what it sees.
//
// Why a script: the connection string holds the role's password, so it is read
// from .env and passed straight to Wrangler, never typed into the shell (where
// it would land in your history). Wrangler prints the new config's id: paste it
// into wrangler.jsonc as the hyperdrive id.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { connectionStringFrom } from "./migrations.ts";

const NAME = "learn-mcp-step-06";
const url = new URL(connectionStringFrom("STEP06_CONNECTOR_URL"));
if (url.username !== "stockroom_app") {
  throw new Error("STEP06_CONNECTOR_URL must log in as stockroom_app. Run npm run neon:connector:step06 first.");
}
// Hyperdrive takes host, port, user, password and database; it always uses TLS.
url.search = "";

const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
// execFileSync with an argument list runs no shell, so the & and ? in a
// connection string can't be misread as shell syntax.
execFileSync(
  process.execPath,
  [wrangler, "hyperdrive", "create", NAME, `--connection-string=${url.toString()}`, "--caching-disabled"],
  { stdio: "inherit" },
);
