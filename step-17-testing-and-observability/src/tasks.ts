import { type CallToolResult, type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CONFIRM_EVENT,
  type ConfirmationPayload,
  type ReportParams,
  REPORT_ID,
  type ReportRow,
  UNFINISHED,
  describePeriod,
  getReport,
  stopReport,
} from "./reports";
import { reportResult } from "./report-view";
import { withSpan } from "./observability";
import { type Tenant, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";

// The MCP Tasks extension (step 14), io.modelcontextprotocol/tasks, spec
// revision 2026-07-28: https://modelcontextprotocol.io/extensions/tasks/overview
//
// The lifecycle, and where each part lives here:
//   create   generate_sales_report (src/report-tools.ts) records the report,
//            starts a Workflow instance with the same id, and answers with a
//            CreateTaskResult: { resultType: "task", taskId, status, ... }.
//            Only for a client that declared the extension on that request;
//            any other client gets a plain result, as the spec requires.
//   poll     tasks/get reads the report row (the source of truth, in Neon,
//            under row-level security) and the Workflow instance's own
//            status, and maps them to a task: working, input_required,
//            completed, failed or cancelled. Nothing is kept in memory, so any
//            copy of this stateless Worker can answer for any task.
//   input    a report of more than a year waits in input_required: tasks/get
//            returns an elicitation form that states its size, and the client
//            answers with tasks/update. The answer goes to the Workflow as an
//            event; its "wait for confirmation" step wakes up and re-checks.
//   result   once the report is saved, tasks/get returns status completed
//            with the report itself as the tool's result.
//   cancel   tasks/cancel ends the report as cancelled and terminates the
//            Workflow run behind it, so a cancelled task never publishes.
//
// Who may touch a task: the person who started it, in the company it was
// started in. Both come only from the verified token (the tenant), never from
// the request. Every method looks the task up by (caller's company, id) and
// then checks the starter, and answers "Task not found" for another company's
// task, a colleague's task and a task that doesn't exist alike, so a guessed
// or leaked id reveals nothing. The spec has no tasks/list on purpose, for the
// same reason; get_report_status (the fallback) lists only the company's own.
//
// Progress: the spec has no progress field for tasks; statusMessage carries
// it ("Reading orders: page 2 of 5"), and lastUpdatedAt moves with each step.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often a client should poll tasks/get, in milliseconds (a suggestion; the spec lets servers say). */
export const POLL_INTERVAL_MS = 3_000;

/**
 * How long a task is kept, in milliseconds: the approval wait, after which
 * the run is over either way. The report row itself is never deleted.
 */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** A task as the spec's DetailedTask: the Task fields plus the status-specific one. */
export interface DetailedTask {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  /** input_required only: every outstanding request, by a key that is never reused. */
  inputRequests?: Record<string, { method: "elicitation/create"; params: Record<string, unknown> }>;
  /** completed only: the original request's result, here a CallToolResult. */
  result?: CallToolResult;
  /** failed only: a JSON-RPC error. */
  error?: { code: number; message: string };
}

/**
 * Whether the client declared the Tasks extension on this very request. In
 * revision 2026-07-28 a client sends its capabilities with every request, in
 * _meta, and a server must not answer with a task unless they include Tasks.
 */
export function clientSupportsTasks(ctx: Pick<ServerContext, "mcpReq">): boolean {
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const capabilities = envelope["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Record<string, unknown> } | undefined;
  return capabilities?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** The key of the confirmation request. One per task, so it is never reused for a different question. */
export const confirmKey = (taskId: string) => `confirm-${taskId}`;

/** The confirmation form: states the size and asks one yes-or-no question. */
export function confirmationRequest(row: ReportRow) {
  const period = describePeriod({ from: row.period_from, to: row.period_to });
  const size = row.order_lines === null ? "" : ` and ${row.order_lines.toLocaleString("en-US")} order lines`;
  return {
    method: "elicitation/create" as const,
    params: {
      mode: "form",
      message:
        `Report ${row.report_id} covers ${period}${size}, more than a year of orders. ` +
        "It reads every order in the period and takes longer than a year-end report. Run it?",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Run this report",
            description: "Yes runs the report. No cancels it; nothing has been read yet.",
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** What the progress note on the row means to a person. */
export function progressMessage(row: ReportRow): string {
  const page = /^read orders page (\d+) of (\d+)$/.exec(row.current_step);
  if (page) return `Reading orders: page ${page[1]} of ${page[2]} (${describePeriod({ from: row.period_from, to: row.period_to })}).`;
  if (row.current_step === "compute totals") return "Adding up the totals.";
  if (row.current_step === "save report") return "Saving the report.";
  if (row.current_step === "measure period") return `Counting the orders in ${describePeriod({ from: row.period_from, to: row.period_to })}.`;
  if (row.current_step === "confirmed") return "Confirmed; about to read the orders.";
  return "Starting the report.";
}

/**
 * The task for a report row. `workflowError` is the instance's own failure,
 * if it errored or was terminated without the row knowing (null otherwise).
 *
 * The spec separates two kinds of failure: "failed" is only for a JSON-RPC
 * error (here, the server couldn't run the job), while a job that ended with
 * an answer the user should read (refused, expired, cancelled for a reason)
 * is "completed" with a result whose isError is true.
 */
export function taskOf(row: ReportRow, workflowError: string | null): DetailedTask {
  const base = {
    taskId: row.report_id,
    createdAt: row.started_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  const unfinished = UNFINISHED.includes(row.status);
  if (workflowError && unfinished && row.status !== "awaiting_approval") {
    return { ...base, status: "failed", statusMessage: workflowError, error: { code: ProtocolErrorCode.InternalError, message: workflowError } };
  }
  switch (row.status) {
    case "running":
      return { ...base, status: "working", statusMessage: progressMessage(row) };
    case "awaiting_confirmation":
      return {
        ...base,
        status: "input_required",
        statusMessage: "Waiting for you to confirm a report of more than a year.",
        inputRequests: { [confirmKey(row.report_id)]: confirmationRequest(row) },
      };
    case "awaiting_approval":
    case "published":
      // The task's job, building the report, is done. Approval is a separate
      // admin decision that can take days, so it isn't part of the task.
      return { ...base, status: "completed", statusMessage: row.status === "published" ? "Report published." : "Report saved; waiting for an admin to approve it.", result: reportResult(row, null) };
    case "refused":
    case "expired":
      return { ...base, status: "completed", statusMessage: row.stop_reason ?? `Report ${row.status}.`, result: reportResult(row, null) };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.stop_reason ?? "Cancelled." };
    case "failed": {
      const message = row.stop_reason ?? "The report failed (a server problem). Start a new report.";
      return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
    }
  }
}

/** The one answer for any task the caller can't see: the spec's -32602 "not found". */
export function taskNotFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

const TaskParams = z.looseObject({ taskId: z.string().max(100) });
const UpdateParams = z.looseObject({ taskId: z.string().max(100), inputResponses: z.record(z.string(), z.unknown()).optional() });

/** An elicitation answer: accept with { confirm: true } runs the report; anything else cancels it. */
const ConfirmAnswer = z.looseObject({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.looseObject({ confirm: z.boolean().optional() }).optional(),
});

/** Where the task's Workflow instance lives, and what tasks/get needs to know about it. */
export interface TaskWorkflow {
  /** The instance's own failure, if it errored or was terminated; null if it's fine or gone. */
  error(reportId: string): Promise<string | null>;
  /** Sends the user's confirmation to the instance's "wait for confirmation" step. */
  confirm(reportId: string, payload: ConfirmationPayload): Promise<void>;
  /** Terminates the instance. Resolves even if it already ended. */
  terminate(reportId: string): Promise<void>;
}

/** Workflow access built on the SALES_REPORTS binding. */
export function taskWorkflow(workflow: Workflow<ReportParams>): TaskWorkflow {
  return {
    async error(reportId) {
      try {
        const { status } = await withSpan("workflow.status", { "workflow.instance_id": reportId }, async () => (await workflow.get(reportId)).status());
        if (status === "errored") return "The report failed after several tries (a server problem). Nothing was published; start a new report.";
        if (status === "terminated") return "The report was stopped by an operator. Nothing was published; start a new report.";
      } catch {
        // Gone (run history is kept 3 days on the Free plan) or unreachable: the row is the record.
      }
      return null;
    },
    async confirm(reportId, payload) {
      await withSpan("workflow.send_event", { "workflow.instance_id": reportId, "workflow.event": CONFIRM_EVENT }, async () =>
        (await workflow.get(reportId)).sendEvent({ type: CONFIRM_EVENT, payload }),
      );
    },
    async terminate(reportId) {
      try {
        await withSpan("workflow.terminate", { "workflow.instance_id": reportId }, async () => {
          const instance = await workflow.get(reportId);
          const { status } = await instance.status();
          if (status !== "complete" && status !== "errored" && status !== "terminated") await instance.terminate();
        });
      } catch {
        // Already gone: nothing left to stop. The row is already cancelled.
      }
    },
  };
}

/**
 * Cancels one of the caller's own reports: the row first, so nothing can be
 * saved or published after this, then the Workflow run. Returns the reason
 * it couldn't, or null when it is cancelled. Used by tasks/cancel and by the
 * fallback cancel_sales_report tool.
 */
export async function cancelReport(data: TenantData, tenant: Tenant, workflow: TaskWorkflow, row: ReportRow, how: string): Promise<string | null> {
  if (!UNFINISHED.includes(row.status)) return `Report ${row.report_id} has already ended (${row.status}); there is nothing to cancel.`;
  const reason = `Cancelled by you ${how}. Nothing was published.`;
  const status = await data.run((query) => stopReport(query, tenant.orgId, row.report_id, "cancelled", row.current_step, reason), { write: true });
  if (status !== "cancelled") return `Report ${row.report_id} ended (${status ?? "gone"}) just before it could be cancelled.`;
  await workflow.terminate(row.report_id);
  console.log(JSON.stringify({ ...logFields(tenant), event: "report_cancelled", reportId: row.report_id }));
  return null;
}

/** The caller's own report, or null: another company's, a colleague's and a missing one look the same. */
export async function ownReport(data: TenantData, tenant: Tenant, taskId: string): Promise<ReportRow | null> {
  if (!REPORT_ID.test(taskId)) return null;
  const row = await data.run((query) => getReport(query, tenant.orgId, taskId));
  return row && row.started_by === tenant.userId ? row : null;
}

/** Declares the extension and answers tasks/get, tasks/update and tasks/cancel on this request's server. */
export function registerTasks(server: McpServer, data: TenantData, tenant: Tenant, workflow: TaskWorkflow): void {
  const low = server.server;
  low.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  low.setRequestHandler("tasks/get", { params: TaskParams }, async ({ taskId }) => {
    const row = await ownReport(data, tenant, taskId);
    if (!row) throw taskNotFound();
    const failure = UNFINISHED.includes(row.status) ? await workflow.error(taskId) : null;
    return { resultType: "complete", ...taskOf(row, failure) };
  });

  low.setRequestHandler("tasks/update", { params: UpdateParams }, async ({ taskId, inputResponses }, ctx) => {
    const row = await ownReport(data, tenant, taskId);
    if (!row) throw taskNotFound();
    // The SDK may lift inputResponses out of the params; read either place.
    const responses = inputResponses ?? ctx.mcpReq.inputResponses ?? {};
    const answer = responses[confirmKey(taskId)];
    // The spec: an unknown or already answered key is ignored, and the ack is
    // the same, so a repeated tasks/update is harmless.
    if (row.status === "awaiting_confirmation" && answer !== undefined) {
      const parsed = ConfirmAnswer.safeParse(answer);
      const accepted = parsed.success && parsed.data.action === "accept" && parsed.data.content?.confirm === true;
      // Only the person who started it gets here (ownReport), and the tenant
      // was resolved from the database for this request, so they are still a
      // member right now. The Workflow checks both again when it wakes.
      await workflow.confirm(taskId, { v: 1, userId: tenant.userId, accepted, requestId: tenant.requestId });
      console.log(JSON.stringify({ ...logFields(tenant), event: "report_confirmation_sent", reportId: taskId, accepted }));
    }
    return { resultType: "complete" };
  });

  low.setRequestHandler("tasks/cancel", { params: TaskParams }, async ({ taskId }) => {
    const row = await ownReport(data, tenant, taskId);
    if (!row) throw taskNotFound();
    // A task that has finished (a saved report is a completed task) can't be
    // cancelled, as the spec says. The fallback cancel_sales_report can still
    // stop a saved report before it is approved.
    const now = taskOf(row, null).status;
    if (now !== "working" && now !== "input_required") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Cannot cancel task: it has already finished (${now}).`);
    }
    const refused = await cancelReport(data, tenant, workflow, row, "through tasks/cancel");
    if (refused) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Cannot cancel task: ${refused}`);
    return { resultType: "complete" };
  });
}
