import { z } from "zod";

// The output shapes the inventory, supplier and purchase order tools share
// (Zod 4: one schema gives the TypeScript type, the runtime check and the
// JSON Schema the client sees). The SDK checks every structuredContent
// against its tool's outputSchema, so these must match the SQL in
// src/inventory.ts and src/purchase-orders.ts exactly.

/** A SKU: capitals, digits and dashes, as the products table stores it (lower case is accepted; the server upper-cases it). */
export const Sku = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{1,31}$/, "A SKU is 2 to 32 letters, digits or dashes, such as CHN-RICE-5KG.")
  .describe("The product's SKU, such as CHN-RICE-5KG, as list_products shows it.");

/** A purchase order reference: PO- and 8 letters or digits. */
export const PoRef = z
  .string()
  .regex(/^[Pp][Oo]-[A-Za-z0-9]{8}$/, "A purchase order reference looks like PO-7K2M9QXA.")
  .describe("The purchase order's reference, such as PO-7K2M9QXA, as list_purchase_orders shows it.");

export const SupplierId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).describe("The supplier's id, as list_suppliers shows it.");

/** Free text people write: a note, a reason. Shown to the model as data only (src/guard.ts). */
export const Note = (max: number, what: string) => z.string().trim().min(1).max(max).describe(what);

export const ProductOut = z.object({
  product_id: z.number(),
  sku: z.string(),
  name: z.string(),
  unit: z.string().describe("What one unit is, such as bag or carton of 12."),
  on_hand: z.number().describe("Units in stock now."),
  reorder_point: z.number().describe("At or below this many units, the product should be reordered."),
  reorder_qty: z.number().describe("How many units to order when it is reordered."),
  unit_cost: z.number().describe("PKR per unit, what the company usually pays."),
  stock_value: z.number().describe("on_hand × unit_cost, in PKR."),
  on_order: z.number().describe("Units on open purchase orders (waiting for approval, approved, sent or overdue)."),
  below_reorder_point: z.boolean(),
  supplier_id: z.number().nullable().describe("The preferred supplier's id, or null."),
  supplier: z.string().nullable().describe("The preferred supplier's name, or null."),
  archived: z.boolean(),
});

export const MovementOut = z.object({
  movement_id: z.number(),
  at: z.string().describe("When it was recorded (ISO 8601, UTC)."),
  sku: z.string(),
  product: z.string(),
  kind: z.enum(["receive", "sale", "adjust"]),
  qty_delta: z.number().describe("The change in units: positive adds stock, negative takes it away."),
  reason: z.string().nullable(),
  po_ref: z.string().nullable().describe("The purchase order a receipt came from, or null."),
  by: z.string().describe("The id of the user who recorded it."),
});

export const SupplierOut = z.object({
  supplier_id: z.number(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  lead_time_days: z.number().describe("Usual days from sending an order to delivery."),
  payment_terms: z.string().nullable(),
  notes: z.string().nullable(),
  products: z.number().describe("Products with this supplier as preferred supplier."),
  open_orders: z.number().describe("Purchase orders to this supplier not yet received or closed."),
  archived: z.boolean(),
});

export const PO_STATUSES = ["pending_approval", "approved", "rejected", "sent", "overdue", "received", "cancelled"] as const;

export const PoSummaryOut = z.object({
  po_ref: z.string(),
  status: z.enum(PO_STATUSES),
  supplier_id: z.number(),
  supplier: z.string(),
  total: z.number().describe("PKR: the sum of the lines, qty × unit cost."),
  lines: z.number().describe("How many products the order has."),
  requested_by: z.string().describe("The id of the user who created it."),
  created_at: z.string(),
  expected_at: z.string().nullable().describe("The expected delivery date (YYYY-MM-DD) once sent, or null."),
});

export const PoDetailOut = PoSummaryOut.extend({
  supplier_email: z.string().nullable(),
  supplier_phone: z.string().nullable(),
  supplier_lead_time_days: z.number(),
  notes: z.string().nullable(),
  approved_by: z.string().nullable().describe("Who approved it: a user id, or auto when it was below the approval threshold."),
  self_approved: z.boolean().describe("True if the admin approved an order they requested themselves."),
  sent_at: z.string().nullable(),
  received_at: z.string().nullable(),
  closed_reason: z.string().nullable(),
  days_late: z.number().nullable().describe("Days past the expected date for a sent or overdue order, else null."),
  lines_detail: z.array(
    z.object({ sku: z.string(), product: z.string(), unit: z.string(), qty: z.number(), unit_cost: z.number(), line_total: z.number() }),
  ),
  history: z.array(
    z.object({
      at: z.string(),
      event: z.enum(["created", "auto_approved", "approved", "self_approved", "rejected", "sent", "reminder", "overdue", "received", "cancelled", "expired"]),
      actor: z.string().describe("user:<id>, or service:po-workflow for reminders and expiry."),
      note: z.string().nullable(),
    }),
  ),
});

export const KpisOut = z.object({
  stock_value: z.number(),
  products: z.number(),
  below_reorder_point: z.number(),
  open_po_value: z.number(),
  open_pos: z.number(),
  pending_approval: z.number(),
  overdue_deliveries: z.number(),
  cost_of_sales_30d: z.number(),
  stock_turns: z.number().nullable(),
});

export const Paging = {
  limit: z.number().int().min(1).max(100).default(25).describe("How many to return, 1 to 100. Defaults to 25."),
  offset: z
    .number()
    .int()
    .min(0)
    .max(100_000)
    .default(0)
    .describe("How many to skip, for the next page: pass next_offset from the previous result. Leave it out for the first page."),
};

/** The next page's offset, or null on the last page. */
export const nextOffset = (offset: number, shown: number, total: number) => (offset + shown < total ? offset + shown : null);
