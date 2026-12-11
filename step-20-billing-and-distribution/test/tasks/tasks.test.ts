import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TASKS_META, type ToolResult, callTool, resetWriteLimit, rpc, seedCompany } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";
import { setEnterprise, setRole } from "../queues/helpers";
import { type Who, reportState, revenueFor, sendConfirmation, startReport, text, waitForReport, who } from "../workflows/helpers";

// MCP Tasks (step 14) end to end, through /mcp with real tokens:
// generate_sales_report answers a task client with a CreateTaskResult, and
// tasks/get, tasks/update and tasks/cancel follow, confirm and cancel the
// Workflow run behind it. Then the rules:
//   - only the person who started a task, in its own company, can see,
//     answer or cancel it; anyone else gets the spec's "Task not found";
//   - tasks/cancel terminates the Workflow instance, not just the row;
//   - a report of more than a year waits in input_required until its starter
//     confirms; a starter removed while it waits gets it cancelled, with a reason;
//   - a client that doesn't declare Tasks never gets a task.

interface Task {
  resultType?: string;
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: unknown } }>;
  result?: ToolResult;
  error?: { code: number; message: string };
}

interface Reply {
  result?: unknown;
  error?: { code: number; message: string };
}

const NOT_FOUND = { code: -32602, message: "Failed to retrieve task: Task not found" };
const YEAR = { from: "2026-01", to: "2026-12" };
const EIGHTEEN_MONTHS = { from: "2025-07", to: "2026-12" };

/** Calls a tool as a client that declares Tasks. */
async function startTask(user: Who, period: Record<string, unknown> = YEAR): Promise<Task> {
  const reply = await rpc(user.token, "tools/call", { name: "generate_sales_report", arguments: period }, "generate_sales_report", TASKS_META);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  const task = reply.result as Task;
  expect(task.resultType, JSON.stringify(task)).toBe("task");
  return task;
}

/** Calls a tasks/* method. Mcp-Name carries the task id, as Streamable HTTP requires. */
const tasks = (user: Who, method: "tasks/get" | "tasks/update" | "tasks/cancel", taskId: string, extra: Record<string, unknown> = {}): Promise<Reply> =>
  rpc(user.token, method, { taskId, ...extra }, taskId, TASKS_META);

async function getTask(user: Who, taskId: string): Promise<Task> {
  const reply = await tasks(user, "tasks/get", taskId);
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result as Task;
}

/** Polls tasks/get, as a client does, until the task reaches one of `statuses`. */
async function waitForTask(user: Who, taskId: string, statuses: Task["status"][], timeoutMs = 75_000): Promise<Task> {
  const deadline = Date.now() + timeoutMs;
  let last: Task | undefined;
  while (Date.now() < deadline) {
    last = await getTask(user, taskId);
    if (statuses.includes(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`task ${taskId} never reached ${statuses.join(" or ")}; last seen ${JSON.stringify(last)}`);
}

/** The Workflow instance's own status, from the engine. */
async function instanceStatus(reportId: string): Promise<string> {
  return (await (await env.SALES_REPORTS.get(reportId)).status()).status;
}

async function waitForInstance(reportId: string, status: string, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    last = await instanceStatus(reportId);
    if (last === status) return last;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return last;
}

const answer = (taskId: string, confirm: boolean) => ({
  inputResponses: { [`confirm-${taskId}`]: { action: "accept", content: { confirm } } },
});

// Chenab (shared tier): a member who starts reports, a colleague, an admin.
let starter: Who;
let colleague: Who;
let admin: Who;
// Potohar (enterprise tier, its own database): an admin.
let potohar: Who;

beforeAll(async () => {
  admin = await who(await connectAs("tasks.admin@example.com"));
  await seedCompany(admin.orgId);
  starter = await who(await connectAsMemberOf(admin.orgId, "tasks.starter@example.com", "member"));
  colleague = await who(await connectAsMemberOf(admin.orgId, "tasks.colleague@example.com", "member"));

  const potoharToken = await connectAs("tasks.potohar@example.com");
  const potoharOrg = (await who(potoharToken)).orgId;
  await setEnterprise(potoharOrg, "DEDICATED_DB_1");
  await seedCompany(potoharOrg, "DEDICATED_DB_1");
  potohar = await who(potoharToken, "DEDICATED_DB_1");
}, 240_000);

beforeEach(async () => {
  for (const user of [starter, colleague, admin, potohar]) await resetWriteLimit(user.token);
});

describe("the server offers Tasks", () => {
  it("declares the extension in server/discover", async () => {
    const reply = await rpc(starter.token, "server/discover", {});
    const capabilities = (reply.result as { capabilities?: { extensions?: Record<string, unknown> } })?.capabilities;
    expect(capabilities?.extensions).toHaveProperty("io.modelcontextprotocol/tasks");
  });

  it("describes generate_sales_report and the fallbacks, and takes no company or user", async () => {
    const { tools } = (await rpc(starter.token, "tools/list", {})).result as {
      tools: { name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> }; _meta?: Record<string, unknown> }[];
    };
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ["generate_sales_report", "start_sales_report"]) {
      // Step 20 added the confirmation fields (a costly report confirms its share of the month).
      expect(Object.keys(byName.get(name)?.inputSchema.properties ?? {})).toEqual(["from", "to", "confirmed", "confirmation_token", "confirm_text"]);
    }
    expect(byName.get("cancel_sales_report")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(Object.keys(byName.get("cancel_sales_report")?.inputSchema.properties ?? {})).toEqual(["report_id", "confirmation_token", "confirm_text"]);
    expect(JSON.stringify(byName.get("generate_sales_report")?._meta)).toContain("ui://stockroom/task-status.html");
  });
});

describe("a task, start to completed", () => {
  it("answers a task client at once with a task, reports progress, and completes with the report", async () => {
    const task = await startTask(starter);
    expect(task).toMatchObject({ resultType: "task", status: "working", ttlMs: expect.any(Number), pollIntervalMs: expect.any(Number) });
    expect(task.taskId).toMatch(/^RPT-[A-Z0-9]{8}$/);
    expect(Date.parse(task.createdAt)).not.toBeNaN();

    const done = await waitForTask(starter, task.taskId, ["completed", "failed", "cancelled"]);
    expect(done.status).toBe("completed");
    expect(done.statusMessage).toContain("waiting for an admin");
    expect(done.result?.isError ?? false).toBe(false);
    const view = (done.result?.structuredContent as { reports: { report_id: string; status: string; summary: { revenue: number } }[] }).reports[0];
    expect(view).toMatchObject({ report_id: task.taskId, status: "awaiting_approval" });
    expect(view?.summary.revenue).toBeCloseTo(await revenueFor(starter), 2);
    // The same report the fallback sees.
    expect((await callTool(starter.token, "get_report_status", { report_id: task.taskId })).structuredContent).toEqual(done.result?.structuredContent);
  });

  it("works the same for an enterprise company, in its own database", async () => {
    const task = await startTask(potohar);
    const done = await waitForTask(potohar, task.taskId, ["completed", "failed", "cancelled"]);
    expect(done.status).toBe("completed");
    expect((await reportState(potohar, task.taskId))?.status).toBe("awaiting_approval");
  });

  it("gives a client that doesn't declare Tasks a plain result instead, with the report id", async () => {
    const plain = await callTool(starter.token, "generate_sales_report", YEAR);
    expect(plain.isError ?? false, text(plain)).toBe(false);
    expect((plain as unknown as { resultType?: string }).resultType ?? "complete").toBe("complete");
    const started = plain.structuredContent as { status: string; report_id: string };
    expect(started.status).toBe("running");
    await waitForReport(starter, started.report_id, ["awaiting_approval"]);
  });

  it("refuses a bad period before anything starts", async () => {
    for (const period of [{ from: "2026-12", to: "2026-01" }, { from: "2024-01", to: "2026-12" }, { from: "2026-1", to: "2026-12" }]) {
      const reply = await rpc(starter.token, "tools/call", { name: "generate_sales_report", arguments: period }, "generate_sales_report", TASKS_META);
      const result = reply.result as ToolResult & { resultType?: string };
      expect(reply.error ?? result.isError, JSON.stringify(period)).toBeTruthy();
      expect(result?.resultType).not.toBe("task");
    }
  });
});

describe("cancelling a task", () => {
  it("tasks/cancel terminates the Workflow run, and the task says cancelled", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      // The first page read fails once, and the engine waits before retrying,
      // so the run is surely still working when the cancel arrives.
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "read orders page 1" }, new Error("held for the test"), 1);
      });
      const task = await startTask(starter);
      expect((await tasks(starter, "tasks/cancel", task.taskId)).error).toBeUndefined();

      expect(await waitForInstance(task.taskId, "terminated")).toBe("terminated");
      const after = await getTask(starter, task.taskId);
      expect(after.status).toBe("cancelled");
      expect(after.statusMessage).toContain("Cancelled by you");
      // The row never moves on: nothing is saved or published.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      expect(await reportState(starter, task.taskId)).toMatchObject({ status: "cancelled", revenue: null, approved_by: null });
    } finally {
      await introspector.dispose();
    }
  });

  it("refuses to cancel a task that has already completed", async () => {
    const task = await startTask(starter);
    await waitForTask(starter, task.taskId, ["completed"]);
    const reply = await tasks(starter, "tasks/cancel", task.taskId);
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("already finished");
    expect((await reportState(starter, task.taskId))?.status).toBe("awaiting_approval");
  });

  it("the fallback cancel_sales_report stops a saved report before approval, and terminates its run", async () => {
    const reportId = await startReport(starter);
    await waitForReport(starter, reportId, ["awaiting_approval"]);
    const cancelled = await callTool(starter.token, "cancel_sales_report", { report_id: reportId });
    expect(cancelled.isError ?? false, text(cancelled)).toBe(false);
    expect(await waitForInstance(reportId, "terminated")).toBe("terminated");
    // An admin's approval now finds nothing to approve.
    const late = await callTool(admin.token, "approve_report", { report_id: reportId });
    expect(late.isError).toBe(true);
    expect((await reportState(starter, reportId))?.status).toBe("cancelled");
  });
});

describe("a report of more than a year asks first", () => {
  it("waits in input_required with a form that states the size, and runs once the starter accepts", async () => {
    const task = await startTask(starter, EIGHTEEN_MONTHS);
    const waiting = await waitForTask(starter, task.taskId, ["input_required", "completed", "failed"]);
    expect(waiting.status).toBe("input_required");
    const request = waiting.inputRequests?.[`confirm-${task.taskId}`];
    expect(request).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    expect(request?.params.message).toContain("2025-07 to 2026-12 (18 months)");

    expect((await tasks(starter, "tasks/update", task.taskId, answer(task.taskId, true))).error).toBeUndefined();
    const done = await waitForTask(starter, task.taskId, ["completed", "failed", "cancelled"]);
    expect(done.status).toBe("completed");
    const view = (done.result?.structuredContent as { reports: { months: number; summary: { by_month: unknown[] } }[] }).reports[0];
    expect(view?.months).toBe(18);
    expect(view?.summary.by_month).toHaveLength(18);
  });

  it("is cancelled, with nothing read, when the starter declines", async () => {
    const task = await startTask(starter, EIGHTEEN_MONTHS);
    await waitForTask(starter, task.taskId, ["input_required"]);
    await tasks(starter, "tasks/update", task.taskId, answer(task.taskId, false));
    const ended = await waitForTask(starter, task.taskId, ["cancelled", "completed", "failed"]);
    expect(ended.status).toBe("cancelled");
    expect(ended.statusMessage).toContain("chose not to run");
  });

  it("a starter removed while it waits: the report is cancelled with a clear reason", async () => {
    const leaver = await who(await connectAsMemberOf(admin.orgId, "tasks.leaver@example.com", "member"));
    const task = await startTask(leaver, EIGHTEEN_MONTHS);
    await waitForTask(leaver, task.taskId, ["input_required"]);
    await setRole(admin.orgId, leaver.userId, null);
    // Their yes, delivered as tasks/update would have when they were a member.
    await sendConfirmation(task.taskId, leaver.userId, true);
    const ended = await waitForReport(admin, task.taskId, ["cancelled", "awaiting_approval", "failed"]);
    expect(ended.status).toBe("cancelled");
    expect(ended.stop_reason).toContain("removed from the company while it waited");
    expect(ended.revenue).toBeNull();
    expect(await waitForInstance(task.taskId, "complete")).toBe("complete");
  });

  it("a yes delivered in someone else's name is not taken: the report is cancelled", async () => {
    const task = await startTask(starter, EIGHTEEN_MONTHS);
    await waitForTask(starter, task.taskId, ["input_required"]);
    await sendConfirmation(task.taskId, colleague.userId, true);
    const ended = await waitForTask(starter, task.taskId, ["cancelled", "completed", "failed"]);
    expect(ended.status).toBe("cancelled");
    expect(ended.statusMessage).toContain("didn't come from the person who started");
  });

  it("the two-call fallback: start_sales_report asks first, and starts only with confirmed: true", async () => {
    const asked = await callTool(starter.token, "start_sales_report", EIGHTEEN_MONTHS);
    expect(asked.isError ?? false, text(asked)).toBe(false);
    expect(asked.structuredContent).toMatchObject({ status: "needs_confirmation", report_id: null, months: 18 });
    const reportId = await startReport(starter, EIGHTEEN_MONTHS, true);
    const saved = await waitForReport(starter, reportId, ["awaiting_approval", "awaiting_confirmation", "failed"]);
    expect(saved.status).toBe("awaiting_approval");
  });
});

describe("only the starter, in their own company, can touch a task", () => {
  let chenabTask = "";

  beforeAll(async () => {
    await resetWriteLimit(starter.token);
    // A task that waits for confirmation, so it stays open for every check below.
    chenabTask = (await startTask(starter, EIGHTEEN_MONTHS)).taskId;
    await waitForTask(starter, chenabTask, ["input_required"]);
  }, 120_000);

  it("another company's task id: tasks/get, tasks/update and tasks/cancel all say Task not found", async () => {
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
      const theirs = await tasks(potohar, method, chenabTask, method === "tasks/update" ? answer(chenabTask, true) : {});
      const missing = await tasks(potohar, method, "RPT-ZZZZZZZZ", method === "tasks/update" ? answer("RPT-ZZZZZZZZ", true) : {});
      expect(theirs.error, method).toEqual(NOT_FOUND);
      expect(missing.error, method).toEqual(NOT_FOUND);
    }
    // Nothing reached the run: it still waits, and its instance is still alive.
    expect((await getTask(starter, chenabTask)).status).toBe("input_required");
    expect(await instanceStatus(chenabTask)).not.toBe("terminated");
  });

  it("a colleague in the same company, even an admin: Task not found too", async () => {
    for (const user of [colleague, admin]) {
      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
        const reply = await tasks(user, method, chenabTask, method === "tasks/update" ? answer(chenabTask, true) : {});
        expect(reply.error, `${method} by ${user.userId}`).toEqual(NOT_FOUND);
      }
      const fallback = await callTool(user.token, "cancel_sales_report", { report_id: chenabTask });
      expect(fallback.isError).toBe(true);
    }
    expect((await getTask(starter, chenabTask)).status).toBe("input_required");
  });

  it("a malformed task id is not found, never an error that echoes it", async () => {
    const reply = await tasks(starter, "tasks/get", "RPT-1; DROP TABLE sales_reports");
    expect(reply.error).toEqual(NOT_FOUND);
  });

  it("and the starter can still cancel it themselves, which ends the run", async () => {
    expect((await tasks(starter, "tasks/cancel", chenabTask)).error).toBeUndefined();
    expect((await getTask(starter, chenabTask)).status).toBe("cancelled");
    expect(await waitForInstance(chenabTask, "terminated")).toBe("terminated");
  });
});
