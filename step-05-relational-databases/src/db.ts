import { Client } from "pg";

// The one place the Worker talks to Neon. Every tool query goes through
// readOnly(), so:
//   - each call opens its own connection and closes it when it is done. A
//     Worker must not keep a connection between requests (step 6 adds
//     Hyperdrive, which pools connections for us);
//   - every Client has an error listener, so a dropped connection is logged
//     instead of crashing the request as an unhandled error;
//   - the work runs in a READ ONLY transaction with a statement timeout, so
//     even a bug in a tool's SQL can't change data or run for ever.
//
// The connection string is the DATABASE_URL secret (.dev.vars locally). It
// never appears in code, logs or tool results.

/** The demo company that owns the sample data. Nobody is a member of it. */
export const DEMO_ORG = "demo-stockroom";

/** A query result row as pg returns it. */
export type Row = Record<string, unknown>;

/** Runs a fixed, parameterized query. The only way tools reach the database. */
export type Query = <R extends Row = Row>(sql: string, params?: unknown[]) => Promise<R[]>;

/** The database couldn't be reached or answered with an error. */
export class DatabaseUnavailableError extends Error {}

export async function readOnly<T>(connectionString: string | undefined, work: (query: Query) => Promise<T>): Promise<T> {
  if (!connectionString) {
    throw new DatabaseUnavailableError("DATABASE_URL is not set for this Worker");
  }
  const client = new Client({ connectionString });
  client.on("error", (error) => {
    console.error(JSON.stringify({ db: "connection error", error: error.message }));
  });

  try {
    await client.connect();
  } catch (error) {
    throw new DatabaseUnavailableError(`connect failed: ${String(error)}`);
  }
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const query: Query = async <R extends Row>(sql: string, params: unknown[] = []) =>
      (await client.query<R>(sql, params)).rows;
    const result = await work(query);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
