// Loads one of the sample policy sets into a company, and embeds that
// company's product descriptions, with the real model (bge-m3).
//   npm run embed -- STEP11_OWNER_URL <orgId> chenab                  step-11, shared database
//   npm run embed -- STEP11_OWNER_URL <orgId> potohar DEDICATED_DB_1  step-11, that company's own database
//   npm run embed -- DEV_OWNER_URL <orgId> chenab                     step-11-dev
// Find the company id with the whoami tool (orgId). Use the database the
// company's tier uses (npm run tenant:tier), as with npm run neon:seed:*.
//
// Each policy document replaces the company's previous version of it, and
// product embeddings are rewritten, so running it again is safe. It runs as
// the owner role, with the company set for the transaction, so row-level
// security's WITH CHECK still decides what it may write.

import { embedDocument, embedProducts, replaceDocument } from "../src/policies.ts";
import { connect, connectionStringFrom, describeTarget } from "./migrations.ts";
import { isPolicySet, readPolicySet } from "./policy-sets.ts";
import { dedicatedDatabases, withDatabase } from "./tenant-databases.ts";
import { restEmbedder } from "./workers-ai.ts";

const [variable, orgId, set, binding] = process.argv.slice(2);
if (!variable || !orgId || !set || !isPolicySet(set)) {
  console.error("Usage: npm run embed -- <VARIABLE_IN_.env> <orgId> <chenab|potohar> [DEDICATED_DB_n]");
  process.exit(1);
}

let connectionString = connectionStringFrom(variable);
if (binding) {
  const dedicated = dedicatedDatabases().find((db) => db.binding === binding);
  if (!dedicated) throw new Error(`No dedicated database has the binding ${binding} (see db/tenant-databases.json).`);
  connectionString = withDatabase(connectionString, dedicated.database);
}

const embedder = restEmbedder();
// Embed first, then write everything in one transaction.
const documents = [];
for (const file of readPolicySet(set)) documents.push(await embedDocument(embedder, file.documentId, file.title, file.text));

const client = connect(connectionString);
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const query = async <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await client.query<R>(sql, params)).rows;
  for (const doc of documents) {
    const version = await replaceDocument(query, orgId, "npm run embed", doc);
    console.log(`  ${doc.documentId}: ${doc.passages.length} rules (version ${version})`);
  }
  const products = await embedProducts(query, orgId, embedder);
  await client.query("COMMIT");
  console.log(`Loaded the ${set} policies and embedded ${products} product descriptions for ${orgId} on ${describeTarget(connectionString)}.`);
  if (!products) console.log("No products found for this company: seed it first (npm run neon:seed:*), then run this again.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}
