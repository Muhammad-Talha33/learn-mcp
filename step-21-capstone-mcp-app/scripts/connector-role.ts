// Gives the stockroom_app connector role a new random password on one Neon
// branch, and writes its connection string into .env for you:
//   npm run neon:connector:dev         → CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (npm run dev)
//   npm run neon:connector:staging     → STAGING_CONNECTOR_URL_HYPERDRIVE    (the staging Hyperdrive config)
//   npm run neon:connector:production  → PRODUCTION_CONNECTOR_URL_HYPERDRIVE (the production Hyperdrive config)
//
// Why a script: the role is created by migration 0001 (in SQL, so it has no
// BYPASSRLS), and a migration can't hold a password because migrations are
// committed. The password is made here, sent only to the branch, and saved
// only in the git-ignored .env file; it is never printed.
//
// Run the branch's migrations first. Running this again rotates the password,
// so update the Hyperdrive config that uses the old one
// (npx cf hyperdrive edit <id> with the new password).
//
// The tests never run this: each test run makes its own throwaway database
// and its own throwaway login (scripts/test-database.ts), so a test run can't
// change the password `npm run dev` or a Hyperdrive config uses.

import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ENV_FILE, connect, connectionStringFrom, describeTarget } from "./migrations.ts";

const ROLE = "stockroom_app";

const [ownerVariable, outputVariable] = process.argv.slice(2);
if (!ownerVariable || !outputVariable) {
  console.error("Usage: node scripts/connector-role.ts <OWNER_VARIABLE_IN_.env> <OUTPUT_VARIABLE>");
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

const url = new URL(ownerUrl);
url.username = ROLE;
url.password = password;
// Hyperdrive does its own pooling, so it should reach Neon's direct endpoint,
// not the -pooler one.
url.hostname = url.hostname.replace("-pooler.", ".");
url.search = "?sslmode=verify-full";

// Replace the variable's line in .env, or add it.
let text = "";
try {
  text = readFileSync(ENV_FILE, "utf8");
} catch {
  // No .env yet: start one.
}
const line = `${outputVariable}=${url.toString()}`;
const pattern = new RegExp(`^${outputVariable}=.*$`, "m");
text = pattern.test(text) ? text.replace(pattern, line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
writeFileSync(ENV_FILE, text);

console.log(`Set a new ${ROLE} password on ${describeTarget(ownerUrl)} and saved its connection string in .env as ${outputVariable}.`);
