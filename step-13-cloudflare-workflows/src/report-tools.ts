import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalPayload,
  REPORT_ID,
  type ReportParams,
  type ReportRow,
  getReport,
  newReportId,
  recentReports,
  recordReportStart,
  stopReport,
} from "./reports";
import { type Tenant, envelopeFor, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, forbidden, recoverable, toolError } from "./tool-helpers";
import type { WriteLimit } from "./write-limit";

// Year-end sales reports (step 13): the tools that drive the
// generate_sales_report Workflow (src/report-workflow.ts).
//
//   start_sales_report  records the run in Neon, starts a Workflow instance
//                       with the same id and the tenant envelope as its
//                       params, and answers at once with the report id.
//   get_report_status   the step a run is on, any error with what to do next,
//                       and a short summary once the report is saved.
//   approve_report      admin only: sends the approval event to a run of the
//                       caller's own company that is waiting for approval.
//
// Every lookup is by (caller's company, report id), through the tenant
// router, so another company's run looks exactly like one that doesn't exist,
// and the Workflow binding is only touched after that lookup has found the run
// in the caller's company. No tool takes a company or user id.

/** How many runs get_report_status lists when no id is given. */
const LISTED = 5;

const ReportIdInput = z.string().regex(REPORT_ID, "a report id looks like RPT-7KQ2M9XA");

const Summary = z
  .object({
    revenue: z.number().describe("PKR"),
    orders: z.number(),
    units: z.number(),
    best_month: z.string().nullable(),
    top_products: z.array(z.object({ product: z.string(), revenue: z.number() })),
    top_customers: z.array(z.object({ customer: z.string(), revenue: z.number() })),
  })
  .nullable();

const ReportView = z.object({
  report_id: z.string(),
  year: z.number(),
  status: z
    .enum(["running", "awaiting_approval", "published", "refused", "expired", "failed"])
    .describe("running: reading and computing. awaiting_approval: saved, waiting for a company admin's approve_report. published: done. refused, expired, failed: stopped; see error."),
  current_step: z.string().describe("The Workflow step the run is on, or ended on."),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  error: z.string().nullable().describe("Why the run stopped, in plain words, or null."),
  next_step: z.string().describe("What to do next."),
  summary: Summary.describe("A short summary of the saved report: totals and the top three products and customers. Null until it is saved."),
});
type ReportViewT = z.infer<typeof ReportView>;

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** Shapes a report row for the model: the status, the step, and only a short summary, never the saved pages. */
export function viewOf(row: ReportRow, workflowError: string | null): ReportViewT {
  // The row says running but the instance itself failed or was stopped (for
  // example a step that failed every retry and couldn't record it).
  const status = workflowError && (row.status === "running" || row.status === "awaiting_approval") ? "failed" : row.status;
  const error = status === row.status ? row.stop_reason : workflowError;
  const t = row.totals;
  const best = t?.by_month.reduce((a, b) => (b.revenue > a.revenue ? b : a));
  const next = {
    running: "Still running: check again with get_report_status in a few seconds.",
    awaiting_approval: "Saved. A company admin must call approve_report with this report_id to publish it.",
    published: "Done: the report is published.",
    refused: "Stopped. Start a new report with start_sales_report if it is still needed.",
    expired: "Stopped. Start a new report with start_sales_report if it is still needed.",
    failed: "Stopped. Start a new report with start_sales_report; if it fails again, tell the user the report service has a problem.",
  }[status];
  return {
    report_id: row.report_id,
    year: row.year,
    status,
    current_step: row.current_step,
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
          top_products: t.by_product.slice(0, 3).map(({ product, revenue }) => ({ product, revenue })),
          top_customers: t.by_customer.slice(0, 3).map(({ customer, revenue }) => ({ customer, revenue })),
        }
      : null,
  };
}

function describe(view: ReportViewT): string {
  const lines = [`Report ${view.report_id} (${view.year}): ${view.status}, step "${view.current_step}".`];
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

export function registerReportTools(server: McpServer, workflow: Workflow<ReportParams>, data: TenantData, tenant: Tenant, limited: WriteLimit): void {
  const org = tenant.orgId;

  /** The instance's own failure, if it failed or was stopped; null if it is fine or can't be read. */
  async function workflowError(reportId: string): Promise<string | null> {
    try {
      const { status } = await (await workflow.get(reportId)).status();
      if (status === "errored") return "The report failed after several tries (a server problem). Nothing was published; start a new report.";
      if (status === "terminated") return "The report was stopped by an operator. Nothing was published; start a new report.";
    } catch {
      // Gone (run history is kept 3 days on the Free plan) or unreachable: the row is the record.
    }
    return null;
  }

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building the year-end sales report for the signed-in user's company, in the background. It reads every order of the year, " +
        "totals revenue by month, product and customer, saves the report, then waits for a company admin to approve it before it is published. " +
        "Answers at once with a report_id; it does not wait for the report. Then call get_report_status with that report_id to follow it " +
        "(usually saved within a minute), and an admin calls approve_report to publish it. Any member can start one.",
      inputSchema: z.strictObject({
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year to report on, such as 2026. Leave out for the current year."),
      }),
      outputSchema: z.object({
        report_id: z.string().describe("Pass this to get_report_status and approve_report."),
        year: z.number(),
        status: z.literal("running"),
      }),
      annotations: {
        title: "Start a year-end sales report",
        readOnlyHint: false,
        // It adds a report and changes no sales data.
        destructiveHint: false,
        // Each call starts a new run.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    limited(
      "start_sales_report",
      recoverable(tenant, "start_sales_report", async ({ year }) => {
        const reportYear = year ?? new Date().getUTCFullYear();
        const reportId = newReportId();
        // The row first: the run belongs to this company before it exists.
        await data.run((query) => recordReportStart(query, org, reportId, tenant.userId, reportYear), { write: true });
        try {
          // The tenant envelope from this verified request is the run's params.
          await workflow.create({ id: reportId, params: { v: 1, envelope: envelopeFor(tenant), year: reportYear } });
        } catch (error) {
          console.error(JSON.stringify({ ...logFields(tenant), event: "report_start_failed", reportId, error: error instanceof Error ? error.name : "unknown" }));
          await data.run((query) => stopReport(query, org, reportId, "failed", "starting", "The report couldn't be started (a server problem)."), { write: true });
          return toolError(`Report ${reportId} couldn't be started: the background job service didn't accept it (a server problem). Nothing was changed. Try again in a minute.`);
        }
        console.log(JSON.stringify({ ...logFields(tenant), event: "report_started", reportId, year: reportYear }));
        return {
          content: [
            {
              type: "text",
              text: `Report ${reportId} for ${reportYear} started in the background. Call get_report_status with report_id "${reportId}" to follow it; once it is saved, a company admin approves it with approve_report.`,
            },
          ],
          structuredContent: { report_id: reportId, year: reportYear, status: "running" as const },
        };
      }),
    ),
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Check a year-end sales report of the signed-in user's company: its status, the step it is on, why it stopped if it did, what to do next, " +
        "and, once saved, a short summary (revenue, orders, best month, top three products and customers). " +
        `Leave report_id out to list the company's ${LISTED} latest reports. A running report is still working: check again in a few seconds. Changes nothing.`,
      inputSchema: z.strictObject({
        report_id: ReportIdInput.optional().describe("The report_id start_sales_report returned. Leave out to list the latest reports."),
      }),
      outputSchema: z.object({ reports: z.array(ReportView) }),
      annotations: { title: "Check a sales report", ...READ_ONLY },
    },
    recoverable(tenant, "get_report_status", async ({ report_id }) => {
      if (!report_id) {
        const rows = await data.run((query) => recentReports(query, org, LISTED));
        const reports = rows.map((row) => viewOf(row, null));
        const text = reports.length
          ? ["Your company's latest reports, newest first:", ...reports.map((r) => `- ${r.report_id} (${r.year}, started ${r.started_at}): ${r.status}, step "${r.current_step}"`)].join("\n")
          : "Your company has no sales reports yet. Start one with start_sales_report.";
        return { content: [{ type: "text", text }], structuredContent: { reports } };
      }
      const row = await data.run((query) => getReport(query, org, report_id));
      // The same words for another company's report and for none at all.
      if (!row) return toolError(`No report ${report_id} in this company. Call get_report_status without report_id to list your company's reports.`);
      const failure = row.status === "running" || row.status === "awaiting_approval" ? await workflowError(report_id) : null;
      const view = viewOf(row, failure);
      return { content: [{ type: "text", text: describe(view) }], structuredContent: { reports: [view] } };
    }),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a saved year-end sales report of the signed-in user's company so it is published. Only company admins can approve. " +
        "Works only on a report whose status is awaiting_approval (check with get_report_status). " +
        "The report publishes a few seconds later; just before it does, the server checks again that you are still an admin and that the person who started it is still a member. " +
        "Confirm with the user before approving: publishing can't be undone.",
      inputSchema: z.strictObject({ report_id: ReportIdInput.describe("The report to approve.") }),
      outputSchema: z.object({ report_id: z.string(), status: z.literal("approval_sent") }),
      annotations: {
        title: "Approve a sales report",
        readOnlyHint: false,
        destructiveHint: false,
        // Approving twice is the same as approving once.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited(
      "approve_report",
      recoverable(tenant, "approve_report", async ({ report_id }) => {
        if (tenant.role !== "admin") return forbidden("approve_report", tenant.role, "approve and publish a sales report");
        const row = await data.run((query) => getReport(query, org, report_id));
        if (!row) return toolError(`No report ${report_id} in this company. Call get_report_status without report_id to list your company's reports.`);
        if (row.status === "running") return toolError(`Report ${report_id} isn't ready to approve yet (step "${row.current_step}"). Check get_report_status again in a few seconds.`);
        if (row.status === "published") return toolError(`Report ${report_id} is already published. Nothing to do.`);
        if (row.status !== "awaiting_approval") return toolError(`Report ${report_id} can't be approved: it has stopped (${row.status}). ${row.stop_reason ?? ""} Start a new report if it is still needed.`.trim());

        // Only the approver goes in the event; the run takes its company from its own params.
        const payload: ApprovalPayload = { v: 1, approverId: tenant.userId, requestId: tenant.requestId };
        try {
          await (await workflow.get(report_id)).sendEvent({ type: APPROVAL_EVENT, payload });
        } catch (error) {
          console.error(JSON.stringify({ ...logFields(tenant), event: "report_approval_failed", reportId: report_id, error: error instanceof Error ? error.name : "unknown" }));
          return toolError(`The approval for ${report_id} couldn't be delivered (a server problem, or the report waited more than ${APPROVAL_TIMEOUT}). Check get_report_status; if it is still awaiting_approval, try again in a minute.`);
        }
        console.log(JSON.stringify({ ...logFields(tenant), event: "report_approved", reportId: report_id }));
        return {
          content: [{ type: "text", text: `Approval sent for report ${report_id}. It publishes in a few seconds; call get_report_status to confirm it shows "published".` }],
          structuredContent: { report_id, status: "approval_sent" as const },
        };
      }),
    ),
  );
}
