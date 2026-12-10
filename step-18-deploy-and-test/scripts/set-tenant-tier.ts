// Moves a company between tiers by writing its row in the tenant table (D1).
// Only you, the operator, can do this: no tool changes a company's tier,
// because a tier decides which database a company's data goes to.
//   npm run tenant:tier -- <orgId> DEDICATED_DB_1 --local         enterprise, in local dev
//   npm run tenant:tier -- <orgId> DEDICATED_DB_1 staging         enterprise, on staging
//   npm run tenant:tier -- <orgId> DEDICATED_DB_1 production      enterprise, on production
//   npm run tenant:tier -- <orgId> shared production              back to the shared tier
// Step 18: staging and production each have their own D1, so a company id
// exists in only one of them; name the environment it signed up on.
//
// It moves no data. A company that already has rows in the shared database
// leaves them behind (hidden, since its queries now go elsewhere): copy or
// delete them by hand first. Seed the new database with
// npm run neon:seed:step13 -- <orgId> DEDICATED_DB_1.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { dedicatedDatabases } from "./tenant-databases.ts";

const [orgId, target, where] = process.argv.slice(2);
const WHERE = {
  "--local": ["learn-mcp-step-18-dev-auth", "--local"],
  staging: ["learn-mcp-step-18-staging-auth", "--remote", "--env", "staging"],
  production: ["learn-mcp-step-18-auth", "--remote", "--env", "production"],
} as const;
if (!orgId || !target || !where || !(where in WHERE)) {
  console.error("Usage: node scripts/set-tenant-tier.ts <orgId> <shared|DEDICATED_DB_n> <--local|staging|production>");
  process.exit(1);
}
// wrangler d1 execute takes no parameters, so both values are checked against
// strict patterns before they go into the SQL.
if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("That doesn't look like a company id.");
if (target !== "shared" && !dedicatedDatabases().some((db) => db.binding === target)) {
  throw new Error(`${target} isn't shared or a binding in db/tenant-databases.json.`);
}

const sql =
  target === "shared"
    ? `DELETE FROM tenant WHERE org_id = '${orgId}';`
    : `INSERT INTO tenant (org_id, tier, db_binding) SELECT id, 'enterprise', '${target}' FROM organization WHERE id = '${orgId}'
       ON CONFLICT (org_id) DO UPDATE SET tier = 'enterprise', db_binding = excluded.db_binding, updated_at = CURRENT_TIMESTAMP;
       SELECT org_id, tier, db_binding FROM tenant WHERE org_id = '${orgId}';`;

const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const [database, ...flags] = WHERE[where as keyof typeof WHERE];
execFileSync(process.execPath, [wrangler, "d1", "execute", database, ...flags, `--command=${sql}`], {
  stdio: "inherit",
});
console.log(
  target === "shared"
    ? `Company ${orgId} is on the shared tier.`
    : `If a row is shown above, company ${orgId} now uses ${target}. No row means no company has that id.`,
);
