import { type Query, forBillingLookup, forTenant } from "./db";
import type { Tenant } from "./tenant";

// The tenant router: the ONE place that turns a tenant into a database.
//
//   shared tier      → the HYPERDRIVE binding: the shared database, where row-
//                      level security keeps each company's rows apart;
//   enterprise tier  → the company's own Hyperdrive binding (DEDICATED_DB_1, ...),
//                      pointing at its own Neon database.
//
// Both kinds of database get the same migrations, and both still run every
// query through forTenant(), so the company is set for each transaction and
// row-level security applies in a dedicated database too. That's why no tool
// knows, or needs to know, which tier it is using: tools only ever get a
// TenantData and call run().
//
// It fails closed. If an enterprise company's binding is missing, the router
// refuses; it never falls back to the shared database, which would put a
// company that paid to be kept apart into the shared tables.

/** An enterprise company's database binding is missing or isn't a Hyperdrive. */
export class TenantDatabaseMissing extends Error {
  // Logs and traces record the class name (step 17), so it must be set.
  override name = "TenantDatabaseMissing";
}

/** The bindings the router may hand out: the shared one and DEDICATED_DB_n (looked up by name). */
export type DatabaseBindings = { HYPERDRIVE: Hyperdrive };

const DEDICATED = /^DEDICATED_DB_[0-9]+$/;

function isHyperdrive(value: unknown): value is Hyperdrive {
  return typeof value === "object" && value !== null && typeof (value as Hyperdrive).connectionString === "string";
}

/** The Hyperdrive binding for this tenant's database. */
export function databaseFor(env: DatabaseBindings, tenant: Pick<Tenant, "tier" | "database">): Hyperdrive {
  if (tenant.tier === "shared") return env.HYPERDRIVE;
  const name = tenant.database;
  // Looked up by name, because the tenant table names the binding; only
  // DEDICATED_DB_n names are tried, so a row can't point at another binding.
  const binding = name && DEDICATED.test(name) ? (env as unknown as Record<string, unknown>)[name] : undefined;
  if (!isHyperdrive(binding)) {
    throw new TenantDatabaseMissing(`enterprise database ${name ?? "(none)"} has no Hyperdrive binding`);
  }
  return binding;
}

/** What tools get: a way to run work in the caller's company, on whichever database it uses. */
export interface TenantData {
  run<T>(work: (query: Query) => Promise<T>, options?: { write?: boolean }): Promise<T>;
}

export function tenantData(env: DatabaseBindings, tenant: Pick<Tenant, "orgId" | "tier" | "database">): TenantData {
  const db = databaseFor(env, tenant);
  return {
    run: (work, options) => forTenant({ db, orgId: tenant.orgId }, work, options),
  };
}

/**
 * Step 20: billing records (src/billing.ts) live in the SHARED database for
 * every company, whatever its tier: a company's plan is Stockroom's record
 * about the company, not the company's own business data. Still through
 * forTenant(), so the company is set and row-level security applies.
 */
export function billingData(env: DatabaseBindings, orgId: string): TenantData {
  return {
    run: (work, options) => forTenant({ db: env.HYPERDRIVE, orgId }, work, options),
  };
}

/** The webhook's narrow lookup (src/db.ts, forBillingLookup), on the shared database. */
export function billingLookup<T>(env: DatabaseBindings, id: string, work: (query: Query) => Promise<T>): Promise<T> {
  return forBillingLookup(env.HYPERDRIVE, id, work);
}
