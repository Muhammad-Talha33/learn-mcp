// Copies the demo company's sample sales into your own company, so your
// signed-in account has data to ask about.
//   npm run neon:seed:dev -- <orgId>      the dev branch
//   npm run neon:seed:step05 -- <orgId>   the step-05 branch (the deployed server)
// Find your company id with the whoami tool in Claude or ChatGPT (orgId).
// Running it again for the same company changes nothing.

import { connect, connectionStringFrom, describeTarget } from "./migrations.ts";

const [variable, orgId] = process.argv.slice(2);
if (!variable || !orgId) {
  console.error("Usage: node scripts/seed.ts <VARIABLE_IN_.dev.vars> <orgId>");
  process.exit(1);
}

const connectionString = connectionStringFrom(variable);
const client = connect(connectionString);
await client.connect();
try {
  // The company id is a parameter, never pasted into the SQL.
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
