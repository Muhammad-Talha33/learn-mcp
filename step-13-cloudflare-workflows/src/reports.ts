import { z } from "zod";
import type { Query } from "./db";
import type { TenantEnvelope } from "./tenant";

// Year-end sales reports (step 13): everything except the Workflow class
// (src/report-workflow.ts) and the tools (src/report-tools.ts). The SQL here
// runs inside forTenant()'s transaction, reached only through the tenant
// router, so the company is set and row-level security is on; every query
// still filters on org_id = $1 as defence in depth (test/query-check.test.ts
// proves it).

// ---------------------------------------------------------------------------
// Limits and names
// ---------------------------------------------------------------------------

export const REPORT_LIMITS = {
  /** Order lines per "read orders page" step. One page is well under a step result's 1 MiB. */
  pageLines: 1_000,
  /** Pages per run: 50,000 order lines a year. More than that is refused rather than run for hours. */
  maxPages: 50,
  /** Products and customers listed in the saved report; the rest are counted. */
  top: 10,
} as const;

/** The event approve_report sends and the "wait for approval" step waits for. */
export const APPROVAL_EVENT = "approval";

/** How long a saved report waits for an admin's approval before it expires. */
export const APPROVAL_TIMEOUT = "7 days";

/** The id of a report run, which is also its Workflow instance id: RPT- and 8 letters or digits. */
export const REPORT_ID = /^RPT-[A-Z0-9]{8}$/;

/** A short readable report id, such as RPT-7KQ2M9XA. Unguessable is nice, but the company check is what protects a run. */
export function newReportId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `RPT-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

// ---------------------------------------------------------------------------
// What the Workflow is started with, and the approval event
// ---------------------------------------------------------------------------

/** The Workflow's params: the tenant envelope from the verified request, and the year. Nothing else. */
export interface ReportParams {
  v: 1;
  envelope: TenantEnvelope;
  year: number;
}

const Id = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
export const ReportParamsSchema = z.strictObject({
  v: z.literal(1),
  envelope: z.strictObject({ orgId: Id, userId: Id, requestId: z.string().max(100) }),
  year: z.number().int().min(2000).max(2100),
});

/**
 * What approve_report sends. Only the approver: the company is never in the
 * event, it comes from the run's own params, so an approval can't point a
 * run at another company.
 */
export interface ApprovalPayload {
  v: 1;
  approverId: string;
  requestId: string;
}
export const ApprovalPayloadSchema = z.strictObject({ v: z.literal(1), approverId: Id, requestId: z.string().max(100) });

// ---------------------------------------------------------------------------
// Reading a year of orders in pages
// ---------------------------------------------------------------------------

/** Where the next page starts: after this order line. Order ids and product ids, as text (bigint). */
export interface PageCursor {
  orderId: string;
  productId: string;
}
export const FIRST_PAGE: PageCursor = { orderId: "0", productId: "0" };

/** One order line, kept small because every page is saved in the Workflow's state. */
export interface ReportLine {
  /** order_ref */
  o: string;
  /** month, 1 to 12 */
  m: number;
  /** product name */
  p: string;
  /** customer name */
  c: string;
  /** quantity */
  q: number;
  /** line total in paisa (hundredths of a rupee), so sums are exact */
  v: number;
}

export interface OrdersPage {
  lines: ReportLine[];
  /** Where the next page starts, or null when this was the last page. */
  next: PageCursor | null;
}

/**
 * One page of the year's order lines, in a fixed order (order id, then
 * product id), starting after `after`. Keyset paging, not OFFSET: a retried
 * step asks for exactly the same page and gets the same lines, and an order
 * added meanwhile can't shift a line onto two pages.
 */
export async function readOrdersPage(query: Query, org: string, year: number, after: PageCursor, size: number = REPORT_LIMITS.pageLines): Promise<OrdersPage> {
  const rows = await query<{ order_id: string; product_id: string; o: string; m: number; p: string; c: string; q: number; v: string }>(
    `SELECT i.order_id::text, i.product_id::text, o.order_ref AS o,
            extract(month FROM o.order_date)::int AS m, p.name AS p, c.name AS c,
            i.quantity AS q, round(i.quantity * i.unit_price * 100)::bigint::text AS v
     FROM order_items AS i
     JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
     JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE i.org_id = $1 AND o.org_id = $1 AND p.org_id = $1 AND c.org_id = $1
       AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)
       AND (i.order_id, i.product_id) > ($3::bigint, $4::bigint)
     ORDER BY i.order_id, i.product_id
     LIMIT $5`,
    [org, year, after.orderId, after.productId, size],
  );
  const last = rows.at(-1);
  return {
    lines: rows.map((r) => ({ o: r.o, m: r.m, p: r.p, c: r.c, q: r.q, v: Number(r.v) })),
    next: rows.length === size && last ? { orderId: last.order_id, productId: last.product_id } : null,
  };
}

// ---------------------------------------------------------------------------
// Computing the totals
// ---------------------------------------------------------------------------

export interface ReportTotals {
  year: number;
  /** Rupees, rounded to paisa. */
  revenue: number;
  orders: number;
  units: number;
  /** Every month of the year, January first, including empty ones. */
  by_month: { month: string; revenue: number; orders: number }[];
  /** The top products by revenue. */
  by_product: { product: string; revenue: number; units: number }[];
  products: number;
  /** The top customers by revenue. */
  by_customer: { customer: string; revenue: number; orders: number }[];
  customers: number;
}

const rupees = (paisa: number) => Math.round(paisa) / 100;

/**
 * Totals by month, product and customer. A pure function of the lines: no
 * clock, no randomness, no database, so running it twice (a retry, or a
 * replay after a crash) always gives the same report. Ties are broken by
 * name so the order is fixed too.
 */
export function computeTotals(year: number, lines: ReportLine[]): ReportTotals {
  const months = Array.from({ length: 12 }, () => ({ paisa: 0, orders: new Set<string>() }));
  const products = new Map<string, { paisa: number; units: number }>();
  const customers = new Map<string, { paisa: number; orders: Set<string> }>();
  const orders = new Set<string>();
  let paisa = 0;
  let units = 0;
  for (const line of lines) {
    paisa += line.v;
    units += line.q;
    orders.add(line.o);
    const month = months[line.m - 1];
    if (month) {
      month.paisa += line.v;
      month.orders.add(line.o);
    }
    const product = products.get(line.p) ?? { paisa: 0, units: 0 };
    product.paisa += line.v;
    product.units += line.q;
    products.set(line.p, product);
    const customer = customers.get(line.c) ?? { paisa: 0, orders: new Set<string>() };
    customer.paisa += line.v;
    customer.orders.add(line.o);
    customers.set(line.c, customer);
  }
  const byRevenue = <T extends { paisa: number }>(a: [string, T], b: [string, T]) => b[1].paisa - a[1].paisa || a[0].localeCompare(b[0]);
  return {
    year,
    revenue: rupees(paisa),
    orders: orders.size,
    units,
    by_month: months.map((m, i) => ({ month: `${year}-${String(i + 1).padStart(2, "0")}`, revenue: rupees(m.paisa), orders: m.orders.size })),
    by_product: [...products]
      .sort(byRevenue)
      .slice(0, REPORT_LIMITS.top)
      .map(([product, p]) => ({ product, revenue: rupees(p.paisa), units: p.units })),
    products: products.size,
    by_customer: [...customers]
      .sort(byRevenue)
      .slice(0, REPORT_LIMITS.top)
      .map(([customer, c]) => ({ customer, revenue: rupees(c.paisa), orders: c.orders.size })),
    customers: customers.size,
  };
}

// ---------------------------------------------------------------------------
// The report row
// ---------------------------------------------------------------------------

export type ReportStatus = "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";

/** Records a new run, before its Workflow instance is created, so the run always has an owner company. */
export async function recordReportStart(query: Query, org: string, reportId: string, startedBy: string, year: number): Promise<void> {
  await query(`INSERT INTO sales_reports (org_id, report_id, year, started_by) VALUES ($1, $2, $3, $4)`, [org, reportId, year, startedBy]);
}

/** Notes which step a running report is on. Changes nothing once it has stopped. */
export async function markStep(query: Query, org: string, reportId: string, step: string): Promise<void> {
  await query(`UPDATE sales_reports SET current_step = $3 WHERE org_id = $1 AND report_id = $2 AND status = 'running'`, [
    org,
    reportId,
    step.slice(0, 100),
  ]);
}

/**
 * Saves the totals and moves the report to awaiting_approval. Idempotent: it
 * updates the run's one row, keyed by (org_id, report_id), to the same values
 * every time, and never touches a report that has already been published or
 * stopped. Returns the report's status afterwards (null if there is no such report).
 */
export async function saveReport(query: Query, org: string, reportId: string, totals: ReportTotals): Promise<ReportStatus | null> {
  await query(
    `UPDATE sales_reports
     SET totals = $3::jsonb, status = 'awaiting_approval', current_step = 'wait for approval', saved_at = coalesce(saved_at, now())
     WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [org, reportId, JSON.stringify(totals)],
  );
  return statusOf(query, org, reportId);
}

/**
 * Publishes a report that is awaiting approval. Idempotent: a retry finds it
 * already published and changes nothing. Returns the status afterwards.
 */
export async function publishReport(query: Query, org: string, reportId: string, approvedBy: string): Promise<ReportStatus | null> {
  await query(
    `UPDATE sales_reports
     SET status = 'published', approved_by = $3, current_step = 'publish', finished_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [org, reportId, approvedBy],
  );
  return statusOf(query, org, reportId);
}

/** Ends a report that hasn't finished: refused, expired or failed, with the reason the user reads. */
export async function stopReport(
  query: Query,
  org: string,
  reportId: string,
  status: "refused" | "expired" | "failed",
  step: string,
  reason: string,
): Promise<ReportStatus | null> {
  await query(
    `UPDATE sales_reports SET status = $3, current_step = $4, stop_reason = $5, finished_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [org, reportId, status, step.slice(0, 100), reason.slice(0, 500)],
  );
  return statusOf(query, org, reportId);
}

async function statusOf(query: Query, org: string, reportId: string): Promise<ReportStatus | null> {
  const [row] = await query<{ status: ReportStatus }>(`SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2`, [org, reportId]);
  return row?.status ?? null;
}

export interface ReportRow {
  report_id: string;
  year: number;
  started_by: string;
  status: ReportStatus;
  current_step: string;
  stop_reason: string | null;
  totals: ReportTotals | null;
  approved_by: string | null;
  started_at: string;
  finished_at: string | null;
}

const COLUMNS = `report_id, year, started_by, status, current_step, stop_reason, totals, approved_by,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
  to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at`;

/** One of the company's reports, or null: another company's report looks exactly like one that doesn't exist. */
export async function getReport(query: Query, org: string, reportId: string): Promise<ReportRow | null> {
  const [row] = await query<ReportRow & Record<string, unknown>>(`SELECT ${COLUMNS} FROM sales_reports WHERE org_id = $1 AND report_id = $2`, [org, reportId]);
  return row ?? null;
}

/** The company's latest reports, newest first. */
export async function recentReports(query: Query, org: string, limit: number): Promise<ReportRow[]> {
  return query<ReportRow & Record<string, unknown>>(`SELECT ${COLUMNS} FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC, report_id LIMIT $2`, [org, limit]);
}
