import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { auditBackground } from "./audit";
import { withSpan } from "./observability";
import type { Query } from "./db";
import { PO_WORKFLOW_ACTOR, expireIfPending, remindIfLate, workflowView } from "./purchase-orders";
import { type TenantEnvelope, logFields } from "./tenant";
import { tenantData } from "./tenant-router";

// The purchase order Workflow: the capstone's second chosen extra, "a
// multi-step job with waiting" (step 13). One run follows one purchase order
// from the moment it is created until it is received, cancelled or rejected,
// for as long as that takes, without any request staying open.
//
//   wait for approval    up to 7 days; no decision → the order expires (cancelled)
//   wait for send        up to 30 days after approval
//   wait for delivery 1  until the expected date + 1 day; still not here → reminder
//   wait for delivery 2  until the expected date + 3 days; still not here → reminder, overdue
//   wait for delivery 3  up to 30 more days, then the run ends (the order stays overdue)
//
// Who does what. Every change a PERSON makes (approve, reject, mark sent,
// receive, cancel) is made by a tool, in the request, with that person's role
// read from the database on that request (src/po-tools.ts). The tool then
// sends this run an event ("approval", "sent", "delivery", "closed") to wake
// it. The run itself only keeps time: it expires, reminds and marks overdue,
// as its own service identity, service:po-workflow, which the history and the
// audit log name. It never approves or sends anything, so it needs no
// person's rights: there is no "approver's role captured at the start" for it
// to trust after the person was demoted.
//
// Every step re-reads the order's status from Neon before it acts and acts
// only if the order is still in the status it waited on, so a timer that
// fires a second after a person acted changes nothing, and the events need no
// payload to be trusted: an event only says "look again".
//
// Step names are fixed (no counters, no dates), so a test can drive any wait
// with introspectWorkflow (test/workflows/).

/** What starts a run: the company and the person who created the order, and the order. */
export const PoWorkflowParams = z.object({
  envelope: z.object({ orgId: z.string().min(1).max(128), userId: z.string().min(1).max(128), requestId: z.string().max(100) }),
  po_ref: z.string().regex(/^PO-[A-Z0-9]{8}$/),
});
export type PoWorkflowParams = z.infer<typeof PoWorkflowParams>;

/** The events a tool sends a run. Only the type matters: the run re-reads the order. */
export const PO_EVENTS = { approval: "approval", sent: "sent", delivery: "delivery", closed: "closed" } as const;
export type PoEvent = (typeof PO_EVENTS)[keyof typeof PO_EVENTS];

export const APPROVAL_TIMEOUT: WorkflowSleepDuration = "7 days";
export const SEND_TIMEOUT: WorkflowSleepDuration = "30 days";
export const LAST_DELIVERY_WAIT: WorkflowSleepDuration = "30 days";
const DAY_MS = 24 * 60 * 60 * 1000;

/** The workflow instance id for a new order: po- and a random UUID. */
export const newWorkflowId = () => `po-${crypto.randomUUID()}`;

/** Retries for the database steps: 3 more tries, 5 s, 10 s, 20 s apart; each try may take a minute. */
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

export interface PoOutcome {
  /** The order's status when the run ended. */
  status: string;
  reason: string;
}

/**
 * How long to wait from now until `days` after the expected date: at least a
 * second, so a date already past fires at once. Computed inside a step, so a
 * replay of the run reuses the value it got the first time.
 */
export function msUntil(expectedAt: string, days: number, now = Date.now()): number {
  const deadline = Date.parse(`${expectedAt}T00:00:00Z`) + days * DAY_MS;
  return Math.max(1000, deadline - now);
}

export class PurchaseOrderApproval extends WorkflowEntrypoint<Env, PoWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<PoWorkflowParams>>, step: WorkflowStep): Promise<PoOutcome> {
    const parsed = PoWorkflowParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The run's params don't fit; it can't follow this order.");
    const { envelope, po_ref: poRef } = parsed.data;
    const org = envelope.orgId;

    /** Runs work in the envelope's company (set per transaction, so row-level security applies). */
    const inCompany = <T>(work: (query: Query) => Promise<T>, write = false): Promise<T> =>
      tenantData(this.env, { orgId: org }).run(work, { write });
    const read = (name: string) => step.do(name, DB_STEP, () => inCompany((query) => workflowView(query, org, poRef)));
    /** Waits for an event; false when the wait timed out instead. */
    const wait = async (name: string, type: PoEvent, timeout: WorkflowSleepDuration): Promise<boolean> => {
      try {
        await step.waitForEvent(name, { type, timeout });
        return true;
      } catch {
        return false;
      }
    };
    const log = (what: string) => console.log(JSON.stringify({ ...logFields(envelope), event: what, po_ref: poRef, actor: PO_WORKFLOW_ACTOR }));

    let order = await read("read order");
    if (!order) return { status: "missing", reason: "The order was not found; nothing to follow." };

    if (order.status === "pending_approval") {
      if (!(await wait("wait for approval", PO_EVENTS.approval, APPROVAL_TIMEOUT))) {
        const expired = await step.do("expire order", DB_STEP, () =>
          inCompany(async (query) => {
            const done = await expireIfPending(query, org, poRef);
            if (done) await auditBackground(query, org, PO_WORKFLOW_ACTOR, { action: "purchase_order.expire", outcome: "ok" }, envelope.requestId);
            return done;
          }, true),
        );
        if (expired) {
          log("po_expired");
          return { status: "cancelled", reason: "Not approved within 7 days, so it was cancelled." };
        }
      }
      order = await read("read order after approval");
    }

    if (order?.status === "approved") {
      if (!(await wait("wait for send", PO_EVENTS.sent, SEND_TIMEOUT))) {
        return { status: "approved", reason: "Not sent within 30 days of approval; the run stopped following it." };
      }
      order = await read("read order after send");
    }

    if (order?.status === "sent" && order.expected_at) {
      const expected = order.expected_at;
      const first = await step.do("time to first reminder", async () => msUntil(expected, 1));
      if (!(await wait("wait for delivery 1", PO_EVENTS.delivery, first))) {
        await step.do("first reminder", DB_STEP, () =>
          inCompany(async (query) => {
            const done = await remindIfLate(query, org, poRef, 1, false);
            if (done) await auditBackground(query, org, PO_WORKFLOW_ACTOR, { action: "purchase_order.remind", outcome: "ok" }, envelope.requestId);
            return done;
          }, true),
        );
        const second = await step.do("time to second reminder", async () => msUntil(expected, 3));
        if (!(await wait("wait for delivery 2", PO_EVENTS.delivery, second))) {
          const overdue = await step.do("second reminder and overdue", DB_STEP, () =>
            inCompany(async (query) => {
              const done = await remindIfLate(query, org, poRef, 3, true);
              if (done) await auditBackground(query, org, PO_WORKFLOW_ACTOR, { action: "purchase_order.overdue", outcome: "ok" }, envelope.requestId);
              return done;
            }, true),
          );
          if (overdue) log("po_overdue");
          await wait("wait for delivery 3", PO_EVENTS.delivery, LAST_DELIVERY_WAIT);
        }
      }
      order = await read("read order at the end");
    }

    return { status: order?.status ?? "missing", reason: "The run stopped following this order." };
  }
}

/** The binding the tools use (cloudflare.config.ts). */
export type PoWorkflowBindings = { PO_APPROVALS: Workflow<PoWorkflowParams> };

/** Starts the run for a new order. Its id is stored on the order, so later tools can wake it. */
export async function startPoWorkflow(env: PoWorkflowBindings, id: string, envelope: TenantEnvelope, poRef: string): Promise<void> {
  // Cloudflare doesn't trace a Workflow binding call by itself, so it gets its own span.
  await withSpan("workflow.create", { "stockroom.org": envelope.orgId, "workflow.instance_id": id }, () =>
    env.PO_APPROVALS.create({ id, params: { envelope, po_ref: poRef } }),
  );
}

/** The state of an order's run (running, waiting, complete, terminated...), or "none" if it can't be read. */
export async function poWorkflowStatus(env: PoWorkflowBindings, id: string | null): Promise<string> {
  if (!id) return "none";
  try {
    return await withSpan("workflow.status", { "workflow.instance_id": id }, async () => (await (await env.PO_APPROVALS.get(id)).status()).status);
  } catch {
    return "none";
  }
}

/**
 * Wakes an order's run. Best effort: the order in Neon is already changed,
 * and the run re-reads it at every step, so a run that can't be reached
 * (an old sample order with no run, or one that already ended) changes
 * nothing that matters. Logged, never thrown.
 */
export async function nudgePoWorkflow(env: PoWorkflowBindings, id: string | null, type: PoEvent, envelope: TenantEnvelope): Promise<void> {
  if (!id) return;
  try {
    await withSpan(type === PO_EVENTS.closed ? "workflow.terminate" : "workflow.send_event", { "stockroom.org": envelope.orgId, "workflow.instance_id": id, "workflow.event": type }, async () => {
      const instance = await env.PO_APPROVALS.get(id);
      if (type === PO_EVENTS.closed) await instance.terminate();
      else await instance.sendEvent({ type, payload: {} });
    });
  } catch (error) {
    console.log(JSON.stringify({ ...logFields(envelope), event: "po_workflow_not_reached", workflow: id, type, error: error instanceof Error ? error.name : "unknown" }));
  }
}
