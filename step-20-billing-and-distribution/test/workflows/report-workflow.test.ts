import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { computeTotals, publishReport, saveReport } from "../../src/reports";
import { tenantData } from "../../src/tenant-router";
import { callTool, resetWriteLimit, rpc, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";
import { setEnterprise, setRole } from "../queues/helpers";
import { type Who, reportState, revenueFor, sendApproval, startReport, startRunFor, text, waitForReport, who } from "./helpers";

// The generate_sales_report Workflow end to end, through /mcp with real
// tokens: start_sales_report starts a real local Workflow instance in this
// same Worker, get_report_status follows it, approve_report sends the event
// its publish step waits for. Then the rules that matter for a run that
// outlives its request:
//   - the approver is re-checked right before publishing (a demotion between
//     approval and publish stops it);
//   - the starter is re-checked before saving and before publishing;
//   - another company can neither see nor approve a run;
//   - a retried step never makes a second report.

// Chenab (shared tier): an admin who starts and approves, a second admin, a member.
let admin: Who;
let admin2: Who;
let member: Who;
// Potohar (enterprise tier, its own database): an admin.
let potohar: Who;

beforeAll(async () => {
  admin = await who(await connectAs("reports.admin@example.com"));
  await seedCompany(admin.orgId);
  admin2 = await who(await connectAsMemberOf(admin.orgId, "reports.admin2@example.com", "admin"));
  member = await who(await connectAsMemberOf(admin.orgId, "reports.member@example.com", "member"));

  const potoharToken = await connectAs("reports.potohar@example.com");
  const potoharOrg = (await who(potoharToken)).orgId;
  await setEnterprise(potoharOrg, "DEDICATED_DB_1");
  await seedCompany(potoharOrg, "DEDICATED_DB_1");
  potohar = await who(potoharToken, "DEDICATED_DB_1");
}, 240_000);

beforeEach(async () => {
  for (const user of [admin, admin2, member, potohar]) await resetWriteLimit(user.token);
});

describe("the report tools are described for the model", () => {
  it("marks get_report_status read-only and the other two non-destructive writes, and takes no company or user", async () => {
    const { tools } = (await rpc(admin.token, "tools/list", {})).result as {
      tools: { name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> } }[];
    };
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("start_sales_report")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(byName.get("approve_report")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(byName.get("get_report_status")?.annotations).toMatchObject({ readOnlyHint: true });
    // Step 20 added the confirmation fields (a costly report confirms its share of the month).
    expect(Object.keys(byName.get("start_sales_report")?.inputSchema.properties ?? {})).toEqual(["from", "to", "confirmed", "confirmation_token", "confirm_text"]);
    expect(Object.keys(byName.get("get_report_status")?.inputSchema.properties ?? {})).toEqual(["report_id"]);
    expect(Object.keys(byName.get("approve_report")?.inputSchema.properties ?? {})).toEqual(["report_id", "confirmation_token", "confirm_text"]);
  });

  it("refuses a company or user smuggled in as an extra argument, and a malformed report id", async () => {
    for (const [name, args] of [
      ["start_sales_report", { from: "2026-01", to: "2026-12", orgId: potohar.orgId }],
      ["get_report_status", { userId: admin2.userId }],
      ["approve_report", { report_id: "RPT-AAAAAAAA", orgId: potohar.orgId }],
      ["get_report_status", { report_id: "RPT-1; DROP" }],
    ] as const) {
      const result = await callTool(admin.token, name, args);
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });
});

describe("a report, start to published", () => {
  it("answers at once, saves the year's totals, waits for an admin, and publishes once approved", async () => {
    const reportId = await startReport(member);
    expect(reportId).toMatch(/^RPT-[A-Z0-9]{8}$/);

    const saved = await waitForReport(admin, reportId, ["awaiting_approval", "failed", "refused"]);
    expect(saved.status).toBe("awaiting_approval");
    expect(saved.current_step).toBe("wait for approval");
    expect(saved.revenue).toBeCloseTo(await revenueFor(admin), 2);

    // The status tool shows the step, the summary and what to do next.
    const status = await callTool(member.token, "get_report_status", { report_id: reportId });
    const view = (status.structuredContent as { reports: { status: string; summary: { revenue: number; top_products: unknown[] }; next_step: string }[] }).reports[0];
    expect(view?.status).toBe("awaiting_approval");
    expect(view?.summary.revenue).toBeCloseTo(saved.revenue ?? 0, 2);
    expect(view?.summary.top_products.length).toBeGreaterThan(0);
    expect(view?.next_step).toContain("approve_report");
    // And lists it without an id.
    const listed = (await callTool(member.token, "get_report_status")).structuredContent as { reports: { report_id: string }[] };
    expect(listed.reports.map((r) => r.report_id)).toContain(reportId);

    // A member can't approve; nothing is sent, so it still waits.
    const refused = await callTool(member.token, "approve_report", { report_id: reportId });
    expect(refused.isError).toBe(true);
    expect((await reportState(admin, reportId))?.status).toBe("awaiting_approval");

    const approved = await callTool(admin.token, "approve_report", { report_id: reportId });
    expect(approved.isError ?? false, text(approved)).toBe(false);
    const published = await waitForReport(admin, reportId, ["published", "refused", "failed"]);
    expect(published).toMatchObject({ status: "published", approved_by: admin.userId, rows: 1 });

    // Approving again is harmless and says so.
    const again = await callTool(admin2.token, "approve_report", { report_id: reportId });
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("already published");
  });

  it("says a report isn't ready to approve while it is still running", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      // The first page read fails once, and the engine waits 5 seconds before
      // trying again, so the run is still running when the admin tries to approve.
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "read orders page 1" }, new Error("held for the test"), 1);
      });
      const reportId = await startReport(admin);
      const early = await callTool(admin.token, "approve_report", { report_id: reportId });
      expect(early.isError).toBe(true);
      expect(text(early)).toContain("isn't ready to approve yet");
      // Nothing was sent, so once saved it still waits for a real approval.
      await waitForReport(admin, reportId, ["awaiting_approval"]);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect((await reportState(admin, reportId))?.status).toBe("awaiting_approval");
    } finally {
      await introspector.dispose();
    }
  });

  it("works the same for an enterprise company, in its own database only", async () => {
    const reportId = await startReport(potohar);
    const saved = await waitForReport(potohar, reportId, ["awaiting_approval", "failed", "refused"]);
    expect(saved.status).toBe("awaiting_approval");
    expect(saved.revenue).toBeCloseTo(await revenueFor(potohar), 2);
    // Not in the shared database.
    expect(await sql("SELECT 1 FROM sales_reports WHERE report_id = $1", [reportId])).toEqual([]);

    expect((await callTool(potohar.token, "approve_report", { report_id: reportId })).isError ?? false).toBe(false);
    expect(await waitForReport(potohar, reportId, ["published", "refused", "failed"])).toMatchObject({ status: "published", approved_by: potohar.userId });
  });

  it("marks the report expired when nobody approves it in time", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for approval" });
      });
      const reportId = await startReport(admin);
      const ended = await waitForReport(admin, reportId, ["expired", "published", "failed"]);
      expect(ended.status).toBe("expired");
      expect(ended.stop_reason).toContain("nobody approved");
      const late = await callTool(admin.token, "approve_report", { report_id: reportId });
      expect(late.isError).toBe(true);
      expect(text(late)).toContain("has stopped (expired)");
    } finally {
      await introspector.dispose();
    }
  });
});

describe("rights are re-checked right before each write", () => {
  it("an approver demoted between approval and publish: the report is refused, not published", async () => {
    // A temporary admin, so the demotion can't affect the other tests.
    const approver = await who(await connectAsMemberOf(admin.orgId, "reports.demoted@example.com", "admin"));
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      // The first try of the publish step fails before it does anything, and
      // the engine waits 5 seconds before the next try: the gap between the
      // approval and the publish, in which the approver is demoted.
      await introspector.modifyAll(async (m) => {
        await m.mockStepError({ name: "publish" }, new Error("held for the test"), 1);
      });
      const reportId = await startReport(admin);
      await waitForReport(admin, reportId, ["awaiting_approval"]);

      // The approval is accepted: right now they are an admin.
      const approved = await callTool(approver.token, "approve_report", { report_id: reportId });
      expect(approved.isError ?? false, text(approved)).toBe(false);
      await setRole(admin.orgId, approver.userId, "member");

      const ended = await waitForReport(admin, reportId, ["published", "refused", "failed"]);
      expect(ended).toMatchObject({ status: "refused", current_step: "publish", approved_by: null });
      expect(ended.stop_reason).toContain('no longer an admin of this company (their role is now "member")');
      // The user reads the same reason.
      expect(text(await callTool(admin.token, "get_report_status", { report_id: reportId }))).toContain("no longer an admin");
    } finally {
      await introspector.dispose();
    }
  });

  it("an approver removed from the company after approving: refused", async () => {
    const approver = await who(await connectAsMemberOf(admin.orgId, "reports.removed.approver@example.com", "admin"));
    const reportId = await startReport(admin);
    await waitForReport(admin, reportId, ["awaiting_approval"]);
    await setRole(admin.orgId, approver.userId, null);
    // Delivered as approve_report would have, when they were still an admin.
    await sendApproval(reportId, approver.userId);
    const ended = await waitForReport(admin, reportId, ["published", "refused", "failed"]);
    expect(ended.status).toBe("refused");
    expect(ended.stop_reason).toContain("no longer a member of this company");
  });

  it("a starter removed while the report waits: an admin's approval is refused", async () => {
    const starter = await who(await connectAsMemberOf(admin.orgId, "reports.removed.starter@example.com", "member"));
    const reportId = await startReport(starter);
    await waitForReport(admin, reportId, ["awaiting_approval"]);
    await setRole(admin.orgId, starter.userId, null);

    expect((await callTool(admin.token, "approve_report", { report_id: reportId })).isError ?? false).toBe(false);
    const ended = await waitForReport(admin, reportId, ["published", "refused", "failed"]);
    expect(ended).toMatchObject({ status: "refused", approved_by: null });
    expect(ended.stop_reason).toContain("person who started this report is no longer a member");
  });

  it("a starter who is no longer a member before the save: nothing is saved", async () => {
    // A run in the tenant envelope of someone outside the company, as if they
    // had been removed between starting it and the save step.
    const outsider = await who(await connectAs("reports.outsider@example.com"));
    const reportId = await startRunFor({ orgId: admin.orgId, userId: outsider.userId });
    const ended = await waitForReport(admin, reportId, ["awaiting_approval", "refused", "failed"]);
    expect(ended).toMatchObject({ status: "refused", current_step: "save report", revenue: null });
  });
});

describe("another company", () => {
  let chenabRun = "";

  beforeAll(async () => {
    await resetWriteLimit(admin.token);
    chenabRun = await startReport(admin);
    await waitForReport(admin, chenabRun, ["awaiting_approval"]);
  }, 120_000);

  it("can't see Chenab's run: the same words as a report that doesn't exist", async () => {
    const theirs = await callTool(potohar.token, "get_report_status", { report_id: chenabRun });
    const missing = await callTool(potohar.token, "get_report_status", { report_id: "RPT-ZZZZZZZZ" });
    expect(theirs.isError).toBe(true);
    expect(text(theirs).replace(chenabRun, "RPT-ZZZZZZZZ")).toBe(text(missing));
    const list = JSON.stringify(await callTool(potohar.token, "get_report_status"));
    expect(list).not.toContain(chenabRun);
    expect(list).not.toContain(admin.orgId);
  });

  it("can't approve Chenab's run: refused as not found, and the run still waits", async () => {
    const theirs = await callTool(potohar.token, "approve_report", { report_id: chenabRun });
    const missing = await callTool(potohar.token, "approve_report", { report_id: "RPT-ZZZZZZZZ" });
    expect(theirs.isError).toBe(true);
    expect(text(theirs).replace(chenabRun, "RPT-ZZZZZZZZ")).toBe(text(missing));
    expect((await reportState(admin, chenabRun))?.status).toBe("awaiting_approval");
  });

  it("an approval naming another company's admin, delivered straight to the run, is refused", async () => {
    // Even if an event reached the run some other way, the run checks the
    // approver against its own company (from its params), where Potohar's admin is no one.
    await sendApproval(chenabRun, potohar.userId);
    const ended = await waitForReport(admin, chenabRun, ["published", "refused", "failed"]);
    expect(ended).toMatchObject({ status: "refused", approved_by: null });
    expect(ended.stop_reason).toContain("no longer a member of this company");
  });
});

describe("a retried step never duplicates the report", () => {
  it("retries a failing page read and a failing save, and still keeps one report with the right totals", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "read orders page 1" }, new Error("Neon blinked"), 2);
        await m.mockStepError({ name: "save report" }, new Error("Neon blinked"), 2);
        await m.mockStepError({ name: "publish" }, new Error("Neon blinked"), 1);
      });
      const reportId = await startReport(admin);
      const saved = await waitForReport(admin, reportId, ["awaiting_approval", "failed"]);
      expect(saved).toMatchObject({ status: "awaiting_approval", rows: 1 });
      expect(saved.revenue).toBeCloseTo(await revenueFor(admin), 2);
      expect((await callTool(admin.token, "approve_report", { report_id: reportId })).isError ?? false).toBe(false);
      expect(await waitForReport(admin, reportId, ["published", "refused", "failed"])).toMatchObject({ status: "published", rows: 1 });
      const [count] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1 AND report_id = $2", [admin.orgId, reportId], { org: admin.orgId });
      expect(count?.n).toBe(1);
    } finally {
      await introspector.dispose();
    }
  });

  it("saving or publishing twice (a step whose work committed before its result was saved) changes nothing the second time", async () => {
    const reportId = await startRunFor({ orgId: admin.orgId, userId: admin.userId });
    await waitForReport(admin, reportId, ["awaiting_approval"]);
    const data = tenantData(env, { orgId: admin.orgId, tier: "shared", database: null });
    const totals = computeTotals(2026, [{ o: "X-1", m: 1, p: "Tea", c: "Shop", q: 2, v: 5000 }]);
    // The save step run again, with the totals a replay would compute.
    expect(await data.run((q) => saveReport(q, admin.orgId, reportId, totals), { write: true })).toBe("awaiting_approval");
    expect(await data.run((q) => saveReport(q, admin.orgId, reportId, totals), { write: true })).toBe("awaiting_approval");
    expect(await data.run((q) => publishReport(q, admin.orgId, reportId, admin.userId), { write: true })).toBe("published");
    const first = await sql<{ finished_at: string }>("SELECT finished_at::text FROM sales_reports WHERE org_id = $1 AND report_id = $2", [admin.orgId, reportId], { org: admin.orgId });
    // A second publish and a late save find it published and leave it alone.
    expect(await data.run((q) => publishReport(q, admin.orgId, reportId, admin2.userId), { write: true })).toBe("published");
    expect(await data.run((q) => saveReport(q, admin.orgId, reportId, computeTotals(2026, [])), { write: true })).toBe("published");
    expect(await reportState(admin, reportId)).toMatchObject({ status: "published", approved_by: admin.userId, revenue: 50, rows: 1 });
    expect(await sql("SELECT finished_at::text FROM sales_reports WHERE org_id = $1 AND report_id = $2", [admin.orgId, reportId], { org: admin.orgId })).toEqual(first);
    // The run itself still waits for an event; stop it so it doesn't linger.
    await (await env.SALES_REPORTS.get(reportId)).terminate();
  });

  it("a step that fails every try ends the run as failed, says where, and publishes nothing", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORTS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: "compute totals" }, new Error("always"));
      });
      const reportId = await startReport(admin);
      const ended = await waitForReport(admin, reportId, ["failed", "awaiting_approval"]);
      expect(ended).toMatchObject({ status: "failed", current_step: "compute totals", revenue: null });
      const status = text(await callTool(admin.token, "get_report_status", { report_id: reportId }));
      expect(status).toContain('Failed at "compute totals"');
      expect(status).toContain("start_sales_report");
    } finally {
      await introspector.dispose();
    }
  });
});
