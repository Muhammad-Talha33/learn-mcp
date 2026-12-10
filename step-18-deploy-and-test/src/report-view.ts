import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ReportRow, monthsIn, pagesFor } from "./reports";

// How a report looks to the model and to the TaskStatus widget: the same view
// for get_report_status (the fallback), for a completed task's result
// (src/tasks.ts) and for the widget (widgets/task-status.tsx). Only a short
// summary, never the saved pages, so a result stays small.

const Summary = z
  .object({
    revenue: z.number().describe("PKR"),
    orders: z.number(),
    units: z.number(),
    best_month: z.string().nullable(),
    by_month: z.array(z.object({ month: z.string(), revenue: z.number() })).describe("Revenue for every month of the period, oldest first."),
    top_products: z.array(z.object({ product: z.string(), revenue: z.number() })),
    top_customers: z.array(z.object({ customer: z.string(), revenue: z.number() })),
  })
  .nullable();

export const STATUSES = ["running", "awaiting_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const;

export const ReportView = z.object({
  report_id: z.string().describe("Also the task id, for clients that track tasks."),
  year: z.number().describe("The year of the period's last month."),
  from: z.string().describe("The first month covered, YYYY-MM."),
  to: z.string().describe("The last month covered, YYYY-MM."),
  months: z.number(),
  order_lines: z.number().nullable().describe("Order lines in the period, once counted."),
  status: z
    .enum(STATUSES)
    .describe(
      "running: reading and computing. awaiting_confirmation: more than a year, waiting for the user to confirm. " +
        "awaiting_approval: saved, waiting for a company admin's approve_report. published: done. refused, expired, failed, cancelled: stopped; see error.",
    ),
  current_step: z.string().describe("The Workflow step the run is on, or ended on."),
  progress: z
    .object({ page: z.number(), pages: z.number() })
    .nullable()
    .describe("While reading orders: the page being read and how many there are. Null otherwise."),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  error: z.string().nullable().describe("Why the run stopped, in plain words, or null."),
  next_step: z.string().describe("What to do next."),
  summary: Summary.describe("A short summary of the saved report: totals, revenue by month and the top three products and customers. Null until it is saved."),
});
export type ReportViewT = z.infer<typeof ReportView>;

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** The page being read, from the progress note the Workflow keeps on the row. */
function progressOf(row: ReportRow): { page: number; pages: number } | null {
  if (row.status !== "running") return null;
  const match = /^read orders page (\d+) of (\d+)$/.exec(row.current_step);
  if (match) return { page: Number(match[1]), pages: Number(match[2]) };
  // Counted but not reading yet: page 0 of however many.
  return row.order_lines === null ? null : { page: 0, pages: pagesFor(row.order_lines) };
}

/** Shapes a report row for the model: the status, the step, and only a short summary, never the saved pages. */
export function viewOf(row: ReportRow, workflowError: string | null): ReportViewT {
  // The row says it is unfinished but the instance itself failed or was
  // stopped (for example a step that failed every retry and couldn't record it).
  const unfinished = row.status === "running" || row.status === "awaiting_confirmation" || row.status === "awaiting_approval";
  const status = workflowError && unfinished ? "failed" : row.status;
  const error = status === row.status ? row.stop_reason : workflowError;
  const t = row.totals;
  const best = t?.by_month.reduce((a, b) => (b.revenue > a.revenue ? b : a));
  const again = "Start a new report with generate_sales_report (or start_sales_report) if it is still needed.";
  const next = {
    running: "Still running: check again in a few seconds (tasks/get, or get_report_status).",
    awaiting_confirmation:
      "Waiting for the user to confirm a report of more than a year. A client that tracks tasks shows them a form; otherwise ask the user, and if they agree call start_sales_report again with the same period and confirmed: true (then cancel this one with cancel_sales_report).",
    awaiting_approval: "Saved. A company admin must call approve_report with this report_id to publish it.",
    published: "Done: the report is published.",
    refused: `Stopped. ${again}`,
    expired: `Stopped. ${again}`,
    cancelled: `Cancelled. ${again}`,
    failed: `Stopped. ${again} If it fails again, tell the user the report service has a problem.`,
  }[status];
  return {
    report_id: row.report_id,
    year: row.year,
    from: row.period_from,
    to: row.period_to,
    months: monthsIn({ from: row.period_from, to: row.period_to }),
    order_lines: row.order_lines,
    status,
    current_step: row.current_step,
    progress: status === "running" ? progressOf(row) : null,
    started_at: row.started_at,
    finished_at: row.finished_at,
    error: error ?? null,
    next_step: next,
    summary: t
      ? {
          revenue: t.revenue,
          orders: t.orders,
          units: t.units,
          best_month: best && best.revenue > 0 ? best.month : null,
          by_month: t.by_month.map(({ month, revenue }) => ({ month, revenue })),
          top_products: t.by_product.slice(0, 3).map(({ product, revenue }) => ({ product, revenue })),
          top_customers: t.by_customer.slice(0, 3).map(({ customer, revenue }) => ({ customer, revenue })),
        }
      : null,
  };
}

/** The view as text, for hosts that read only text. */
export function describeView(view: ReportViewT): string {
  const lines = [`Report ${view.report_id} (${view.from} to ${view.to}): ${view.status}, step "${view.current_step}".`];
  if (view.progress) lines.push(`Reading orders: page ${view.progress.page} of ${view.progress.pages}.`);
  if (view.error) lines.push(view.error);
  if (view.summary) {
    const s = view.summary;
    lines.push(
      `Revenue ${pkr(s.revenue)} from ${s.orders} orders (${s.units} units)${s.best_month ? `; best month ${s.best_month}` : ""}.`,
      `Top products: ${s.top_products.map((p) => `${p.product} ${pkr(p.revenue)}`).join("; ") || "none"}.`,
      `Top customers: ${s.top_customers.map((c) => `${c.customer} ${pkr(c.revenue)}`).join("; ") || "none"}.`,
    );
  }
  lines.push(view.next_step);
  return lines.join("\n");
}

/**
 * One report as a tool result: text plus { reports: [view] }, the shape
 * get_report_status returns, so the TaskStatus widget reads every result the
 * same way. A stopped report is a result the user should read, so isError is
 * set (the spec's "completed with isError", not a failed task).
 */
export function reportResult(row: ReportRow, workflowError: string | null): CallToolResult {
  const view = viewOf(row, workflowError);
  const stopped = view.status === "refused" || view.status === "expired" || view.status === "failed" || view.status === "cancelled";
  return {
    content: [{ type: "text", text: describeView(view) }],
    structuredContent: { reports: [view] },
    ...(stopped ? { isError: true } : {}),
  };
}
