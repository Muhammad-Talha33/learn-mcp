import { Client } from "pg";
import { withSpan } from "./observability";

// The one place the Worker talks to Neon. Every tool query goes through
// forTenant(), which:
//   - connects through Hyperdrive. The binding hands us a connection string
//     for this request; Hyperdrive keeps the real, pooled connections to Neon
//     warm on Cloudflare's side, so opening and closing our client per call is
//     cheap. The Worker never sees Neon's address or the role's password;
//   - logs in as stockroom_app, the least-privilege connector role, which has
//     no BYPASSRLS, so the database's row-level security policies always apply;
//   - sets the company for this one transaction, from the verified token
//     (book lesson 19.9). set_config(..., true) is SET LOCAL: it ends at COMMIT
//     or ROLLBACK, so a pooled connection never carries a company into the next
//     caller's request;
//   - runs the work in one transaction with a statement timeout: read-only by
//     default, read-write only for tools that write, and all-or-nothing.
//
// No tool opens a connection or a transaction any other way, and no tool calls
// forTenant() directly either: tools get a TenantData from the tenant router
// (src/tenant-router.ts), which picks the shared or the company's own database
// and calls forTenant() with it.

/** The demo company that owns the sample data. Nobody is a member of it. */
export const DEMO_ORG = "demo-stockroom";

/** A query result row as pg returns it. */
export type Row = Record<string, unknown>;

/** Runs a fixed, parameterized query inside the tenant's transaction. */
export type Query = <R extends Row = Row>(sql: string, params?: unknown[]) => Promise<R[]>;

/** Who the transaction acts for, and how to reach the database. */
export interface TenantContext {
  /** The Hyperdrive binding the tenant router picked for this company. */
  db: Hyperdrive;
  /** The caller's company, from the verified access token. Never from tool input. */
  orgId: string;
}

/** The database couldn't be reached or answered with an error. */
export class DatabaseUnavailableError extends Error {
  // Logs and traces record the class name (step 17), so it must be set.
  override name = "DatabaseUnavailableError";
  /** The SQLSTATE that showed it, if any, so logs keep it (never the message). */
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Step 18: SQLSTATEs that mean "the database wasn't there", not "the query was
 * wrong". Class 08 is a connection failure; 58000 (system_error) is what
 * Hyperdrive returns when it can't reach the origin in time, for example while
 * a Neon compute that scaled to zero is waking up. Staging's first get_order
 * failed this way, and the tool reported a plain "error", which read like a bug.
 */
export function isUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && (code === "58000" || code.startsWith("08"));
}

/**
 * A tool's own refusal (bad input that only the database can check, such as an
 * unknown product). Thrown inside the work, it rolls the transaction back, and
 * its message goes to the model as a recoverable error.
 */
export class Rejected extends Error {
  // Logs and traces record the class name (step 17), so it must be set.
  override name = "Rejected";
}

export async function forTenant<T>(
  ctx: TenantContext,
  work: (query: Query) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  // Fail closed in code as well as in the database: no company, no query.
  if (!ctx.orgId) throw new Error("forTenant needs the caller's company");

  // Step 17: Postgres over Hyperdrive is a TCP socket, which Cloudflare does
  // not trace by itself, so the transaction gets its own span (and the
  // connect step a child span), with the company and read/write only.
  return withSpan("db.transaction", { "stockroom.org": ctx.orgId, "db.system": "postgresql", "db.write": options.write === true }, () =>
    runTransaction(ctx, work, options),
  );
}

async function runTransaction<T>(
  ctx: TenantContext,
  work: (query: Query) => Promise<T>,
  options: { write?: boolean },
): Promise<T> {
  const client = new Client({ connectionString: ctx.db.connectionString });
  client.on("error", (error) => {
    console.error(JSON.stringify({ db: "connection error", name: error.name }));
  });

  try {
    await withSpan("db.connect", { "stockroom.org": ctx.orgId }, () => client.connect());
  } catch {
    throw new DatabaseUnavailableError("could not connect through Hyperdrive");
  }
  try {
    await client.query(options.write ? "BEGIN READ WRITE" : "BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    // A parameter, never pasted into the SQL. true = for this transaction only.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const query: Query = async <R extends Row>(sql: string, params: unknown[] = []) =>
      (await client.query<R>(sql, params)).rows;
    const result = await work(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (isUnavailable(error)) {
      throw new DatabaseUnavailableError("the database didn't answer", (error as { code: string }).code);
    }
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Step 20: the webhook's one narrow lookup. A Stripe event names a Checkout
 * session (or the subscription made from one), not a company, so the webhook
 * can't use forTenant() yet. This runs ONE read-only transaction with no
 * company set and app.billing_lookup set to that id; the checkout_lookup
 * policy (db/migrations/0017_billing.sql) then shows only the billing_checkouts
 * row with that session or subscription id, and nothing else in the database.
 * The caller (src/billing.ts) reads the company from that row and does all
 * further work with forTenant() through the tenant router.
 */
export async function forBillingLookup<T>(db: Hyperdrive, id: string, work: (query: Query) => Promise<T>): Promise<T> {
  if (!/^(cs_(test|live)|sub)_[A-Za-z0-9]{1,250}$/.test(id)) throw new Error("forBillingLookup needs a Checkout session or subscription id");
  return withSpan("db.billing_lookup", { "db.system": "postgresql" }, async () => {
    const client = new Client({ connectionString: db.connectionString });
    client.on("error", (error) => {
      console.error(JSON.stringify({ db: "connection error", name: error.name }));
    });
    try {
      await client.connect();
    } catch {
      throw new DatabaseUnavailableError("could not connect through Hyperdrive");
    }
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SELECT set_config('app.billing_lookup', $1, true)", [id]);
      const query: Query = async <R extends Row>(sql: string, params: unknown[] = []) => (await client.query<R>(sql, params)).rows;
      const result = await work(query);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (isUnavailable(error)) throw new DatabaseUnavailableError("the database didn't answer", (error as { code: string }).code);
      throw error;
    } finally {
      await client.end().catch(() => {});
    }
  });
}
