// Gives the stockroom_app connector role a new random password on one Neon
// branch, and writes its connection string for every tenant database on that
// branch into .env for you.
//   npm run neon:connector:step13   step-13 branch → STEP13_CONNECTOR_URL_HYPERDRIVE,
//                                   STEP13_CONNECTOR_URL_DEDICATED_DB_1, ...
//                                   (npm run hyperdrive:create uses them) AND
//                                   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
//                                   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DEDICATED_DB_1, ...
//                                   (npm run dev uses them)
//
// Step 13 has one Neon branch for production, dev and tests (the free plan's
// branch limit), so there is no separate neon:connector:dev any more: running
// it would rotate the password Hyperdrive uses on the same branch. Instead
// this one run writes the same strings under every prefix it is given.
//
// Why a script: the role is created by migration 0006 (in SQL, so it has no
// BYPASSRLS), and a migration can't hold a password because migrations are
// committed. The password is made here, sent only to the branch, and saved
// only in the git-ignored .env file; it is never printed.
//
// A role belongs to the whole branch, so one password covers the shared and
// the dedicated databases (see TENANCY.md, "Known limits").
//
// Run the branch's migrations first. Running this again rotates the password,
// so update every Hyperdrive config that uses the old one
// (npx wrangler hyperdrive update <id> --origin-password ...).

import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ENV_FILE, connect, connectionStringFrom, describeTarget } from "./migrations.ts";
import { SHARED_BINDING, dedicatedDatabases, withDatabase } from "./tenant-databases.ts";

const ROLE = "stockroom_app";

const [ownerVariable, ...outputPrefixes] = process.argv.slice(2);
if (!ownerVariable || !outputPrefixes.length) {
  console.error("Usage: node scripts/connector-role.ts <OWNER_VARIABLE_IN_.env> <OUTPUT_PREFIX> [<OUTPUT_PREFIX> ...]");
  process.exit(1);
}

const ownerUrl = connectionStringFrom(ownerVariable);
// 32 random bytes in base64url: letters, digits, - and _ only, so it is safe to
// put in SQL and in a URL, and has far more than the 60 bits Neon requires.
const password = randomBytes(32).toString("base64url");

const client = connect(ownerUrl);
await client.connect();
try {
  const role = await client.query<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [ROLE]);
  if (!role.rows[0]) {
    throw new Error(`${ROLE} doesn't exist on ${describeTarget(ownerUrl)}. Run this branch's Neon migrations first.`);
  }
  if (role.rows[0].rolbypassrls) {
    throw new Error(`${ROLE} has BYPASSRLS on ${describeTarget(ownerUrl)}, so row-level security wouldn't apply to it. Stop and investigate.`);
  }
  // ALTER ROLE can't take parameters. The password is only base64url characters,
  // checked here, so quoting it as a literal is safe.
  if (!/^[A-Za-z0-9_-]+$/.test(password)) throw new Error("unexpected password characters");
  await client.query(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD '${password}'`);
} finally {
  await client.end();
}

/** A tenant database on this branch, as the connector role. */
function connectorUrlFor(database: string | null): string {
  const url = new URL(database ? withDatabase(ownerUrl, database) : ownerUrl);
  url.username = ROLE;
  url.password = password;
  // Hyperdrive does its own pooling, so it should reach Neon's direct
  // endpoint, not the -pooler one.
  url.hostname = url.hostname.replace("-pooler.", ".");
  url.search = "?sslmode=verify-full";
  return url.toString();
}

const lines = new Map<string, string>();
for (const prefix of outputPrefixes) {
  lines.set(`${prefix}${SHARED_BINDING}`, connectorUrlFor(null));
  for (const db of dedicatedDatabases()) lines.set(`${prefix}${db.binding}`, connectorUrlFor(db.database));
}

// Replace each variable's line in .env, or add it.
let text = "";
try {
  text = readFileSync(ENV_FILE, "utf8");
} catch {
  // No .env yet: start one.
}
for (const [name, value] of lines) {
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  text = pattern.test(text) ? text.replace(pattern, line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
}
writeFileSync(ENV_FILE, text);

console.log(
  `Set a new ${ROLE} password on ${describeTarget(ownerUrl)} and saved its connection strings in .env as ${[...lines.keys()].join(", ")}.`,
);
