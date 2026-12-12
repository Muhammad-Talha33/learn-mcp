import { type Query, forTenant } from "./db";
import type { Tenant } from "./tenant";

// The tenant router: the ONE place that turns a tenant into a database.
//
// Stockroom Inventory has one tier: every company's rows live in the same
// tables, and row-level security keeps them apart (forTenant() sets the
// company for each transaction). A dedicated database per company was an
// extra the capstone didn't choose (NOTES.md, "Extras left out"); if a client
// ever pays for one, this file is where it goes back in, and no tool changes,
// because tools only ever get a TenantData and call run().

/** The bindings the router may hand out. */
export type DatabaseBindings = { HYPERDRIVE: Hyperdrive };

/** What tools get: a way to run work in the caller's company. */
export interface TenantData {
  run<T>(work: (query: Query) => Promise<T>, options?: { write?: boolean }): Promise<T>;
}

export function tenantData(env: DatabaseBindings, tenant: Pick<Tenant, "orgId">): TenantData {
  return {
    run: (work, options) => forTenant({ db: env.HYPERDRIVE, orgId: tenant.orgId }, work, options),
  };
}
