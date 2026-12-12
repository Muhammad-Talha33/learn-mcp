// Loads sample inventory into one company, so a signed-in account has stock,
// suppliers and purchase orders to work with:
//   npm run neon:seed:staging -- <orgId> chenab
//   npm run neon:seed:production -- <orgId> potohar
//   npm run neon:seed:dev -- <orgId> chenab
// Two samples: chenab (Chenab Traders, a Lahore grocery distributor) and
// potohar (Potohar Hardware, a Rawalpindi hardware store). Find the company id
// with the whoami tool in Claude or ChatGPT (orgId). Running it again for the
// same company changes nothing: the function adds data only to a company with
// no products yet.

import { connect, connectionStringFrom, describeTarget } from "./migrations.ts";

const [variable, orgId, sample] = process.argv.slice(2);
if (!variable || !orgId || (sample !== "chenab" && sample !== "potohar")) {
  console.error("Usage: node scripts/seed.ts <VARIABLE_IN_.env> <orgId> <chenab|potohar>");
  process.exit(1);
}

const client = connect(connectionStringFrom(variable));
await client.connect();
try {
  // The company id is a parameter, never pasted into the SQL. Row-level
  // security applies to the owner too (FORCE), so seed_sample_inventory sets
  // the company itself inside this statement's transaction.
  const result = await client.query<{ added: number }>("SELECT seed_sample_inventory($1, $2) AS added", [orgId, sample]);
  const added = result.rows[0]?.added ?? 0;
  console.log(
    added
      ? `Loaded the ${sample} sample (${added} products) into company ${orgId} on ${describeTarget(connectionStringFrom(variable))}.`
      : `Company ${orgId} already has products on ${describeTarget(connectionStringFrom(variable))}; nothing loaded.`,
  );
} finally {
  await client.end();
}
