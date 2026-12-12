import { type Query, NotFound, Rejected } from "./db";
import { OPEN_PO_STATUSES, applyMovement, supplierById } from "./inventory";

// Purchase orders: every query and every status change, in one file.
//
// A purchase order's life (the client's answers in the step 21 interview):
//
//   pending_approval ──approve──▶ approved ──mark sent──▶ sent ──receive──▶ received
//          │   ▲ (at or over the        ▲ (below the threshold:  │
//          │   │  approval threshold)   │  approved at once)     ├─ +1 day late: reminder
//          │   │                                                 └─ +3 days late: reminder, overdue ──receive──▶ received
//          ├──reject──▶ rejected
//          └──7 days with no decision──▶ cancelled (expired, by the Workflow)
//   cancel: from any open status, by a manager (or by staff, their own order
//   while it waits for approval).
//
// Full deliveries only (partial deliveries are a known limit). Every change
// writes a purchase_order_history row with who did it: user:<id>, or
// service:po-workflow for what the approval Workflow does on a timer.
//
// The total is never stored: it is the sum of its lines (qty × the unit cost
// copied onto the line when the order was made), so it can't drift.

export type PoStatus = "pending_approval" | "approved" | "rejected" | "sent" | "overdue" | "received" | "cancelled";
export type HistoryEvent =
  | "created"
  | "auto_approved"
  | "approved"
  | "self_approved"
  | "rejected"
  | "sent"
  | "reminder"
  | "overdue"
  | "received"
  | "cancelled"
  | "expired";

/** The Workflow's identity in history rows and the audit log. */
export const PO_WORKFLOW_ACTOR = "service:po-workflow" as const;

export interface PoSummary {
  po_ref: string;
  status: PoStatus;
  supplier_id: number;
  supplier: string;
  total: number;
  lines: number;
  requested_by: string;
  created_at: string;
  expected_at: string | null;
}

export interface PoLine {
  sku: string;
  product: string;
  unit: string;
  qty: number;
  unit_cost: number;
  line_total: number;
}

export interface PoHistory {
  at: string;
  event: HistoryEvent;
  actor: string;
  note: string | null;
}

export interface PoDetail extends PoSummary {
  supplier_email: string | null;
  supplier_phone: string | null;
  supplier_lead_time_days: number;
  notes: string | null;
  approved_by: string | null;
  self_approved: boolean;
  sent_at: string | null;
  received_at: string | null;
  closed_reason: string | null;
  days_late: number | null;
  lines_detail: PoLine[];
  history: PoHistory[];
}

const ISO = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

const SUMMARY_SELECT = `
  SELECT po.po_ref, po.status, po.supplier_id::int AS supplier_id, s.name AS supplier,
         coalesce(t.total, 0)::float8 AS total, coalesce(t.lines, 0)::int AS lines,
         po.requested_by, ${ISO("po.created_at")} AS created_at,
         to_char(po.expected_at, 'YYYY-MM-DD') AS expected_at
  FROM purchase_orders po
  JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
  LEFT JOIN LATERAL (
    SELECT sum(pl.qty * pl.unit_cost) AS total, count(*) AS lines
    FROM purchase_order_lines pl WHERE pl.org_id = po.org_id AND pl.po_id = po.po_id
  ) t ON true`;

export async function listPurchaseOrders(
  query: Query,
  org: string,
  f: { status?: PoStatus | "open"; supplier_id?: number; limit: number; offset: number },
): Promise<{ orders: PoSummary[]; total: number }> {
  const statuses = f.status === "open" ? [...OPEN_PO_STATUSES] : f.status ? [f.status] : null;
  const where = `WHERE po.org_id = $1 AND ($2::text[] IS NULL OR po.status = ANY($2)) AND ($3::bigint IS NULL OR po.supplier_id = $3)`;
  const params = [org, statuses, f.supplier_id ?? null];
  const orders = await query<PoSummary & Record<string, unknown>>(
    `${SUMMARY_SELECT} ${where} ORDER BY po.created_at DESC, po.po_id DESC LIMIT $4 OFFSET $5`,
    [...params, f.limit, f.offset],
  );
  const [count] = await query<{ total: number }>(`SELECT count(*)::int AS total FROM purchase_orders po ${where}`, params);
  return { orders, total: count?.total ?? 0 };
}

interface PoRow {
  po_id: number;
  status: PoStatus;
  requested_by: string;
  workflow_id: string | null;
  supplier_id: number;
}

/** The order's row, locked for this transaction when `lock` is set, or a "not found" Rejected. */
async function poRow(query: Query, org: string, poRef: string, lock = false): Promise<PoRow> {
  const [row] = await query<PoRow & Record<string, unknown>>(
    `SELECT po_id::int AS po_id, status, requested_by, workflow_id, supplier_id::int AS supplier_id
     FROM purchase_orders WHERE org_id = $1 AND po_ref = $2 ${lock ? "FOR UPDATE" : ""}`,
    [org, poRef.toUpperCase()],
  );
  // The same answer for "never existed" and "another company's": row-level
  // security hides the other company's row, and the message reveals nothing.
  if (!row) throw new NotFound(`Purchase order ${poRef.toUpperCase()} was not found in this company. Check the reference with list_purchase_orders.`);
  return row;
}

export async function getPurchaseOrder(query: Query, org: string, poRef: string): Promise<PoDetail> {
  const { po_id } = await poRow(query, org, poRef);
  const [order] = await query<PoDetail & Record<string, unknown>>(
    `${SUMMARY_SELECT.replace("SELECT po.po_ref,", `SELECT s.email AS supplier_email, s.phone AS supplier_phone, s.lead_time_days AS supplier_lead_time_days,
         po.notes, po.approved_by, po.self_approved, ${ISO("po.sent_at")} AS sent_at, ${ISO("po.received_at")} AS received_at,
         po.closed_reason,
         CASE WHEN po.status IN ('sent', 'overdue') AND po.expected_at < current_date THEN (current_date - po.expected_at) END AS days_late,
         po.po_ref,`)}
     WHERE po.org_id = $1 AND po.po_id = $2`,
    [org, po_id],
  );
  const lines = await query<PoLine & Record<string, unknown>>(
    `SELECT p.sku, p.name AS product, p.unit, pl.qty, pl.unit_cost::float8 AS unit_cost, (pl.qty * pl.unit_cost)::float8 AS line_total
     FROM purchase_order_lines pl JOIN products p ON p.org_id = pl.org_id AND p.product_id = pl.product_id
     WHERE pl.org_id = $1 AND pl.po_id = $2 ORDER BY p.sku`,
    [org, po_id],
  );
  const history = await query<PoHistory & Record<string, unknown>>(
    `SELECT ${ISO("at")} AS at, event, actor, note FROM purchase_order_history
     WHERE org_id = $1 AND po_id = $2 ORDER BY at, history_id`,
    [org, po_id],
  );
  return { ...order!, lines_detail: lines, history };
}

async function addHistory(query: Query, org: string, poId: number, actor: string, event: HistoryEvent, note: string | null = null): Promise<void> {
  await query(`INSERT INTO purchase_order_history (org_id, po_id, actor, event, note) VALUES ($1, $2, $3, $4, $5)`, [org, poId, actor, event, note]);
}

export interface NewPurchaseOrder {
  po_ref: string;
  supplier_id: number;
  lines: { sku: string; qty: number }[];
  notes: string | null;
}

/** What an order would be, before it is saved: its priced lines and total. */
export interface PricedOrder {
  supplier: { supplier_id: number; name: string };
  lines: { product_id: number; sku: string; name: string; qty: number; unit_cost: number; line_total: number }[];
  total: number;
}

/**
 * Prices an order from today's unit costs, checking every product and the
 * supplier exist in this company, aren't archived, and each product appears
 * once. Throws Rejected with what to fix.
 */
export async function priceOrder(query: Query, org: string, supplierId: number, lines: { sku: string; qty: number }[]): Promise<PricedOrder> {
  const supplier = await supplierById(query, org, supplierId);
  if (supplier.archived) throw new Rejected(`Supplier ${supplier.name} is archived, so it can't get new orders.`);
  const skus = lines.map((l) => l.sku.toUpperCase());
  if (new Set(skus).size !== skus.length) throw new Rejected("Each product may appear once on an order: add the quantities together into one line.");
  const products = await query<{ product_id: number; sku: string; name: string; unit_cost: number; archived: boolean }>(
    `SELECT product_id::int AS product_id, sku, name, unit_cost::float8 AS unit_cost, archived_at IS NOT NULL AS archived
     FROM products WHERE org_id = $1 AND sku = ANY($2::text[])`,
    [org, skus],
  );
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const missing = skus.filter((s) => !bySku.has(s));
  if (missing.length) throw new NotFound(`No product with SKU ${missing.join(", ")} in this company. Check with list_products.`);
  const archived = products.filter((p) => p.archived).map((p) => p.sku);
  if (archived.length) throw new Rejected(`${archived.join(", ")} ${archived.length === 1 ? "is" : "are"} archived and can't be ordered.`);
  const priced = lines.map((l) => {
    const p = bySku.get(l.sku.toUpperCase())!;
    return { product_id: p.product_id, sku: p.sku, name: p.name, qty: l.qty, unit_cost: p.unit_cost, line_total: Math.round(l.qty * p.unit_cost * 100) / 100 };
  });
  return {
    supplier: { supplier_id: supplier.supplier_id, name: supplier.name },
    lines: priced,
    total: Math.round(priced.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100,
  };
}

/** The company's approval threshold, read from Neon (never from the KV cache) inside the order's own transaction. */
export async function approvalThreshold(query: Query, org: string, fallback: number): Promise<number> {
  const [row] = await query<{ threshold: number }>(`SELECT approval_threshold::float8 AS threshold FROM company_settings WHERE org_id = $1`, [org]);
  return row?.threshold ?? fallback;
}

/**
 * Saves a purchase order. Below the threshold it is approved at once
 * (history: created, auto_approved); at or over it, it waits for a manager.
 * Idempotent on po_ref: if the same person already saved an order with this
 * reference (a retried call), that order is returned unchanged, with
 * `existing: true`. Another person's reference is refused.
 */
export async function createPurchaseOrder(
  query: Query,
  org: string,
  userId: string,
  order: NewPurchaseOrder,
  priced: PricedOrder,
  threshold: number,
  workflowId: string,
): Promise<{ detail: PoDetail; existing: boolean }> {
  const ref = order.po_ref.toUpperCase();
  const [already] = await query<{ requested_by: string }>(`SELECT requested_by FROM purchase_orders WHERE org_id = $1 AND po_ref = $2`, [org, ref]);
  if (already) {
    if (already.requested_by !== userId) throw new Rejected(`The reference ${ref} is already used by another order. Leave po_ref out to get a new one.`);
    return { detail: await getPurchaseOrder(query, org, ref), existing: true };
  }
  const auto = priced.total < threshold;
  const [row] = await query<{ po_id: number }>(
    `INSERT INTO purchase_orders (org_id, po_ref, supplier_id, status, notes, requested_by, approved_by, approved_at, workflow_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING po_id::int AS po_id`,
    [org, ref, priced.supplier.supplier_id, auto ? "approved" : "pending_approval", order.notes, userId, auto ? "auto" : null, auto ? new Date() : null, workflowId],
  );
  const poId = row!.po_id;
  for (const line of priced.lines) {
    await query(`INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty, unit_cost) VALUES ($1, $2, $3, $4, $5)`, [
      org,
      poId,
      line.product_id,
      line.qty,
      line.unit_cost,
    ]);
  }
  await addHistory(query, org, poId, `user:${userId}`, "created");
  if (auto) await addHistory(query, org, poId, PO_WORKFLOW_ACTOR, "auto_approved", `Below the approval threshold of PKR ${threshold.toLocaleString("en-US")}.`);
  return { detail: await getPurchaseOrder(query, org, ref), existing: false };
}

/** Why a status change can't happen, in words the model can pass on. */
function wrongStatus(ref: string, status: PoStatus, action: string): Rejected {
  return new Rejected(`Purchase order ${ref} is ${status.replace("_", " ")}, so it can't be ${action}. Check it with get_purchase_order.`);
}

/**
 * Approves an order waiting for approval. The caller's role was read from the
 * database on this request (src/tenant.ts). A manager can't approve an order
 * they requested themselves; the admin may, and it is recorded as a
 * self-approval in the history and the audit log.
 */
export async function approvePurchaseOrder(
  query: Query,
  org: string,
  actor: { userId: string; role: "admin" | "manager" },
  poRef: string,
): Promise<{ detail: PoDetail; self_approved: boolean; workflow_id: string | null }> {
  const ref = poRef.toUpperCase();
  const po = await poRow(query, org, ref, true);
  if (po.status !== "pending_approval") throw wrongStatus(ref, po.status, "approved");
  const self = po.requested_by === actor.userId;
  if (self && actor.role !== "admin") {
    throw new Rejected(`You requested ${ref} yourself, so another manager or the company admin must approve it. Nothing was changed.`);
  }
  await query(
    `UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = now(), self_approved = $4, updated_at = now()
     WHERE org_id = $1 AND po_id = $2`,
    [org, po.po_id, actor.userId, self],
  );
  await addHistory(query, org, po.po_id, `user:${actor.userId}`, self ? "self_approved" : "approved", self ? "The admin approved an order they requested." : null);
  return { detail: await getPurchaseOrder(query, org, ref), self_approved: self, workflow_id: po.workflow_id };
}

export async function rejectPurchaseOrder(query: Query, org: string, userId: string, poRef: string, reason: string): Promise<{ detail: PoDetail; workflow_id: string | null }> {
  const ref = poRef.toUpperCase();
  const po = await poRow(query, org, ref, true);
  if (po.status !== "pending_approval") throw wrongStatus(ref, po.status, "rejected");
  await query(`UPDATE purchase_orders SET status = 'rejected', closed_reason = $3, updated_at = now() WHERE org_id = $1 AND po_id = $2`, [org, po.po_id, reason]);
  await addHistory(query, org, po.po_id, `user:${userId}`, "rejected", reason);
  return { detail: await getPurchaseOrder(query, org, ref), workflow_id: po.workflow_id };
}

/**
 * Marks an approved order as sent to the supplier. Stockroom sends no email:
 * the person sends it (the card shows the supplier's email and phone) and
 * records it here. The expected date defaults to today plus the supplier's
 * lead time.
 */
export async function markSent(
  query: Query,
  org: string,
  userId: string,
  poRef: string,
  expected: string | undefined,
): Promise<{ detail: PoDetail; workflow_id: string | null }> {
  const ref = poRef.toUpperCase();
  const po = await poRow(query, org, ref, true);
  if (po.status !== "approved") throw wrongStatus(ref, po.status, "marked as sent");
  await query(
    `UPDATE purchase_orders po SET status = 'sent', sent_at = now(), updated_at = now(),
       expected_at = coalesce($3::date, current_date + (SELECT s.lead_time_days FROM suppliers s WHERE s.org_id = po.org_id AND s.supplier_id = po.supplier_id))
     WHERE po.org_id = $1 AND po.po_id = $2`,
    [org, po.po_id, expected ?? null],
  );
  await addHistory(query, org, po.po_id, `user:${userId}`, "sent");
  return { detail: await getPurchaseOrder(query, org, ref), workflow_id: po.workflow_id };
}

/**
 * Records the full delivery of a sent (or overdue) order: one receive
 * movement per line, which adds the stock, then the order is received. A
 * retried call is safe: each line can be received only once (a unique index
 * on the movement's po_line_id), and an order already received is reported
 * as such without changing anything.
 */
export async function receivePurchaseOrder(
  query: Query,
  org: string,
  userId: string,
  poRef: string,
): Promise<{ detail: PoDetail; already: boolean; workflow_id: string | null }> {
  const ref = poRef.toUpperCase();
  const po = await poRow(query, org, ref, true);
  if (po.status === "received") return { detail: await getPurchaseOrder(query, org, ref), already: true, workflow_id: po.workflow_id };
  if (po.status !== "sent" && po.status !== "overdue") throw wrongStatus(ref, po.status, "received (only sent or overdue orders can be)");
  const lines = await query<{ po_line_id: number; product_id: number; qty: number }>(
    `SELECT po_line_id::int AS po_line_id, product_id::int AS product_id, qty FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2`,
    [org, po.po_id],
  );
  for (const line of lines) {
    await applyMovement(query, org, {
      productId: line.product_id,
      delta: line.qty,
      kind: "receive",
      reason: `Received on ${ref}`,
      by: userId,
      poId: po.po_id,
      poLineId: line.po_line_id,
    });
  }
  await query(
    `UPDATE purchase_orders SET status = 'received', received_at = now(), received_by = $3, updated_at = now() WHERE org_id = $1 AND po_id = $2`,
    [org, po.po_id, userId],
  );
  await addHistory(query, org, po.po_id, `user:${userId}`, "received", "Full delivery.");
  return { detail: await getPurchaseOrder(query, org, ref), already: false, workflow_id: po.workflow_id };
}

/** What cancel_purchase_order checks before it asks for confirmation. */
export async function cancellable(
  query: Query,
  org: string,
  actor: { userId: string; role: string },
  poRef: string,
): Promise<{ status: PoStatus; total: number; supplier: string }> {
  const ref = poRef.toUpperCase();
  const po = await poRow(query, org, ref);
  if (!(OPEN_PO_STATUSES as readonly string[]).includes(po.status)) throw wrongStatus(ref, po.status, "cancelled");
  const manager = actor.role === "admin" || actor.role === "manager";
  if (!manager && !(po.status === "pending_approval" && po.requested_by === actor.userId)) {
    throw new Rejected(
      `Staff can cancel only their own orders while they wait for approval, and ${ref} is ${po.status.replace("_", " ")}${po.requested_by === actor.userId ? "" : " and was requested by someone else"}. Ask a manager to cancel it.`,
    );
  }
  const [summary] = await query<PoSummary & Record<string, unknown>>(`${SUMMARY_SELECT} WHERE po.org_id = $1 AND po.po_id = $2`, [org, po.po_id]);
  return { status: po.status, total: summary?.total ?? 0, supplier: summary?.supplier ?? "" };
}

export async function cancelPurchaseOrder(
  query: Query,
  org: string,
  actor: { userId: string; role: string },
  poRef: string,
  reason: string,
): Promise<{ detail: PoDetail; workflow_id: string | null }> {
  const ref = poRef.toUpperCase();
  await cancellable(query, org, actor, ref);
  const po = await poRow(query, org, ref, true);
  await query(`UPDATE purchase_orders SET status = 'cancelled', closed_reason = $3, updated_at = now() WHERE org_id = $1 AND po_id = $2`, [org, po.po_id, reason]);
  await addHistory(query, org, po.po_id, `user:${actor.userId}`, "cancelled", reason);
  return { detail: await getPurchaseOrder(query, org, ref), workflow_id: po.workflow_id };
}

// ---------------------------------------------------------------------------
// What the approval Workflow does on its timers (src/po-workflow.ts), as
// service:po-workflow. Each one re-reads the order and acts only if it is
// still in the status the timer was waiting on, so a timer that fires just
// after a person acted changes nothing.

export async function workflowView(query: Query, org: string, poRef: string): Promise<{ status: PoStatus; expected_at: string | null } | null> {
  const [row] = await query<{ status: PoStatus; expected_at: string | null }>(
    `SELECT status, to_char(expected_at, 'YYYY-MM-DD') AS expected_at FROM purchase_orders WHERE org_id = $1 AND po_ref = $2`,
    [org, poRef],
  );
  return row ?? null;
}

/** 7 days without a decision: the order is cancelled as expired. */
export async function expireIfPending(query: Query, org: string, poRef: string): Promise<boolean> {
  const [row] = await query<{ po_id: number }>(
    `UPDATE purchase_orders SET status = 'cancelled', closed_reason = 'Expired: not approved within 7 days.', updated_at = now()
     WHERE org_id = $1 AND po_ref = $2 AND status = 'pending_approval' RETURNING po_id::int AS po_id`,
    [org, poRef],
  );
  if (row) await addHistory(query, org, row.po_id, PO_WORKFLOW_ACTOR, "expired", "Not approved within 7 days, so it was cancelled.");
  return Boolean(row);
}

/** A reminder that a sent order is late; with `overdue`, the order is also marked overdue. */
export async function remindIfLate(query: Query, org: string, poRef: string, daysLate: number, overdue: boolean): Promise<boolean> {
  const [row] = await query<{ po_id: number }>(
    `SELECT po_id::int AS po_id FROM purchase_orders WHERE org_id = $1 AND po_ref = $2 AND status = 'sent' FOR UPDATE`,
    [org, poRef],
  );
  if (!row) return false;
  await addHistory(query, org, row.po_id, PO_WORKFLOW_ACTOR, "reminder", `Delivery is ${daysLate} day${daysLate === 1 ? "" : "s"} late. Call the supplier.`);
  if (overdue) {
    await query(`UPDATE purchase_orders SET status = 'overdue', updated_at = now() WHERE org_id = $1 AND po_id = $2`, [org, row.po_id]);
    await addHistory(query, org, row.po_id, PO_WORKFLOW_ACTOR, "overdue", `Marked overdue: ${daysLate} days past the expected date.`);
  }
  return true;
}
