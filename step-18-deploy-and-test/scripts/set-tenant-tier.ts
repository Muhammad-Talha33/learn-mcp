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

import { ENVIRONMENTS, type Target } from "../environments.ts";
import { cf } from "./cf.ts";
import { dedicatedDatabases } from "./tenant-databases.ts";

const [orgId, target, where] = process.argv.slice(2);
const WHERE: Record<string, Target> = { "--local": "dev", staging: "staging", production: "production" };
if (!orgId || !target || !where || !(where in WHERE)) {
  console.error("Usage: node scripts/set-tenant-tier.ts <orgId> <shared|DEDICATED_DB_n> <--local|staging|production>");
  process.exit(1);
}
// Both values are checked before anything runs, and they reach D1 as query
// parameters (--params), never pasted into the SQL.
if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("That doesn't look like a company id.");
if (target !== "shared" && !dedicatedDatabases().some((db) => db.binding === target)) {
  throw new Error(`${target} isn't shared or a binding in db/tenant-databases.json.`);
}

const env = WHERE[where]!;
const { d1 } = ENVIRONMENTS[env];
// cf d1 raw writes to the remote database unless --local is given.
const database = [d1.id ?? d1.name, ...(env === "dev" ? ["--local"] : [])];

if (target === "shared") {
  cf(["d1", "raw", ...database, "--sql", "DELETE FROM tenant WHERE org_id = ?", "--params", orgId]);
} else {
  cf([
    "d1", "raw", ...database,
    "--sql",
    "INSERT INTO tenant (org_id, tier, db_binding) SELECT id, 'enterprise', ? FROM organization WHERE id = ? " +
      "ON CONFLICT (org_id) DO UPDATE SET tier = 'enterprise', db_binding = excluded.db_binding, updated_at = CURRENT_TIMESTAMP",
    "--params", target, "--params", orgId,
  ]);
  cf(["d1", "raw", ...database, "--sql", "SELECT org_id, tier, db_binding FROM tenant WHERE org_id = ?", "--params", orgId]);
}
console.log(
  target === "shared"
    ? `Company ${orgId} is on the shared tier.`
    : `If a row is shown above, company ${orgId} now uses ${target}. No row means no company has that id.`,
);
