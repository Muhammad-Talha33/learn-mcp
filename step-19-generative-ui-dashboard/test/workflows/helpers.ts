import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { APPROVAL_EVENT, CONFIRM_EVENT, type Period, type ReportParams, newReportId, yearPeriod } from "../../src/reports";
import { type DatabaseBinding, type ToolResult, callTool, sql } from "../mcp";

// Helpers for the report Workflow tests: start a run as start_sales_report
// does, follow it, and read back the one report row it keeps in Neon.

export interface Who {
  token: string;
  orgId: string;
  userId: string;
  db?: DatabaseBinding;
}

export async function who(token: string, db?: DatabaseBinding): Promise<Who> {
  const me = (await callTool(token, "whoami")).structuredContent as { orgId: string; userId: string };
  return { token, orgId: me.orgId, userId: me.userId, db };
}

export type Status = "running" | "awaiting_confirmation" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled";

export interface ReportState {
  status: Status;
  current_step: string;
  stop_reason: string | null;
  approved_by: string | null;
  revenue: number | null;
  rows: number;
}

/** The run's report row, read straight from Neon as the owner, and how many rows the id has. */
export async function reportState(company: Pick<Who, "orgId" | "db">, reportId: string): Promise<ReportState | undefined> {
  const rows = await sql<Omit<ReportState, "rows">>(
    `SELECT status, current_step, stop_reason, approved_by, (totals->>'revenue')::float8 AS revenue
     FROM sales_reports WHERE org_id = $1 AND report_id = $2`,
    [company.orgId, reportId],
    { org: company.orgId, db: company.db },
  );
  return rows[0] ? { ...rows[0], rows: rows.length } : undefined;
}

/** Waits until the report row reaches one of `statuses` (the Workflow runs in the background). */
export async function waitForReport(company: Pick<Who, "orgId" | "db">, reportId: string, statuses: Status[], timeoutMs = 75_000): Promise<ReportState> {
  const deadline = Date.now() + timeoutMs;
  let last: ReportState | undefined;
  while (Date.now() < deadline) {
    last = await reportState(company, reportId);
    if (last && statuses.includes(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`report ${reportId} never reached ${statuses.join(" or ")}; last seen ${JSON.stringify(last)}`);
}

/** Starts a report through the fallback tool and returns its id. */
export async function startReport(user: Who, period: Period = yearPeriod(2026), confirmed = false): Promise<string> {
  const started = await callTool(user.token, "start_sales_report", { ...period, ...(confirmed ? { confirmed } : {}) });
  expect(started.isError ?? false, started.content[0]?.text).toBe(false);
  return (started.structuredContent as { report_id: string }).report_id;
}

/**
 * Starts a run the way start_sales_report does, but for any envelope, so a
 * test can start one for someone who isn't (or is no longer) a member.
 */
export async function startRunFor(
  envelope: { orgId: string; userId: string },
  db?: DatabaseBinding,
  period: Period = yearPeriod(2026),
  confirmed = false,
): Promise<string> {
  const reportId = newReportId();
  const year = Number(period.to.slice(0, 4));
  await sql(
    `INSERT INTO sales_reports (org_id, report_id, year, started_by, period_start, period_end)
     VALUES ($1, $2, $3, $4, to_date($5, 'YYYY-MM'), to_date($6, 'YYYY-MM'))`,
    [envelope.orgId, reportId, year, envelope.userId, period.from, period.to],
    { org: envelope.orgId, db },
  );
  const params: ReportParams = { v: 2, envelope: { ...envelope, requestId: `test-${reportId}` }, ...period, confirmed };
  await env.SALES_REPORTS.create({ id: reportId, params });
  return reportId;
}

/** Delivers an approval event to a run, exactly as approve_report sends it. */
export async function sendApproval(reportId: string, approverId: string): Promise<void> {
  await (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload: { v: 1, approverId, requestId: `test-approve-${reportId}` } });
}

/** Answers a run's confirmation, exactly as tasks/update sends it. */
export async function sendConfirmation(reportId: string, userId: string, accepted: boolean): Promise<void> {
  await (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: CONFIRM_EVENT, payload: { v: 1, userId, accepted, requestId: `test-confirm-${reportId}` } });
}

/** The company's revenue for the year, straight from the order lines. */
export async function revenueFor(company: Pick<Who, "orgId" | "db">, year = 2026): Promise<number> {
  const [row] = await sql<{ revenue: number }>(
    `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue
     FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
     WHERE i.org_id = $1 AND o.order_date >= make_date($2, 1, 1) AND o.order_date < make_date($2 + 1, 1, 1)`,
    [company.orgId, year],
    { org: company.orgId, db: company.db },
  );
  return row?.revenue ?? 0;
}

export const text = (result: ToolResult) => result.content[0]?.text ?? "";
