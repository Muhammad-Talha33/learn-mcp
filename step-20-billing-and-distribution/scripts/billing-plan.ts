// The operator's way to set a company's plan, for testing and support (step 20).
//   npm run billing:plan -- <orgId> free                 Free plan, its own limit (100 units)
//   npm run billing:plan -- <orgId> free --limit 5       Free plan with a custom limit of 5 units
//   npm run billing:plan -- <orgId> pro                  Pro, without Stripe (support only)
//   npm run billing:plan -- <orgId> show                 print the company's plan row
//
// It writes company_plans in the SHARED database (step 13's branch, neondb),
// where every company's plan lives, whatever its tier. Paying customers get
// their plan from Stripe's webhook (src/billing.ts); this script is for the
// operator: a starting plan, a small limit to reach live, or a fix.
//
// The server caches a plan for up to 5 minutes. To see a change at once, ask
// get_my_plan in the chat: it always reads the plan fresh.
//
// Find the company id with the whoami tool in Claude or ChatGPT (orgId).

import { connect, connectionStringFrom, describeTarget } from "./migrations.ts";

const [variable, orgId, plan, flag, value] = process.argv.slice(2);
const PLANS = ["free", "pro", "team"];
if (!variable || !orgId || !plan || !(PLANS.includes(plan) || plan === "show")) {
  console.error("Usage: node scripts/billing-plan.ts <VARIABLE_IN_.env> <orgId> <free|pro|team|show> [--limit <units>]");
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]{1,100}$/.test(orgId)) {
  console.error("That doesn't look like a company id. Copy orgId from the whoami tool.");
  process.exit(1);
}
let limit: number | null = null;
if (flag !== undefined) {
  if (flag !== "--limit" || !value || !/^\d{1,9}$/.test(value)) {
    console.error("The only option is --limit <whole number of units>, such as --limit 5.");
    process.exit(1);
  }
  limit = Number(value);
}

const connectionString = connectionStringFrom(variable);
const client = connect(connectionString);
await client.connect();
try {
  // Row-level security is forced on company_plans for the owner too, so the
  // company is set for this transaction, exactly as the server's tenant helper does.
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  if (plan !== "show") {
    await client.query(
      `INSERT INTO company_plans (org_id, plan, status, custom_monthly_units) VALUES ($1, $2, 'active', $3)
       ON CONFLICT (org_id) DO UPDATE SET plan = $2, status = 'active', custom_monthly_units = $3, updated_at = now()`,
      [orgId, plan, limit],
    );
  }
  const { rows } = await client.query<{ plan: string; status: string; custom_monthly_units: number | null; has_subscription: boolean }>(
    "SELECT plan, status, custom_monthly_units, stripe_subscription_id IS NOT NULL AS has_subscription FROM company_plans WHERE org_id = $1",
    [orgId],
  );
  await client.query("COMMIT");
  const row = rows[0];
  console.log(
    row
      ? `Company ${orgId} on ${describeTarget(connectionString)}: plan ${row.plan} (${row.status})` +
          `${row.custom_monthly_units === null ? "" : `, custom limit ${row.custom_monthly_units} units`}` +
          `${row.has_subscription ? ", with a Stripe subscription" : ""}. Ask get_my_plan in the chat to apply it at once.`
      : `Company ${orgId} has no plan row yet, so it gets the server's default plan (DEFAULT_PLAN).`,
  );
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}
