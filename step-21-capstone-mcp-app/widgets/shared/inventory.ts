// The shapes the four Stockroom Inventory screens receive, as the server's
// output schemas (src/schemas.ts, src/screen-tools.ts) describe them. Kept as
// plain types here because the widgets are bundled on their own and never
// import server code.

export type Role = "admin" | "manager" | "staff";

export interface Viewer {
  role: Role;
  can_manage: boolean;
}

export interface Product {
  product_id: number;
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  unit_cost: number;
  stock_value: number;
  on_order: number;
  below_reorder_point: boolean;
  supplier_id: number | null;
  supplier: string | null;
  archived: boolean;
}

export interface Supplier {
  supplier_id: number;
  name: string;
  email: string | null;
  phone: string | null;
  lead_time_days: number;
  payment_terms: string | null;
  notes: string | null;
  products: number;
  open_orders: number;
  archived: boolean;
}

export type PoStatus = "pending_approval" | "approved" | "rejected" | "sent" | "overdue" | "received" | "cancelled";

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
  lines_detail: { sku: string; product: string; unit: string; qty: number; unit_cost: number; line_total: number }[];
  history: { at: string; event: string; actor: string; note: string | null }[];
}

/** What create_purchase_order and the other PO tools return. */
export interface PoResult {
  order?: PoDetail;
  next_steps?: string[];
  confirmation?: { status: "needs_confirmation" | "cancelled"; summary: string; confirm_text_required?: string; token?: string; expires_at?: string };
}

/** How a status reads to a person. */
export const STATUS_LABEL: Record<PoStatus, string> = {
  pending_approval: "Waiting for approval",
  approved: "Approved",
  rejected: "Rejected",
  sent: "Sent to supplier",
  overdue: "Overdue",
  received: "Received",
  cancelled: "Cancelled",
};
