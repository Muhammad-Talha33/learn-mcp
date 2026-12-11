import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalPayload,
  CONFIRM_ABOVE_MONTHS,
  MAX_MONTHS,
  MONTH,
  type Period,
  REPORT_ID,
  type ReportParams,
  countOrderLines,
  describePeriod,
  getReport,
  monthsIn,
  needsConfirmation,
  newReportId,
  periodProblem,
  recentReports,
  recordReportStart,
  stopReport,
  yearPeriod,
} from "./reports";
import { type Confirm, confirmationInputs, withConfirmation } from "./confirm";
import { ReportView, describeView, reportResult, viewOf } from "./report-view";
import { POLL_INTERVAL_MS, TASK_TTL_MS, type TaskWorkflow, cancelReport, clientSupportsTasks, ownReport } from "./tasks";
import { withSpan } from "./observability";
import { type Tenant, envelopeFor, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, forbidden, recoverable, toolError } from "./tool-helpers";
import { widgetMeta } from "./widgets";
import type { WriteLimit } from "./write-limit";

// Sales reports: the tools that drive the generate_sales_report Workflow
// (src/report-workflow.ts).
//
//   generate_sales_report  (step 14) the task-based tool. For a client that
//                       declares the Tasks extension it answers at once with a
//                       task handle (the report id, which is the Workflow
//                       instance id), and the client follows it with
//                       tasks/get (src/tasks.ts). For any other client it
//                       does what start_sales_report does.
//   start_sales_report  (step 13) the fallback for clients without Tasks:
//                       starts the run and answers with the report id.
//   get_report_status   the fallback status check: the step, progress, any
//                       error, what to do next, and a short summary.
//   cancel_sales_report (step 14) the fallback cancel: stops the caller's own
//                       report and terminates its Workflow run.
//   approve_report      admin only: sends the approval event to a run of the
//                       caller's own company that is waiting for approval.
//
// Every lookup is by (caller's company, report id), through the tenant
// router, so another company's run looks exactly like one that doesn't exist,
// and the Workflow binding is only touched after that lookup has found the run
// in the caller's company. No tool takes a company or user id.
//
// A report of more than a year asks the user first. A client with Tasks gets
// an elicitation form through the task's input_required status. A client
// without them gets the plain two-call fallback: the first call states the
// size and starts nothing, and the model calls again with confirmed: true once
// the user has agreed.

/** How many runs get_report_status lists when no id is given. */
const LISTED = 5;

const ReportIdInput = z.string().regex(REPORT_ID, "a report id looks like RPT-7KQ2M9XA");

const Month = z.string().regex(MONTH, "a month looks like 2026-01");

const StartInput = z.strictObject({
  from: Month.optional().describe("The first month to include, YYYY-MM. Leave from and to out for this calendar year, January to December."),
  to: Month.optional().describe(`The last month to include, YYYY-MM. At most ${MAX_MONTHS} months after from. Leave out for the same year's December.`),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      `Only for a period of more than ${CONFIRM_ABOVE_MONTHS} months, and only after the user has agreed to it: set true on the second call. ` +
        "Ignored when your client tracks tasks: then the server asks the user itself.",
    ),
  // Step 20: a report that uses a large share of the company's monthly limit
  // asks the user first (src/metering.ts, with the step 16 confirmation gate);
  // these two fields carry the answer for clients without elicitation.
  ...confirmationInputs,
});
type StartArgs = z.infer<typeof StartInput>;

const StartOutput = z.object({
  status: z.enum(["running", "needs_confirmation"]).describe("running: started. needs_confirmation: nothing started; ask the user, then call again with confirmed: true."),
  report_id: z.string().nullable().describe("Pass this to get_report_status, cancel_sales_report and approve_report. Null when nothing was started."),
  from: z.string(),
  to: z.string(),
  months: z.number(),
  order_lines: z.number().nullable().describe("Order lines in the period, when the server had to count them to ask."),
});

const ANNOTATIONS_START = {
  readOnlyHint: false,
  // It adds a report and changes no sales data.
  destructiveHint: false,
  // Each call starts a new run.
  idempotentHint: false,
  openWorldHint: false,
} as const;

/** The period the arguments ask for: this calendar year by default, one end filling in the other. */
export function periodFrom(args: Pick<StartArgs, "from" | "to">, now = new Date()): Period {
  if (!args.from && !args.to) return yearPeriod(now.getUTCFullYear());
  if (args.from && args.to) return { from: args.from, to: args.to };
  if (args.from) return { from: args.from, to: `${args.from.slice(0, 4)}-12` };
  return { from: `${(args.to as string).slice(0, 4)}-01`, to: args.to as string };
}

export function registerReportTools(
  server: McpServer,
  workflow: Workflow<ReportParams>,
  tasks: TaskWorkflow,
  data: TenantData,
  tenant: Tenant,
  limited: WriteLimit,
  confirm: Confirm,
): void {
  const org = tenant.orgId;

  type Started = { kind: "started"; reportId: string; period: Period } | { kind: "needs_confirmation"; period: Period; lines: number } | { kind: "error"; result: CallToolResult };

  /**
   * Starts a report: the row first (the run belongs to this company before it
   * exists), then the Workflow instance with the same id and the tenant
   * envelope from this verified request as its params. `asksItself` is true
   * when the task's input_required will ask the user, so a large report
   * starts at once and waits inside the Workflow.
   */
  async function start(args: StartArgs, asksItself: boolean): Promise<Started> {
    const period = periodFrom(args);
    const problem = periodProblem(period);
    if (problem) return { kind: "error", result: toolError(`${problem} Nothing was started.`) };

    // The two-call fallback: a large report starts only once the user agreed.
    const confirmed = asksItself ? false : args.confirmed === true;
    if (needsConfirmation(period) && !asksItself && !confirmed) {
      const lines = await data.run((query) => countOrderLines(query, org, period));
      return { kind: "needs_confirmation", period, lines };
    }

    const reportId = newReportId();
    await data.run((query) => recordReportStart(query, org, reportId, tenant.userId, period), { write: true });
    try {
      // Step 17: Workflow binding calls aren't traced by Cloudflare, so they get a span.
      await withSpan("workflow.create", { "stockroom.org": tenant.orgId, "workflow.name": "sales-report", "workflow.instance_id": reportId }, () =>
        workflow.create({ id: reportId, params: { v: 2, envelope: envelopeFor(tenant), from: period.from, to: period.to, confirmed } }),
      );
    } catch (error) {
      console.error(JSON.stringify({ ...logFields(tenant), event: "report_start_failed", reportId, error: error instanceof Error ? error.name : "unknown" }));
      await data.run((query) => stopReport(query, org, reportId, "failed", "starting", "The report couldn't be started (a server problem)."), { write: true });
      return {
        kind: "error",
        result: toolError(`Report ${reportId} couldn't be started: the background job service didn't accept it (a server problem). Nothing was changed. Try again in a minute.`),
      };
    }
    console.log(JSON.stringify({ ...logFields(tenant), event: "report_started", reportId, from: period.from, to: period.to, task: asksItself }));
    return { kind: "started", reportId, period };
  }

  /** The plain result of start(): what start_sales_report, and generate_sales_report for a client without Tasks, answer. */
  function plainResult(started: Exclude<Started, { kind: "error" }>): CallToolResult {
    const { period } = started;
    const months = monthsIn(period);
    if (started.kind === "needs_confirmation") {
      return {
        content: [
          {
            type: "text",
            text:
              `Nothing was started yet: ${describePeriod(period)} is more than a year of orders (${started.lines.toLocaleString("en-US")} order lines), so the user must confirm it first. ` +
              "Tell them the size and ask whether to run it. If they agree, call this tool again with the same from and to and confirmed: true.",
          },
        ],
        structuredContent: { status: "needs_confirmation", report_id: null, from: period.from, to: period.to, months, order_lines: started.lines },
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `Report ${started.reportId} for ${describePeriod(period)} started in the background. Call get_report_status with report_id "${started.reportId}" to follow it; once it is saved, a company admin approves it with approve_report.`,
        },
      ],
      structuredContent: { status: "running", report_id: started.reportId, from: period.from, to: period.to, months, order_lines: null },
    };
  }

  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Build a sales report for the signed-in user's company over a period of whole months (this calendar year by default, at most " +
        `${MAX_MONTHS} months): revenue by month, product and customer. Runs in the background as a task: it answers at once with a task id ` +
        "(the report_id), and your client follows its progress and gets the finished report when it is saved. A period of more than " +
        `${CONFIRM_ABOVE_MONTHS} months asks the user to confirm first. After it is saved, a company admin publishes it with approve_report. ` +
        "Prefer this in clients that track tasks; start_sales_report is the fallback for clients that don't. If your client doesn't track tasks, this works like start_sales_report: follow it with get_report_status. Any member can start one.",
      inputSchema: StartInput,
      // No outputSchema: for a client with Tasks the answer is a task handle
      // (CreateTaskResult), not a result with structured content. The task's
      // final result has the same { reports: [view] } shape as get_report_status.
      annotations: { title: "Generate a sales report", ...ANNOTATIONS_START },
      _meta: widgetMeta("taskStatus"),
    },
    async (args, ctx) => {
      const asTask = clientSupportsTasks(ctx);
      const run = limited(
        "generate_sales_report",
        recoverable(tenant, "generate_sales_report", async (a: StartArgs): Promise<CallToolResult> => {
          const started = await start(a, asTask);
          if (started.kind === "error") return started.result;
          if (!asTask || started.kind !== "started") return plainResult(started);
          // The task handle. The row and the instance exist already, so
          // tasks/get resolves this id before the client can ask (the spec
          // says a task must exist before its CreateTaskResult is returned).
          const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
          const task = {
            resultType: "task",
            taskId: started.reportId,
            status: "working",
            statusMessage: `Started a report for ${describePeriod(started.period)}.`,
            createdAt: now,
            lastUpdatedAt: now,
            ttlMs: TASK_TTL_MS,
            pollIntervalMs: POLL_INTERVAL_MS,
          };
          // The SDK types a tool's return as a CallToolResult; on revision
          // 2026-07-28 a tools/call result may also be a CreateTaskResult
          // (resultType "task"), which the SDK passes through unchanged.
          return task as unknown as CallToolResult;
        }),
      );
      return run(args, ctx);
    },
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      description:
        "Start building a sales report for the signed-in user's company over a period of whole months (this calendar year by default, at most " +
        `${MAX_MONTHS} months), in the background. Use this when your client doesn't track tasks; otherwise prefer generate_sales_report. ` +
        "Answers at once with a report_id; follow it with get_report_status (usually saved within a minute), stop it with cancel_sales_report, " +
        `and a company admin publishes it with approve_report. A period of more than ${CONFIRM_ABOVE_MONTHS} months needs the user's agreement: ` +
        "the first call starts nothing and says how big it is; call again with confirmed: true once they agree. Any member can start one.",
      inputSchema: StartInput,
      // Step 20: or the cost confirmation the guard asks for first (src/metering.ts).
      outputSchema: withConfirmation(StartOutput),
      annotations: { title: "Start a sales report", ...ANNOTATIONS_START },
      _meta: widgetMeta("taskStatus"),
    },
    limited(
      "start_sales_report",
      recoverable(tenant, "start_sales_report", async (args: StartArgs) => {
        const started = await start(args, false);
        return started.kind === "error" ? started.result : plainResult(started);
      }),
    ),
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Check a sales report of the signed-in user's company: its status, the step it is on and its progress, why it stopped if it did, what to do next, " +
        "and, once saved, a short summary (revenue, orders, revenue by month, best month, top three products and customers). " +
        `Leave report_id out to list the company's ${LISTED} latest reports. A running report is still working: check again in a few seconds. Changes nothing.`,
      inputSchema: z.strictObject({
        report_id: ReportIdInput.optional().describe("The report_id generate_sales_report or start_sales_report returned. Leave out to list the latest reports."),
      }),
      outputSchema: z.object({ reports: z.array(ReportView) }),
      annotations: { title: "Check a sales report", ...READ_ONLY },
      _meta: widgetMeta("taskStatus"),
    },
    recoverable(tenant, "get_report_status", async ({ report_id }) => {
      if (!report_id) {
        const rows = await data.run((query) => recentReports(query, org, LISTED));
        const reports = rows.map((row) => viewOf(row, null));
        const text = reports.length
          ? ["Your company's latest reports, newest first:", ...reports.map((r) => `- ${r.report_id} (${r.from} to ${r.to}, started ${r.started_at}): ${r.status}, step "${r.current_step}"`)].join("\n")
          : "Your company has no sales reports yet. Start one with generate_sales_report.";
        return { content: [{ type: "text", text }], structuredContent: { reports } };
      }
      const row = await data.run((query) => getReport(query, org, report_id));
      // The same words for another company's report and for none at all.
      if (!row) return toolError(`No report ${report_id} in this company. Call get_report_status without report_id to list your company's reports.`);
      const unfinished = row.status === "running" || row.status === "awaiting_confirmation" || row.status === "awaiting_approval";
      const failure = unfinished ? await tasks.error(report_id) : null;
      const view = viewOf(row, failure);
      // Not reportResult(): a stopped report is still a successful status check.
      return { content: [{ type: "text", text: describeView(view) }], structuredContent: { reports: [view] } };
    }),
  );

  server.registerTool(
    "cancel_sales_report",
    {
      title: "Cancel a sales report",
      description:
        "Cancel one of the signed-in user's own sales reports that hasn't finished: still running, waiting for confirmation, or saved but not yet approved. " +
        "It stops the background job at once and the report is never published. Only the person who started a report can cancel it. " +
        "Clients that track tasks can use tasks/cancel instead. A cancelled report can't be resumed, only started again, so the server asks the user to confirm by typing the report id (a form, or for clients without forms a confirmation token to send back with what the user typed).",
      inputSchema: z.strictObject({ report_id: ReportIdInput.describe("The report to cancel."), ...confirmationInputs }),
      outputSchema: withConfirmation(z.object({ report_id: z.string(), status: z.literal("cancelled") })),
      annotations: {
        title: "Cancel a sales report",
        readOnlyHint: false,
        // It ends a job for good.
        destructiveHint: true,
        // Cancelling twice is the same as cancelling once (the second call says it has ended).
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited(
      "cancel_sales_report",
      recoverable(tenant, "cancel_sales_report", async ({ report_id, confirmation_token, confirm_text }, ctx) => {
        const row = await ownReport(data, tenant, report_id);
        // The same words for another company's report, a colleague's and none at all.
        if (!row) return toolError(`No report ${report_id} of yours in this company. Call get_report_status without report_id to list your company's reports.`);
        // Step 16: ask only when there is something to cancel; an ended
        // report gets cancelReport's own "nothing to cancel" answer.
        if (row.status === "running" || row.status === "awaiting_confirmation" || row.status === "awaiting_approval") {
          const gate = await confirm(
            ctx,
            { tool: "cancel_sales_report", args: { report_id }, word: report_id, summary: `Report ${report_id} will be cancelled and its background job stopped. It will never be published.` },
            { confirmation_token, confirm_text },
          );
          if (!gate.proceed) return gate.result;
        }
        const refused = await cancelReport(data, tenant, tasks, row, "with cancel_sales_report");
        if (refused) return toolError(refused);
        return {
          content: [{ type: "text", text: `Report ${report_id} is cancelled and its background job stopped. Nothing was published.` }],
          structuredContent: { report_id, status: "cancelled" as const },
        };
      }),
    ),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a saved sales report of the signed-in user's company so it is published. Only company admins can approve. " +
        "Works only on a report whose status is awaiting_approval (check with get_report_status). " +
        "The report publishes a few seconds later; just before it does, the server checks again that you are still an admin and that the person who started it is still a member. " +
        "Publishing can't be undone, so the server asks the user to confirm by typing the report id (a form, or for clients without forms a confirmation token to send back with what the user typed).",
      inputSchema: z.strictObject({ report_id: ReportIdInput.describe("The report to approve."), ...confirmationInputs }),
      outputSchema: withConfirmation(z.object({ report_id: z.string(), status: z.literal("approval_sent") })),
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
      recoverable(tenant, "approve_report", async ({ report_id, confirmation_token, confirm_text }, ctx) => {
        if (tenant.role !== "admin") return forbidden("approve_report", tenant.role, "approve and publish a sales report");
        const row = await data.run((query) => getReport(query, org, report_id));
        if (!row) return toolError(`No report ${report_id} in this company. Call get_report_status without report_id to list your company's reports.`);
        if (row.status === "running" || row.status === "awaiting_confirmation") {
          return toolError(`Report ${report_id} isn't ready to approve yet (step "${row.current_step}"). Check get_report_status again in a few seconds.`);
        }
        if (row.status === "published") return toolError(`Report ${report_id} is already published. Nothing to do.`);
        if (row.status !== "awaiting_approval") return toolError(`Report ${report_id} can't be approved: it has stopped (${row.status}). ${row.stop_reason ?? ""} Start a new report if it is still needed.`.trim());

        // Step 16: publishing is irreversible, so the user confirms first.
        const gate = await confirm(
          ctx,
          { tool: "approve_report", args: { report_id }, word: report_id, summary: `Report ${report_id} will be published to the company. Publishing can't be undone.` },
          { confirmation_token, confirm_text },
        );
        if (!gate.proceed) return gate.result;

        // Only the approver goes in the event; the run takes its company from its own params.
        const payload: ApprovalPayload = { v: 1, approverId: tenant.userId, requestId: tenant.requestId };
        try {
          await withSpan("workflow.send_event", { "stockroom.org": tenant.orgId, "workflow.instance_id": report_id, "workflow.event": APPROVAL_EVENT }, async () =>
            (await workflow.get(report_id)).sendEvent({ type: APPROVAL_EVENT, payload }),
          );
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

// Kept here too, so code and tests written for step 13 still find them.
export { viewOf, reportResult };
