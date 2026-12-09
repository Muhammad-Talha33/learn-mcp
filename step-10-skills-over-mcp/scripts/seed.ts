// Copies the demo company's sample sales into your own company, so your
// signed-in account has data to ask about.
//   npm run neon:seed:dev -- <orgId>                    step-10-dev, shared database
//   npm run neon:seed:step10 -- <orgId>                 step-10, shared database
//   npm run neon:seed:step10 -- <orgId> DEDICATED_DB_1  step-10, that company's own database
// Seed a company in the database its tier uses (npm run tenant:tier shows how
// to make a company enterprise). Find your company id with the whoami tool in
// Claude or ChatGPT (orgId). Running it again for the same company changes nothing.

import { connect, connectionStringFrom, describeTarget } from "./migrations.ts";
import { dedicatedDatabases, withDatabase } from "./tenant-databases.ts";

const [variable, orgId, binding] = process.argv.slice(2);
if (!variable || !orgId) {
  console.error("Usage: node scripts/seed.ts <VARIABLE_IN_.env> <orgId> [DEDICATED_DB_n]");
  process.exit(1);
}

let connectionString = connectionStringFrom(variable);
if (binding) {
  const dedicated = dedicatedDatabases().find((db) => db.binding === binding);
  if (!dedicated) throw new Error(`No dedicated database has the binding ${binding} (see db/tenant-databases.json).`);
  connectionString = withDatabase(connectionString, dedicated.database);
}

const client = connect(connectionString);
await client.connect();
try {
  // The company id is a parameter, never pasted into the SQL. Row-level
  // security applies to the owner too (FORCE), so copy_demo_sales sets the
  // company itself, one at a time, inside this statement's transaction.
  const result = await client.query<{ copied: number }>("SELECT copy_demo_sales($1) AS copied", [orgId]);
  const copied = result.rows[0]?.copied ?? 0;
  console.log(
    copied
      ? `Copied ${copied} demo orders into company ${orgId} on ${describeTarget(connectionString)}.`
      : `Company ${orgId} already has sales on ${describeTarget(connectionString)}; nothing copied.`,
  );
} finally {
  await client.end();
}
