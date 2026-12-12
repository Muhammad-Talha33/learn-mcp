import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Confirm, confirmationInputs, withConfirmation } from "./confirm";
import { Rejected } from "./db";
import { PO_EVENTS, type PoWorkflowBindings, newWorkflowId, nudgePoWorkflow, poWorkflowStatus, startPoWorkflow } from "./po-workflow";
import {
  type PoDetail,
  type PoSummary,
  approvalThreshold,
  approvePurchaseOrder,
  cancelPurchaseOrder,
  cancellable,
  createPurchaseOrder,
  getPurchaseOrder,
  listPurchaseOrders,
  markSent,
  priceOrder,
  receivePurchaseOrder,
  rejectPurchaseOrder,
} from "./purchase-orders";
import { Note, PO_STATUSES, Paging, PoDetailOut, PoRef, PoSummaryOut, Sku, SupplierId, nextOffset } from "./schemas";
import { DEFAULT_SETTINGS } from "./settings";
import { type Tenant, canManage, envelopeFor, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, type ToolReturn, managersOnly, recoverable } from "./tool-helpers";
import { newPoRef } from "./user-state";
import type { WriteLimit } from "./write-limit";

// Purchase orders: list and read them, create one, and move it along its life
// (approve or reject, mark sent, confirm delivery, cancel). The rules come
// from the client's answers in the design interview (NOTES.md):
//
//   - anyone in the company can create an order and confirm a delivery;
//   - only a manager or the admin approves, rejects or marks an order sent,
//     with their role read from the database on this very request;
//   - a manager can't approve their own order; the admin may (self_approved);
//   - an order below the company's approval threshold (PKR 50,000 unless the
//     admin changed it) is approved at once; at or over it, the person
//     creating it confirms first (a form, or the two-call fallback), and it
//     waits for a manager.
//
// Each order has a run of the PurchaseOrderApproval Workflow
// (src/po-workflow.ts) that keeps its timers. Every tool here changes Neon
// first, in one transaction, and only then nudges the run, best effort.

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const statusWords = (s: string) => s.replace("_", " ");

export function summaryLine(o: PoSummary): string {
  return `- ${o.po_ref}: ${statusWords(o.status)}, ${o.supplier}, ${o.lines} line(s), ${pkr(o.total)}${o.expected_at ? `, expected ${o.expected_at}` : ""}`;
}

/** The order in a few lines, for hosts that show only text. */
export function detailText(o: PoDetail): string {
  const lines = o.lines_detail.map((l) => `  - ${l.sku} ${l.product}: ${l.qty} × ${pkr(l.unit_cost)} = ${pkr(l.line_total)}`);
  const late = o.days_late ? ` It is ${o.days_late} day(s) late.` : "";
  const contact = [o.supplier_email, o.supplier_phone].filter(Boolean).join(", ");
  return (
    `${o.po_ref} to ${o.supplier}${contact ? ` (${contact})` : ""}: ${statusWords(o.status)}, total ${pkr(o.total)}.${late}\n` +
    `${lines.join("\n")}\n` +
    `Last change: ${o.history.at(-1)?.event ?? "created"} at ${o.history.at(-1)?.at ?? o.created_at}.`
  );
}

/** What a person can do next with an order, given their role. */
export function nextSteps(o: Pick<PoDetail, "status" | "requested_by">, tenant: Pick<Tenant, "role" | "userId">): string[] {
  const manager = canManage(tenant.role);
  switch (o.status) {
    case "pending_approval":
      return manager
        ? o.requested_by === tenant.userId && tenant.role !== "admin"
          ? ["Another manager or the admin must approve it (you requested it).", "cancel_purchase_order"]
          : ["approve_purchase_order", "reject_purchase_order", "cancel_purchase_order"]
        : ["A manager must approve it.", ...(o.requested_by === tenant.userId ? ["cancel_purchase_order"] : [])];
    case "approved":
      return manager ? ["Send it to the supplier, then mark_purchase_order_sent", "cancel_purchase_order"] : ["A manager sends it to the supplier."];
    case "sent":
    case "overdue":
      return ["confirm_delivery when it arrives", ...(manager ? ["cancel_purchase_order"] : [])];
    default:
      return [];
  }
}

export const OrderLines = z
  .array(z.object({ sku: Sku, qty: z.number().int().min(1).max(100_000).describe("Whole units, 1 to 100,000.") }))
  .min(1)
  .max(25)
  .describe("The products and quantities, 1 to 25 lines, each product once.");

export interface PoDeps {
  data: TenantData;
  tenant: Tenant;
  confirm: Confirm;
  env: PoWorkflowBindings;
}

/**
 * The one way an order is placed, for create_purchase_order and
 * submit_po_draft. Prices it, and if the total is at or over the approval
 * threshold asks the person to confirm (type ORDER) before anything is saved.
 * Then saves it, approved at once below the threshold, and starts its
 * Workflow run. `confirmArgs` are what the confirmation is sealed to.
 */
export async function placeOrder(
  deps: PoDeps,
  ctx: ServerContext,
  tool: string,
  order: { po_ref: string; supplier_id: number; lines: { sku: string; qty: number }[]; notes: string | null },
  confirmArgs: Record<string, unknown>,
  confirmInput: { confirmation_token?: string | undefined; confirm_text?: string | undefined },
): Promise<{ result: ToolReturn } | { detail: PoDetail; existing: boolean }> {
  const { data, tenant } = deps;
  const ref = order.po_ref.toUpperCase();
  // A retried call for an order already saved: answer with it, ask nothing.
  const already = await data.run(async (q) => {
    const [row] = await q<{ requested_by: string }>(`SELECT requested_by FROM purchase_orders WHERE org_id = $1 AND po_ref = $2`, [tenant.orgId, ref]);
    if (!row) return null;
    if (row.requested_by !== tenant.userId) throw new Rejected(`The reference ${ref} is already used by another order. Leave po_ref out to get a new one.`);
    return getPurchaseOrder(q, tenant.orgId, ref);
  });
  if (already) return { detail: already, existing: true };

  const { priced, threshold } = await data.run(async (q) => ({
    priced: await priceOrder(q, tenant.orgId, order.supplier_id, order.lines),
    threshold: await approvalThreshold(q, tenant.orgId, DEFAULT_SETTINGS.approval_threshold),
  }));
  if (priced.total >= threshold) {
    const gate = await deps.confirm(
      ctx,
      {
        tool,
        args: confirmArgs,
        word: "ORDER",
        summary: `Purchase order to ${priced.supplier.name} for ${priced.lines.length} product(s), total ${pkr(priced.total)}, at or over the approval threshold of ${pkr(threshold)}.`,
        consequence: "It commits the company to this spend once a manager approves it, and it will wait for a manager's approval.",
      },
      confirmInput,
    );
    if (!gate.proceed) return { result: gate.result };
  }

  const workflowId = newWorkflowId();
  const saved = await data.run(
    async (q) => {
      // Priced and checked again inside the write: a cost or the threshold
      // may have changed while the person confirmed.
      const fresh = await priceOrder(q, tenant.orgId, order.supplier_id, order.lines);
      const limit = await approvalThreshold(q, tenant.orgId, DEFAULT_SETTINGS.approval_threshold);
      if (fresh.total >= limit && priced.total < threshold) {
        throw new Rejected(`The total is now ${pkr(fresh.total)}, at or over the approval threshold of ${pkr(limit)}, so it needs your confirmation. Call ${tool} again.`);
      }
      return createPurchaseOrder(q, tenant.orgId, tenant.userId, { ...order, po_ref: ref }, fresh, limit, workflowId);
    },
    { write: true },
  );
  if (!saved.existing) {
    try {
      await startPoWorkflow(deps.env, workflowId, envelopeFor(tenant), ref);
    } catch (error) {
      // The order is saved and every person's action still works; only the
      // reminders and expiry are missing. Logged so it can be looked into.
      console.error(JSON.stringify({ ...logFields(tenant), event: "po_workflow_not_started", po_ref: ref, error: error instanceof Error ? error.name : "unknown" }));
    }
  }
  return saved;
}

/** The text for a newly placed order. */
export function placedText(o: PoDetail, existing: boolean): string {
  if (existing) return `${o.po_ref} was already saved; nothing new was created.\n${detailText(o)}`;
  const how =
    o.status === "approved"
      ? "It is below the approval threshold, so it was approved at once. A manager sends it to the supplier, then marks it sent."
      : "It is at or over the approval threshold, so it now waits for a manager's approval (within 7 days, or it expires).";
  return `Created ${o.po_ref}. ${how}\n${detailText(o)}`;
}

export function registerPoTools(server: McpServer, deps: PoDeps, limited: WriteLimit): void {
  const { data, tenant, env } = deps;
  const envelope = envelopeFor(tenant);
  const DetailResult = z.object({ order: PoDetailOut, next_steps: z.array(z.string()) });
  const answer = (o: PoDetail, text: string) => ({
    content: [{ type: "text" as const, text }],
    structuredContent: { order: o, next_steps: nextSteps(o, tenant) },
  });

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List the company's purchase orders, newest first, with status, supplier, total and expected date. status 'open' means not yet received or closed. " +
        "Use it for questions such as 'what is waiting for approval?' or 'what is overdue?'. To show one order on screen use show_purchase_order. Changes nothing.",
      inputSchema: z.object({
        status: z.enum([...PO_STATUSES, "open"]).optional().describe("Only orders in this status; 'open' for every order not yet received, rejected or cancelled."),
        supplier_id: SupplierId.optional(),
        ...Paging,
      }),
      outputSchema: z.object({ orders: z.array(PoSummaryOut), total: z.number(), next_offset: z.number().nullable() }),
      annotations: { title: "List purchase orders", ...READ_ONLY },
    },
    recoverable(tenant, "list_purchase_orders", async (args) => {
      const { orders, total } = await data.run((q) => listPurchaseOrders(q, tenant.orgId, args));
      const next = nextOffset(args.offset, orders.length, total);
      return {
        content: [
          {
            type: "text",
            text: orders.length
              ? `${total} order(s); showing ${orders.length}:\n${orders.map(summaryLine).join("\n")}${next !== null ? `\nMore: pass offset ${next}.` : ""}`
              : "No purchase orders match.",
          },
        ],
        structuredContent: { orders, total, next_offset: next },
      };
    }),
  );

  server.registerTool(
    "get_purchase_order",
    {
      title: "Read a purchase order",
      description:
        "Read one purchase order in full: supplier contact, lines, total, status, who approved it, expected date, days late and its history (including reminders). " +
        "Answers in words and data; to show it as a card with buttons, use show_purchase_order. Changes nothing.",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: DetailResult,
      annotations: { title: "Read a purchase order", ...READ_ONLY },
    },
    recoverable(tenant, "get_purchase_order", async ({ po_ref }) => {
      const order = await data.run((q) => getPurchaseOrder(q, tenant.orgId, po_ref));
      return answer(order, detailText(order));
    }),
  );

  server.registerTool(
    "get_purchase_order_status",
    {
      title: "Check a purchase order's progress",
      description:
        "Check where a purchase order is in its life and what happens next: its status, days late, the last thing that happened, what the user can do now, " +
        "and the state of its background run (which keeps the 7-day approval expiry and the delivery reminders). Use it for 'where is my order?'. Changes nothing.",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: z.object({
        po_ref: z.string(),
        status: z.enum(PO_STATUSES),
        days_late: z.number().nullable(),
        last_event: z.string(),
        next_steps: z.array(z.string()),
        background: z.string().describe("The Workflow run's state: running, waiting, complete, terminated, errored, or none."),
      }),
      annotations: { title: "Check a purchase order's progress", ...READ_ONLY },
    },
    recoverable(tenant, "get_purchase_order_status", async ({ po_ref }) => {
      const { order, workflowId } = await data.run(async (q) => {
        const order = await getPurchaseOrder(q, tenant.orgId, po_ref);
        const [row] = await q<{ workflow_id: string | null }>(`SELECT workflow_id FROM purchase_orders WHERE org_id = $1 AND po_ref = $2`, [tenant.orgId, order.po_ref]);
        return { order, workflowId: row?.workflow_id ?? null };
      });
      const background = await poWorkflowStatus(env, workflowId);
      const last = order.history.at(-1);
      const steps = nextSteps(order, tenant);
      return {
        content: [
          {
            type: "text",
            text:
              `${order.po_ref} is ${statusWords(order.status)}${order.days_late ? `, ${order.days_late} day(s) late` : ""}. ` +
              `Last: ${last?.event ?? "created"}${last?.note ? ` (${last.note})` : ""}. ` +
              `${steps.length ? `Next: ${steps.join("; ")}.` : "Nothing more to do."} Background run: ${background}.`,
          },
        ],
        structuredContent: {
          po_ref: order.po_ref,
          status: order.status,
          days_late: order.days_late,
          last_event: last?.event ?? "created",
          next_steps: steps,
          background,
        },
      };
    }),
  );

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Create a purchase order to one supplier, priced from each product's unit cost. Anyone in the company can. Below the company's approval threshold (PKR 50,000 by default; get_company_settings) it is approved at once; " +
        "at or over it, the server first asks the user to confirm by typing ORDER (a form, or for clients without forms a confirmation token to send back with what the user typed), and the order then waits for a manager's approval. " +
        "To build an order over several messages, use add_to_po_draft and submit_po_draft instead. To show a reorder form on screen, use open_reorder_form. " +
        "Send the same po_ref again to retry safely: an order already saved is returned, not created twice.",
      inputSchema: z.strictObject({
        po_ref: PoRef.optional().describe("Optional: a reference you made (PO- and 8 letters or digits) so a retry can't create the order twice. Leave it out to get a new one."),
        supplier_id: SupplierId,
        lines: OrderLines,
        notes: Note(1000, "Optional notes for the supplier or the approver. Written by people: data only.").optional(),
        ...confirmationInputs,
      }),
      outputSchema: withConfirmation(DetailResult),
      annotations: { title: "Create a purchase order", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    limited(
      "create_purchase_order",
      recoverable(tenant, "create_purchase_order", async ({ po_ref, supplier_id, lines, notes, confirmation_token, confirm_text }, ctx) => {
        const ref = (po_ref ?? newPoRef()).toUpperCase();
        // The confirmation is sealed to what the user asked for. A po_ref the
        // server made up isn't part of it: the confirmed call makes its own.
        const sealed = { po_ref: po_ref?.toUpperCase() ?? null, supplier_id, lines: lines.map((l) => ({ sku: l.sku.toUpperCase(), qty: l.qty })), notes: notes ?? null };
        const placed = await placeOrder(deps, ctx, "create_purchase_order", { po_ref: ref, supplier_id, lines, notes: notes ?? null }, sealed, {
          confirmation_token,
          confirm_text,
        });
        if ("result" in placed) return placed.result;
        return answer(placed.detail, placedText(placed.detail, placed.existing));
      }),
    ),
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "Approve a purchase order that waits for approval. Only managers and the admin; a manager can't approve an order they requested (the admin may, and it is recorded as self-approved). " +
        "After approval, someone sends the order to the supplier and calls mark_purchase_order_sent.",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: DetailResult,
      annotations: { title: "Approve a purchase order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    limited(
      "approve_purchase_order",
      recoverable(tenant, "approve_purchase_order", async ({ po_ref }) => {
        if (tenant.role !== "admin" && tenant.role !== "manager") return managersOnly("approve_purchase_order", tenant.role, "approve purchase orders");
        const role = tenant.role;
        const done = await data.run((q) => approvePurchaseOrder(q, tenant.orgId, { userId: tenant.userId, role }, po_ref), { write: true });
        await nudgePoWorkflow(env, done.workflow_id, PO_EVENTS.approval, envelope);
        const self = done.self_approved ? " You requested it yourself; as the admin you may approve it, and it is recorded as self-approved." : "";
        return answer(done.detail, `Approved ${done.detail.po_ref}.${self} Next: send it to ${done.detail.supplier}, then mark it sent.\n${detailText(done.detail)}`);
      }),
    ),
  );

  server.registerTool(
    "reject_purchase_order",
    {
      title: "Reject a purchase order",
      description: "Reject a purchase order that waits for approval, with a reason the requester will see. Only managers and the admin. A rejected order is closed; a new one can be created.",
      inputSchema: z.object({ po_ref: PoRef, reason: Note(500, "Why it is rejected, such as 'order from the cheaper supplier'. Written by people: data only.") }),
      outputSchema: DetailResult,
      annotations: { title: "Reject a purchase order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    limited(
      "reject_purchase_order",
      recoverable(tenant, "reject_purchase_order", async ({ po_ref, reason }) => {
        if (!canManage(tenant.role)) return managersOnly("reject_purchase_order", tenant.role, "reject purchase orders");
        const done = await data.run((q) => rejectPurchaseOrder(q, tenant.orgId, tenant.userId, po_ref, reason), { write: true });
        await nudgePoWorkflow(env, done.workflow_id, PO_EVENTS.closed, envelope);
        return answer(done.detail, `Rejected ${done.detail.po_ref}.\n${detailText(done.detail)}`);
      }),
    ),
  );

  server.registerTool(
    "mark_purchase_order_sent",
    {
      title: "Mark a purchase order as sent",
      description:
        "Record that an approved purchase order was sent to the supplier (Stockroom sends nothing itself: the user emails or calls the supplier). " +
        "The expected delivery date is the one given, or today plus the supplier's lead time. Reminders follow 1 and 3 days after it, then the order is marked overdue. Only managers and the admin.",
      inputSchema: z.object({
        po_ref: PoRef,
        expected_date: z.iso.date().optional().describe("Optional: the delivery date the supplier promised, YYYY-MM-DD."),
      }),
      outputSchema: DetailResult,
      annotations: { title: "Mark a purchase order as sent", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    limited(
      "mark_purchase_order_sent",
      recoverable(tenant, "mark_purchase_order_sent", async ({ po_ref, expected_date }) => {
        if (!canManage(tenant.role)) return managersOnly("mark_purchase_order_sent", tenant.role, "mark purchase orders as sent");
        if (expected_date) {
          const days = (Date.parse(`${expected_date}T00:00:00Z`) - Date.parse(new Date().toISOString().slice(0, 10))) / 86_400_000;
          if (days < 0 || days > 365) throw new Rejected("expected_date must be today or within the next year.");
        }
        const done = await data.run((q) => markSent(q, tenant.orgId, tenant.userId, po_ref, expected_date), { write: true });
        await nudgePoWorkflow(env, done.workflow_id, PO_EVENTS.sent, envelope);
        return answer(done.detail, `Marked ${done.detail.po_ref} as sent. Expected ${done.detail.expected_at}.\n${detailText(done.detail)}`);
      }),
    ),
  );

  server.registerTool(
    "confirm_delivery",
    {
      title: "Confirm a delivery",
      description:
        "Record that a sent (or overdue) purchase order arrived in full: every line's quantity is added to stock and the order is closed as received. Anyone in the company can. " +
        "Partial deliveries aren't supported: if only some arrived, record those with record_stock_movement (receive) and ask a manager. Safe to retry: a delivery is never counted twice.",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: DetailResult,
      annotations: { title: "Confirm a delivery", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    limited(
      "confirm_delivery",
      recoverable(tenant, "confirm_delivery", async ({ po_ref }) => {
        const done = await data.run((q) => receivePurchaseOrder(q, tenant.orgId, tenant.userId, po_ref), { write: true });
        if (!done.already) await nudgePoWorkflow(env, done.workflow_id, PO_EVENTS.delivery, envelope);
        const units = done.detail.lines_detail.reduce((sum, l) => sum + l.qty, 0);
        return answer(
          done.detail,
          done.already ? `${done.detail.po_ref} was already received; stock was not changed again.` : `Received ${done.detail.po_ref}: ${units} unit(s) added to stock.\n${detailText(done.detail)}`,
        );
      }),
    ),
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancel an open purchase order (waiting for approval, approved, sent or overdue). Managers and the admin can cancel any; staff only their own while it waits for approval. " +
        "The server asks the user to confirm by typing the order's reference (a form, or for clients without forms a confirmation token to send back with what the user typed). " +
        "If it was already sent, tell the supplier too.",
      inputSchema: z.strictObject({ po_ref: PoRef, reason: Note(500, "Why it is cancelled. Written by people: data only."), ...confirmationInputs }),
      outputSchema: withConfirmation(DetailResult),
      annotations: { title: "Cancel a purchase order", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    limited(
      "cancel_purchase_order",
      recoverable(tenant, "cancel_purchase_order", async ({ po_ref, reason, confirmation_token, confirm_text }, ctx) => {
        const ref = po_ref.toUpperCase();
        const check = await data.run((q) => cancellable(q, tenant.orgId, tenant, ref));
        const gate = await deps.confirm(
          ctx,
          {
            tool: "cancel_purchase_order",
            args: { po_ref: ref, reason },
            word: ref,
            summary: `${ref} to ${check.supplier} (${statusWords(check.status)}, ${pkr(check.total)}) will be cancelled${check.status === "sent" || check.status === "overdue" ? "; tell the supplier too" : ""}.`,
          },
          { confirmation_token, confirm_text },
        );
        if (!gate.proceed) return gate.result;
        const done = await data.run((q) => cancelPurchaseOrder(q, tenant.orgId, tenant, ref, reason), { write: true });
        await nudgePoWorkflow(env, done.workflow_id, PO_EVENTS.closed, envelope);
        return answer(done.detail, `Cancelled ${ref}.\n${detailText(done.detail)}`);
      }),
    ),
  );
}
