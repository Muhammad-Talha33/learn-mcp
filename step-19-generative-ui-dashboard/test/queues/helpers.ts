import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../../src/index";
import { type ImportMessage, type ImportRow, newImportId } from "../../src/imports";
import { type DatabaseBinding, sql } from "../mcp";

// Helpers for the queue tests: start an import straight in Neon (as
// bulk_import_orders does), hand messages to the Worker's own queue()
// handler, and read back what it recorded.

export const MAIN_QUEUE = "learn-mcp-step-19-dev-order-imports";
export const DEAD_LETTER_QUEUE = "learn-mcp-step-19-dev-order-imports-dlq";

export interface Who {
  orgId: string;
  userId: string;
  db?: DatabaseBinding;
}

/** Records a new import for `who`, as bulk_import_orders does before it sends anything. */
export async function startImport(who: Who, totalRows: number, totalBatches = 1): Promise<string> {
  const importId = newImportId();
  await sql(
    `INSERT INTO order_imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)`,
    [who.orgId, importId, who.userId, totalRows, totalBatches],
    { org: who.orgId, db: who.db },
  );
  return importId;
}

/** A queue message in the tenant envelope of `who`. */
export function message(who: Who, importId: string, batch: number, rows: ImportRow[]): ImportMessage {
  return { v: 1, envelope: { orgId: who.orgId, userId: who.userId, requestId: `test-${batch}` }, importId, batch, rows };
}

let nextId = 0;

/** Delivers messages to the Worker's queue() handler, as Cloudflare would, and returns what it acked and retried. */
export async function deliver(bodies: unknown[], queue = MAIN_QUEUE, attempts = 1) {
  const ids = bodies.map(() => `msg-${++nextId}`);
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: ids[i] as string, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  // The handler takes no ExecutionContext; getQueueResult still needs one.
  await worker.queue(batch as MessageBatch<unknown>, env);
  return { ids, ...(await getQueueResult(batch, ctx)) };
}

/** A CSV row, as readImportCsv makes it. */
export function row(n: number, values: Partial<Omit<ImportRow, "row">>): ImportRow {
  return { row: n, order_ref: "", order_date: "2026-11-01", customer_email: "", product: "", quantity: "1", unit_price: "", ...values };
}

export async function importState(who: Who, importId: string) {
  const [found] = await sql<{ status: string; stop_reason: string | null; finished: boolean }>(
    `SELECT status, stop_reason, finished_at IS NOT NULL AS finished FROM order_imports WHERE org_id = $1 AND import_id = $2`,
    [who.orgId, importId],
    { org: who.orgId, db: who.db },
  );
  const rows = await sql<{ row: number; status: string; reason_code: string | null }>(
    `SELECT row_number AS row, status, reason_code FROM order_import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_number`,
    [who.orgId, importId],
    { org: who.orgId, db: who.db },
  );
  return { ...found, rows };
}

/** How many orders a company has with these refs. */
export async function ordersWith(who: Who, refs: string[]): Promise<number> {
  const [found] = await sql<{ n: number }>(
    "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_ref = ANY($2::text[])",
    [who.orgId, refs],
    { org: who.orgId, db: who.db },
  );
  return found?.n ?? 0;
}

/** A short unique prefix for a test's order_refs. */
export const refPrefix = () => `T${crypto.randomUUID().slice(0, 6).toUpperCase()}`;

/** Moves a company to the enterprise tier on a dedicated database, as `npm run tenant:tier` does. */
export async function setEnterprise(orgId: string, binding: string): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?1, 'enterprise', ?2)
     ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'enterprise', "db_binding" = excluded."db_binding"`,
  )
    .bind(orgId, binding)
    .run();
}

/** Changes or removes a member straight in D1, as an admin's remove_member or a role change would. */
export async function setRole(orgId: string, userId: string, role: "admin" | "member" | null): Promise<void> {
  const statement =
    role === null
      ? env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?').bind(orgId, userId)
      : env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?').bind(role, orgId, userId);
  await statement.run();
}
