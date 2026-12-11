import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Query } from "./db";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalPayload,
  ApprovalPayloadSchema,
  CONFIRM_EVENT,
  CONFIRM_TIMEOUT,
  type ConfirmationPayload,
  ConfirmationPayloadSchema,
  FIRST_PAGE,
  type PageCursor,
  REPORT_LIMITS,
  type ReportLine,
  type ReportParams,
  ReportParamsSchema,
  type ReportStatus,
  askConfirmation,
  computeTotals,
  countOrderLines,
  describePeriod,
  markStep,
  needsConfirmation,
  pagesFor,
  publishReport,
  readOrdersPage,
  recordSize,
  resumeAfterConfirmation,
  saveReport,
  stopReport,
} from "./reports";
import { auditBackground } from "./audit";
import { readPlan } from "./billing";
import { PLANS } from "./plans";
import { monthsIn } from "./reports";
import { type EnvelopeCheck, type TenantEnvelope, checkEnvelope, logFields } from "./tenant";
import { tenantData } from "./tenant-router";

// The generate_sales_report Workflow (step 13, the engine behind an MCP task
// from step 14). It runs in this same Worker, beside /mcp: generate_sales_report
// (or the fallback start_sales_report) creates an instance with the tenant
// envelope and the period as its params, and Cloudflare runs it as a series
// of named steps. The task handle the client keeps is this instance's id, and
// tasks/get reads the report row these steps keep up to date (src/tasks.ts).
//
// Durable execution in one paragraph: each step.do's return value is saved
// once the step finishes. If the Worker crashes or is redeployed, run() is
// called again from the top, and every step that already finished hands back
// its saved value instead of running again. So:
//   - everything that touches the outside world is inside a step;
//   - code outside steps only decides what to do next, from params and step
//     results, never from the clock, randomness or a database read;
//   - every step must be safe to run twice (a step that throws is retried,
//     and a step can fail after its work committed but before its result was
//     saved). Why each step is idempotent is written above it.
//
// Every step reaches Neon through the tenant router for the envelope's
// company, so the company is set for each transaction and row-level security
// applies, exactly as for a tool call. The company and the starter come only
// from the params, which the server wrote from a verified token.

/** Retries for the database steps: 3 more tries, 5 s, 10 s, 20 s apart; each try may take a minute. */
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

/** What the run returns when it ends; get_report_status reads the report row instead. */
export interface ReportOutcome {
  status: ReportStatus;
  reason?: string;
}

/**
 * What a confirmation means, or why it can't be used (step 14). It must come
 * from the person who started the report, and that person must still be a
 * member of the run's company when it arrives: someone removed while the
 * report waited has the report cancelled, not run.
 */
export function confirmationOutcome(payload: unknown, starterId: string, check: EnvelopeCheck): { go: true } | { go: false; reason: string } {
  const answer = ConfirmationPayloadSchema.safeParse(payload);
  if (!answer.success || answer.data.userId !== starterId) {
    return { go: false, reason: "Cancelled: the answer to the confirmation didn't come from the person who started this report. Nothing was read or saved." };
  }
  if (!check.role) {
    return {
      go: false,
      reason: "Cancelled: the person who started this report was removed from the company while it waited for confirmation, so it was not run. Nothing was read or saved.",
    };
  }
  if (!answer.data.accepted) return { go: false, reason: "Cancelled: you chose not to run this report. Nothing was read or saved." };
  return { go: true };
}

/** Why a step stopped the run instead of going on, in words the user reads. */
export function lostRight(check: EnvelopeCheck, who: "starter" | "approver"): string | null {
  if (who === "starter") {
    return check.role ? null : "Refused: the person who started this report is no longer a member of this company, so it was not saved or published.";
  }
  if (check.role === "admin") return null;
  return check.role
    ? `Refused: the admin who approved this report is no longer an admin of this company (their role is now "${check.role}"), so it was not published. Another admin can start a new report.`
    : "Refused: the admin who approved this report is no longer a member of this company, so it was not published. Another admin can start a new report.";
}

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // The params were written by start_sales_report; checked again here, and
    // a run whose params don't fit fails at once (a retry can't fix them).
    const parsed = ReportParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report's params don't fit; start a new report.");
    const { envelope, confirmed } = parsed.data;
    const period = { from: parsed.data.from, to: parsed.data.to };
    const reportId = event.instanceId;
    const org = envelope.orgId;
    let current = "starting";

    /** Runs work in the envelope's company, on the database its tier uses, after re-reading who may act. */
    const inCompany = async <T>(work: (query: Query, check: EnvelopeCheck) => Promise<T>, write = true): Promise<T> => {
      const check = await checkEnvelope(envelope, this.env.AUTH_DB);
      return tenantData(this.env, check.route).run((query) => work(query, check), { write });
    };

    try {
      // 1. Measure the period: how many order lines it has. The confirmation
      //    form states it, and progress ("page 2 of 5") is worked out from it.
      //    Idempotent: a count and a note of it, the same value on a retry.
      current = "measure period";
      const lines = await step.do(current, DB_STEP, () =>
        inCompany(async (query) => {
          const counted = await countOrderLines(query, org, period);
          await recordSize(query, org, reportId, counted);
          return counted;
        }),
      );
      const limit = REPORT_LIMITS.maxPages * REPORT_LIMITS.pageLines;
      if (lines > limit) {
        const reason = `${describePeriod(period)} has ${lines} order lines, more than one report can read (${limit}). Choose a shorter period. Nothing was saved.`;
        await step.do("stop: too many orders", DB_STEP, () => inCompany((query) => stopReport(query, org, reportId, "failed", current, reason)));
        return { status: "failed", reason };
      }
      const pagesTotal = pagesFor(lines);

      // 2. A report of more than a year asks the user first (step 14). The
      //    report moves to awaiting_confirmation, which tasks/get shows as the
      //    task's input_required with a form that states the size, and the
      //    instance sleeps until tasks/update sends the answer. A client
      //    without Tasks confirmed before starting (confirmed: true), so it
      //    skips this. Nothing has been read yet, so saying no costs nothing.
      if (needsConfirmation(period) && !confirmed) {
        current = "ask for confirmation";
        const asked = await step.do(current, DB_STEP, () => inCompany((query) => askConfirmation(query, org, reportId)));
        // Cancelled (or stopped) before it could ask: nothing more to do.
        if (asked !== "awaiting_confirmation") return { status: asked ?? "failed" };

        current = "wait for confirmation";
        let answer;
        try {
          answer = await step.waitForEvent<ConfirmationPayload>(current, { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
        } catch {
          const reason = `Cancelled: nobody confirmed this report within ${CONFIRM_TIMEOUT}. Nothing was read or saved; start it again if it is still needed.`;
          await step.do("confirmation timed out", DB_STEP, () => inCompany((query) => stopReport(query, org, reportId, "cancelled", "wait for confirmation", reason)));
          return { status: "cancelled", reason };
        }

        // Re-check, in the database and right now, that the answer is the
        // starter's and that the starter is still a member of this company.
        // Idempotent: either it moves the report back to running or ends it
        // as cancelled, and neither happens twice.
        current = "check confirmation";
        const payload = answer.payload;
        const resumed = await step.do(current, DB_STEP, () =>
          inCompany(async (query, check) => {
            const outcome = confirmationOutcome(payload, envelope.userId, check);
            if (!outcome.go) {
              await stopReport(query, org, reportId, "cancelled", "wait for confirmation", outcome.reason);
              console.log(JSON.stringify({ ...logFields(envelope), event: "report_not_confirmed", reportId }));
              return { status: "cancelled" as const, reason: outcome.reason };
            }
            return { status: (await resumeAfterConfirmation(query, org, reportId)) ?? ("failed" as const) };
          }),
        );
        if (resumed.status !== "running") return resumed;
      }

      // 3. Read the period's order lines, a page per step. Idempotent: a page
      //    is read from a fixed cursor in a fixed order, so a retry returns
      //    the same lines; the only write is the progress note, which sets the
      //    same value again. A page that finished is never read again.
      const pages: ReportLine[][] = [];
      let cursor: PageCursor | null = FIRST_PAGE;
      for (let page = 1; cursor; page++) {
        if (page > REPORT_LIMITS.maxPages) {
          const reason = `This period has more than ${limit} order lines, more than one report can read. Nothing was saved.`;
          await step.do("stop: too many orders", DB_STEP, () => inCompany((query) => stopReport(query, org, reportId, "failed", current, reason)));
          return { status: "failed", reason };
        }
        const after: PageCursor = cursor;
        current = `read orders page ${page}`;
        // What tasks/get shows as progress. Orders added since the count can
        // make one more page than counted; the total grows to match.
        const progress = `read orders page ${page} of ${Math.max(page, pagesTotal)}`;
        const result = await step.do(current, DB_STEP, () =>
          inCompany(async (query) => {
            await markStep(query, org, reportId, progress);
            return readOrdersPage(query, org, period, after);
          }),
        );
        pages.push(result.lines);
        cursor = result.next;
      }

      // 4. Compute the totals. Idempotent because it is a pure function of the
      //    saved pages: no database, clock or randomness.
      current = "compute totals";
      const totals = await step.do(current, async () => computeTotals(period, pages.flat()));

      // 5. Save the report: the task completes here, with the report as its result. A write, so first re-check that the starter is
      //    still a member. Idempotent: an UPDATE of the run's one row, keyed by
      //    (org_id, report_id), to the same totals, so a retry can't make a
      //    second report.
      current = "save report";
      const saved = await step.do(current, DB_STEP, async () => {
        // Step 20: the plan as it is now, not the one the report started
        // under. A plan cancelled or changed since then that no longer allows
        // a report this long stops it here, before anything is saved.
        const plan = await readPlan(this.env, org);
        const months = monthsIn(period);
        const planRefusal =
          months > PLANS[plan.plan].maxReportMonths
            ? `Stopped: the company is now on the ${PLANS[plan.plan].name} plan${plan.status === "canceled" ? " (the paid subscription was cancelled)" : ""}, ` +
              `which allows reports of up to ${PLANS[plan.plan].maxReportMonths} months, and this one covers ${months}. Nothing was saved.`
            : null;
        return inCompany(async (query, check) => {
          const refused = lostRight(check, "starter") ?? planRefusal;
          if (refused) {
            await stopReport(query, org, reportId, "refused", "save report", refused);
            return { status: "refused" as const, reason: refused };
          }
          return { status: (await saveReport(query, org, reportId, totals)) ?? ("failed" as const) };
        });
      });
      if (saved.status !== "awaiting_approval") return saved;

      // 6. Wait for an admin's approval. The instance sleeps here, using no
      //    CPU, until approve_report sends the event or the timeout passes. A
      //    timeout throws, and the report is marked expired.
      current = "wait for approval";
      let approval;
      try {
        approval = await step.waitForEvent<ApprovalPayload>(current, { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      } catch {
        const reason = `Expired: nobody approved this report within ${APPROVAL_TIMEOUT}. An admin can start a new one.`;
        await step.do("expire report", DB_STEP, () => inCompany((query) => stopReport(query, org, reportId, "expired", "wait for approval", reason)));
        return { status: "expired", reason };
      }

      // 7. Publish, after re-checking right now, in the database, that the
      //    approver is still an admin of THIS company (the run's params, never
      //    the event) and the starter is still a member. Rights can change
      //    between the approval and this step. Idempotent: it only moves the
      //    report from awaiting_approval to published, so a retry changes nothing.
      current = "publish";
      const payload = approval.payload;
      return await step.do(current, DB_STEP, async () => {
        const event = ApprovalPayloadSchema.safeParse(payload);
        const approver: TenantEnvelope = { orgId: org, userId: event.success ? event.data.approverId : "-", requestId: envelope.requestId };
        const approverCheck = await checkEnvelope(approver, this.env.AUTH_DB);
        return inCompany(async (query, starterCheck) => {
          const refused = !event.success
            ? "Refused: the approval didn't say who approved it, so the report was not published."
            : (lostRight(starterCheck, "starter") ?? lostRight(approverCheck, "approver"));
          if (refused) {
            await stopReport(query, org, reportId, "refused", "publish", refused);
            // Step 16: audited as the approver (or the starter if no approver was named).
            await auditBackground(query, org, `user:${event.success ? approver.userId : envelope.userId}`, { action: "report.publish", outcome: "refused" }, envelope.requestId);
            console.log(JSON.stringify({ ...logFields(envelope), event: "report_refused", reportId }));
            return { status: "refused" as const, reason: refused };
          }
          const status = (await publishReport(query, org, reportId, approver.userId)) ?? "failed";
          await auditBackground(query, org, `user:${approver.userId}`, { action: "report.publish", outcome: status === "published" ? "ok" : "error" }, envelope.requestId);
          console.log(JSON.stringify({ ...logFields(envelope), event: "report_published", reportId, approver: approver.userId }));
          return { status };
        });
      });
    } catch (error) {
      // A step failed every retry (or the params were bad). Record it on the
      // report, so get_report_status can say which step and what to do, then
      // let the instance fail as it would have.
      const step_ = current;
      console.error(JSON.stringify({ ...logFields(envelope), event: "report_failed", reportId, step: step_, error: error instanceof Error ? error.name : "unknown" }));
      await step
        .do("record failure", DB_STEP, () =>
          inCompany((query) =>
            stopReport(query, org, reportId, "failed", step_, `Failed at "${step_}" after several tries (a server problem). Nothing was published; start a new report.`),
          ),
        )
        .catch(() => {});
      throw error;
    }
  }
}
