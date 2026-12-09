import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Query } from "./db";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalPayload,
  ApprovalPayloadSchema,
  FIRST_PAGE,
  type PageCursor,
  REPORT_LIMITS,
  type ReportLine,
  type ReportParams,
  ReportParamsSchema,
  type ReportStatus,
  computeTotals,
  markStep,
  publishReport,
  readOrdersPage,
  saveReport,
  stopReport,
} from "./reports";
import { type EnvelopeCheck, type TenantEnvelope, checkEnvelope, logFields } from "./tenant";
import { tenantData } from "./tenant-router";

// The generate_sales_report Workflow (step 13). It runs in this same Worker,
// beside /mcp: start_sales_report creates an instance with the tenant envelope
// as its params, and Cloudflare runs it as a series of named steps.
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
    const { envelope, year } = parsed.data;
    const reportId = event.instanceId;
    const org = envelope.orgId;
    let current = "starting";

    /** Runs work in the envelope's company, on the database its tier uses, after re-reading who may act. */
    const inCompany = async <T>(work: (query: Query, check: EnvelopeCheck) => Promise<T>, write = true): Promise<T> => {
      const check = await checkEnvelope(envelope, this.env.AUTH_DB);
      return tenantData(this.env, check.route).run((query) => work(query, check), { write });
    };

    try {
      // 1. Read the year's order lines, a page per step. Idempotent: a page is
      //    read from a fixed cursor in a fixed order, so a retry returns the
      //    same lines; the only write is the progress note, which sets the
      //    same value again. A page that finished is never read again.
      const pages: ReportLine[][] = [];
      let cursor: PageCursor | null = FIRST_PAGE;
      for (let page = 1; cursor; page++) {
        if (page > REPORT_LIMITS.maxPages) {
          const reason = `This year has more than ${REPORT_LIMITS.maxPages * REPORT_LIMITS.pageLines} order lines, more than one report can read. Nothing was saved.`;
          await step.do("stop: too many orders", DB_STEP, () => inCompany((query) => stopReport(query, org, reportId, "failed", current, reason)));
          return { status: "failed", reason };
        }
        const after: PageCursor = cursor;
        current = `read orders page ${page}`;
        const name = current;
        const result = await step.do(name, DB_STEP, () =>
          inCompany(async (query) => {
            await markStep(query, org, reportId, name);
            return readOrdersPage(query, org, year, after);
          }),
        );
        pages.push(result.lines);
        cursor = result.next;
      }

      // 2. Compute the totals. Idempotent because it is a pure function of the
      //    saved pages: no database, clock or randomness.
      current = "compute totals";
      const totals = await step.do(current, async () => computeTotals(year, pages.flat()));

      // 3. Save the report. A write, so first re-check that the starter is
      //    still a member. Idempotent: an UPDATE of the run's one row, keyed by
      //    (org_id, report_id), to the same totals, so a retry can't make a
      //    second report.
      current = "save report";
      const saved = await step.do(current, DB_STEP, () =>
        inCompany(async (query, check) => {
          const refused = lostRight(check, "starter");
          if (refused) {
            await stopReport(query, org, reportId, "refused", "save report", refused);
            return { status: "refused" as const, reason: refused };
          }
          return { status: (await saveReport(query, org, reportId, totals)) ?? ("failed" as const) };
        }),
      );
      if (saved.status !== "awaiting_approval") return saved;

      // 4. Wait for an admin's approval. The instance sleeps here, using no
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

      // 5. Publish, after re-checking right now, in the database, that the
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
            console.log(JSON.stringify({ ...logFields(envelope), event: "report_refused", reportId }));
            return { status: "refused" as const, reason: refused };
          }
          const status = (await publishReport(query, org, reportId, approver.userId)) ?? "failed";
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
