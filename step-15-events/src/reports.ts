import { z } from "zod";
import type { Query } from "./db";
import type { TenantEnvelope } from "./tenant";

// Sales reports (step 13, run as MCP tasks from step 14): everything except
// the Workflow class (src/report-workflow.ts), the tools (src/report-tools.ts)
// and the task methods (src/tasks.ts). The SQL here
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

/** A report longer than this many months waits for the user to confirm it (step 14). */
export const CONFIRM_ABOVE_MONTHS = 12;

/** The longest period one report may cover. */
export const MAX_MONTHS = 24;

/** The event tasks/update (or a decline) sends and the "wait for confirmation" step waits for. */
export const CONFIRM_EVENT = "confirmation";

/** How long a large report waits for the user's answer before it is cancelled. */
export const CONFIRM_TIMEOUT = "1 day";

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
// The period a report covers (step 14): whole months, from and to inclusive
// ---------------------------------------------------------------------------

/** A month, written YYYY-MM. */
export const MONTH = /^(20\d\d|2100)-(0[1-9]|1[0-2])$/;

/** The first and last month a report covers, both included, such as 2025-07 to 2026-12. */
export interface Period {
  from: string;
  to: string;
}

const monthNumber = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const monthName = (n: number) => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;

/** A calendar year as a period: January to December. */
export const yearPeriod = (year: number): Period => ({ from: `${year}-01`, to: `${year}-12` });

/** A year (as step 13 used) or a period. */
const asPeriod = (p: Period | number): Period => (typeof p === "number" ? yearPeriod(p) : p);

/** How many months a period covers, counting both ends. */
export const monthsIn = (p: Period): number => monthNumber(p.to) - monthNumber(p.from) + 1;

/** Every month of the period, oldest first, as YYYY-MM. */
export function monthList(p: Period): string[] {
  const start = monthNumber(p.from);
  return Array.from({ length: monthsIn(p) }, (_, i) => monthName(start + i));
}

/** Whether the user must confirm the report before it reads anything (more than a year of orders). */
export const needsConfirmation = (p: Period): boolean => monthsIn(p) > CONFIRM_ABOVE_MONTHS;

/** The words for a period, such as "2025-07 to 2026-12 (18 months)". */
export const describePeriod = (p: Period): string => `${p.from} to ${p.to} (${monthsIn(p)} month${monthsIn(p) === 1 ? "" : "s"})`;

/** Why a period can't be reported on, or null if it can. Checked by the tools before anything starts. */
export function periodProblem(p: Period): string | null {
  if (!MONTH.test(p.from) || !MONTH.test(p.to)) return "Months are written YYYY-MM, such as 2026-01.";
  if (monthsIn(p) < 1) return `The period starts (${p.from}) after it ends (${p.to}).`;
  if (monthsIn(p) > MAX_MONTHS) return `One report covers at most ${MAX_MONTHS} months; ${p.from} to ${p.to} is ${monthsIn(p)}. Split it into two reports.`;
  return null;
}

// ---------------------------------------------------------------------------
// What the Workflow is started with, and the events it waits for
// ---------------------------------------------------------------------------

/**
 * The Workflow's params: the tenant envelope from the verified request, the
 * period, and whether the user already confirmed a large report (the two-call
 * fallback for clients without Tasks). Nothing else.
 */
export interface ReportParams {
  v: 2;
  envelope: TenantEnvelope;
  from: string;
  to: string;
  confirmed: boolean;
}

const Id = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
export const ReportParamsSchema = z
  .strictObject({
    v: z.literal(2),
    envelope: z.strictObject({ orgId: Id, userId: Id, requestId: z.string().max(100) }),
    from: z.string().regex(MONTH),
    to: z.string().regex(MONTH),
    confirmed: z.boolean(),
  })
  .refine((p) => periodProblem(p) === null, "the period doesn't fit");

/**
 * The user's answer to "run this large report?", sent by tasks/update after
 * the server has checked the caller started the task. The Workflow checks the
 * user again: it must be the starter, and still a member, when it arrives.
 */
export interface ConfirmationPayload {
  v: 1;
  userId: string;
  accepted: boolean;
  requestId: string;
}
export const ConfirmationPayloadSchema = z.strictObject({ v: z.literal(1), userId: Id, accepted: z.boolean(), requestId: z.string().max(100) });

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
  /** the month within the period: 1 for its first month (for a calendar year, 1 is January) */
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

/** The period's first day and the day after its last month, as SQL date literals. */
const bounds = (p: Period) => [`${p.from}-01`, `${monthName(monthNumber(p.to) + 1)}-01`] as const;

/**
 * How many order lines the period has: the size the confirmation form states,
 * and how progress knows how many pages there will be.
 */
export async function countOrderLines(query: Query, org: string, period: Period): Promise<number> {
  const [start, end] = bounds(period);
  const [row] = await query<{ lines: string }>(
    `SELECT count(*)::text AS lines
     FROM order_items AS i
     JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
     WHERE i.org_id = $1 AND o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`,
    [org, start, end],
  );
  return Number(row?.lines ?? 0);
}

/** How many "read orders page" steps a period of this many lines takes (at least one). */
export const pagesFor = (lines: number): number => Math.max(1, Math.ceil(lines / REPORT_LIMITS.pageLines));

/**
 * One page of the period's order lines, in a fixed order (order id, then
 * product id), starting after `after`. Keyset paging, not OFFSET: a retried
 * step asks for exactly the same page and gets the same lines, and an order
 * added meanwhile can't shift a line onto two pages. A year (a number) means
 * that calendar year, as in step 13.
 */
export async function readOrdersPage(
  query: Query,
  org: string,
  periodOrYear: Period | number,
  after: PageCursor,
  size: number = REPORT_LIMITS.pageLines,
): Promise<OrdersPage> {
  const period = asPeriod(periodOrYear);
  const [start, end] = bounds(period);
  const rows = await query<{ order_id: string; product_id: string; o: string; m: number; p: string; c: string; q: number; v: string }>(
    `SELECT i.order_id::text, i.product_id::text, o.order_ref AS o,
            ((extract(year FROM o.order_date)::int * 12 + extract(month FROM o.order_date)::int)
              - (extract(year FROM $2::date)::int * 12 + extract(month FROM $2::date)::int) + 1) AS m,
            p.name AS p, c.name AS c,
            i.quantity AS q, round(i.quantity * i.unit_price * 100)::bigint::text AS v
     FROM order_items AS i
     JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
     JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE i.org_id = $1 AND o.org_id = $1 AND p.org_id = $1 AND c.org_id = $1
       AND o.order_date >= $2::date AND o.order_date < $3::date
       AND (i.order_id, i.product_id) > ($4::bigint, $5::bigint)
     ORDER BY i.order_id, i.product_id
     LIMIT $6`,
    [org, start, end, after.orderId, after.productId, size],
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
  /** The year of the period's last month (step 13 reports were one calendar year). */
  year: number;
  /** The period, YYYY-MM, both included. */
  from: string;
  to: string;
  /** Rupees, rounded to paisa. */
  revenue: number;
  orders: number;
  units: number;
  /** Every month of the period, oldest first, including empty ones. */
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
export function computeTotals(periodOrYear: Period | number, lines: ReportLine[]): ReportTotals {
  const period = asPeriod(periodOrYear);
  const names = monthList(period);
  const months = names.map(() => ({ paisa: 0, orders: new Set<string>() }));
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
    year: Number(period.to.slice(0, 4)),
    from: period.from,
    to: period.to,
    revenue: rupees(paisa),
    orders: orders.size,
    units,
    by_month: months.map((m, i) => ({ month: names[i] ?? "?", revenue: rupees(m.paisa), orders: m.orders.size })),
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

export type ReportStatus = "running" | "awaiting_confirmation" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled";

/** The statuses a report can still move on from (everything else is final). */
export const UNFINISHED: readonly ReportStatus[] = ["running", "awaiting_confirmation", "awaiting_approval"];

/**
 * Records a new run, before its Workflow instance is created, so the run
 * always has an owner company. A year (a number) means that calendar year.
 */
export async function recordReportStart(query: Query, org: string, reportId: string, startedBy: string, periodOrYear: Period | number): Promise<void> {
  const period = asPeriod(periodOrYear);
  await query(
    `INSERT INTO sales_reports (org_id, report_id, year, started_by, period_start, period_end)
     VALUES ($1, $2, $3, $4, $5::date, $6::date)`,
    [org, reportId, Number(period.to.slice(0, 4)), startedBy, `${period.from}-01`, `${period.to}-01`],
  );
}

/** Notes which step a running report is on. Changes nothing once it has stopped. */
export async function markStep(query: Query, org: string, reportId: string, step: string): Promise<void> {
  await query(`UPDATE sales_reports SET current_step = $3, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND status = 'running'`, [
    org,
    reportId,
    step.slice(0, 100),
  ]);
}

/** Records how many order lines the period has (the "measure period" step). Same value on a retry. */
export async function recordSize(query: Query, org: string, reportId: string, lines: number): Promise<void> {
  await query(
    `UPDATE sales_reports SET order_lines = $3, current_step = 'measure period', updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [org, reportId, lines],
  );
}

/**
 * Moves a running report to awaiting_confirmation: the task's input_required.
 * Idempotent: a retry finds it already waiting and changes nothing. Returns
 * the status afterwards, so a report cancelled meanwhile isn't brought back.
 */
export async function askConfirmation(query: Query, org: string, reportId: string): Promise<ReportStatus | null> {
  await query(
    `UPDATE sales_reports SET status = 'awaiting_confirmation', current_step = 'wait for confirmation', updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
    [org, reportId],
  );
  return statusOf(query, org, reportId);
}

/** The user confirmed: back to running. Idempotent, and never revives a cancelled report. */
export async function resumeAfterConfirmation(query: Query, org: string, reportId: string): Promise<ReportStatus | null> {
  await query(
    `UPDATE sales_reports SET status = 'running', current_step = 'confirmed', updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_confirmation'`,
    [org, reportId],
  );
  return statusOf(query, org, reportId);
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
     SET totals = $3::jsonb, status = 'awaiting_approval', current_step = 'wait for approval', saved_at = coalesce(saved_at, now()), updated_at = now()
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
     SET status = 'published', approved_by = $3, current_step = 'publish', finished_at = now(), updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [org, reportId, approvedBy],
  );
  return statusOf(query, org, reportId);
}

/**
 * Ends a report that hasn't finished: refused, expired, failed or cancelled,
 * with the reason the user reads. Only an unfinished report moves, so a
 * report that was cancelled can never be saved or published afterwards, even
 * by a step that was already running when the user cancelled.
 */
export async function stopReport(
  query: Query,
  org: string,
  reportId: string,
  status: "refused" | "expired" | "failed" | "cancelled",
  step: string,
  reason: string,
): Promise<ReportStatus | null> {
  await query(
    `UPDATE sales_reports SET status = $3, current_step = $4, stop_reason = $5, finished_at = now(), updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`,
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
  /** YYYY-MM; rows from step 13 cover their whole year. */
  period_from: string;
  period_to: string;
  /** Null until the "measure period" step has counted them. */
  order_lines: number | null;
  started_by: string;
  status: ReportStatus;
  current_step: string;
  stop_reason: string | null;
  totals: ReportTotals | null;
  approved_by: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
}

const COLUMNS = `report_id, year, started_by, status, current_step, stop_reason, totals, approved_by, order_lines,
  to_char(coalesce(period_start, make_date(year, 1, 1)), 'YYYY-MM') AS period_from,
  to_char(coalesce(period_end, make_date(year, 12, 1)), 'YYYY-MM') AS period_to,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
  to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

/** One of the company's reports, or null: another company's report looks exactly like one that doesn't exist. */
export async function getReport(query: Query, org: string, reportId: string): Promise<ReportRow | null> {
  const [row] = await query<ReportRow & Record<string, unknown>>(`SELECT ${COLUMNS} FROM sales_reports WHERE org_id = $1 AND report_id = $2`, [org, reportId]);
  return row ?? null;
}

/** The company's latest reports, newest first. */
export async function recentReports(query: Query, org: string, limit: number): Promise<ReportRow[]> {
  return query<ReportRow & Record<string, unknown>>(`SELECT ${COLUMNS} FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC, report_id LIMIT $2`, [org, limit]);
}
