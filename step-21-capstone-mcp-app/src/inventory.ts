import { type Query, NotFound, Rejected } from "./db";

// Stockroom Inventory's products, stock and suppliers: every query the tools
// run, in one file, so they can be read (and reviewed) together.
//
// Every function takes the Query of the caller's transaction, which
// forTenant() has already pointed at the caller's company (src/db.ts). The
// SQL still names org_id in every WHERE and JOIN: row-level security is the
// guarantee, and the explicit filter keeps the plans on the (org_id, ...)
// indexes. No function here takes a company id from a tool: `org` is always
// tenant.orgId.
//
// Numbers come back as JavaScript numbers (::int, ::float8): pg returns
// bigint and numeric as strings otherwise. Ids fit easily in an int.

/** Which purchase order statuses count as "on order": not yet received, not closed. */
export const OPEN_PO_STATUSES = ["pending_approval", "approved", "sent", "overdue"] as const;

export interface ProductRow {
  product_id: number;
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  unit_cost: number;
  stock_value: number;
  /** Units on purchase orders that are open (not received, not cancelled). */
  on_order: number;
  below_reorder_point: boolean;
  supplier_id: number | null;
  supplier: string | null;
  archived: boolean;
}

const PRODUCT_SELECT = `
  SELECT p.product_id::int AS product_id, p.sku, p.name, p.unit,
         coalesce(l.on_hand, 0)::int AS on_hand,
         p.reorder_point, p.reorder_qty,
         p.unit_cost::float8 AS unit_cost,
         (coalesce(l.on_hand, 0) * p.unit_cost)::float8 AS stock_value,
         coalesce(o.on_order, 0)::int AS on_order,
         coalesce(l.on_hand, 0) <= p.reorder_point AS below_reorder_point,
         p.preferred_supplier_id::int AS supplier_id, s.name AS supplier,
         p.archived_at IS NOT NULL AS archived
  FROM products p
  LEFT JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.product_id
  LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.preferred_supplier_id
  LEFT JOIN LATERAL (
    SELECT sum(pl.qty) AS on_order
    FROM purchase_order_lines pl
    JOIN purchase_orders po ON po.org_id = pl.org_id AND po.po_id = pl.po_id
    WHERE pl.org_id = p.org_id AND pl.product_id = p.product_id
      AND po.status IN ('pending_approval', 'approved', 'sent', 'overdue')
  ) o ON true`;

export interface ProductFilter {
  search?: string;
  below_reorder_point?: boolean;
  supplier_id?: number;
  include_archived?: boolean;
  limit: number;
  offset: number;
}

/** Escapes % and _ so a search for "50%" means those characters. */
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function listProducts(query: Query, org: string, f: ProductFilter): Promise<{ products: ProductRow[]; total: number }> {
  const where = `
    WHERE p.org_id = $1
      AND ($2::text IS NULL OR p.name ILIKE $2 OR p.sku ILIKE $2)
      AND ($3::boolean IS NOT TRUE OR coalesce(l.on_hand, 0) <= p.reorder_point)
      AND ($4::bigint IS NULL OR p.preferred_supplier_id = $4)
      AND ($5::boolean OR p.archived_at IS NULL)`;
  const params = [org, f.search ? likePattern(f.search) : null, f.below_reorder_point ?? false, f.supplier_id ?? null, f.include_archived ?? false];
  const products = await query<ProductRow & Record<string, unknown>>(
    `${PRODUCT_SELECT} ${where}
     ORDER BY (coalesce(l.on_hand, 0) <= p.reorder_point) DESC, p.sku
     LIMIT $6 OFFSET $7`,
    [...params, f.limit, f.offset],
  );
  const [count] = await query<{ total: number }>(
    `SELECT count(*)::int AS total FROM products p
     LEFT JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.product_id ${where}`,
    params,
  );
  return { products, total: count?.total ?? 0 };
}

/** One product by SKU, or a Rejected that says it isn't there (the same for "another company's"). */
export async function productBySku(query: Query, org: string, sku: string): Promise<ProductRow> {
  const [row] = await query<ProductRow & Record<string, unknown>>(`${PRODUCT_SELECT} WHERE p.org_id = $1 AND p.sku = $2`, [org, sku.toUpperCase()]);
  if (!row) throw new NotFound(`No product with SKU ${sku.toUpperCase()} in this company. Check it with list_products.`);
  return row;
}

export interface MovementRow {
  movement_id: number;
  at: string;
  sku: string;
  product: string;
  kind: "receive" | "sale" | "adjust";
  qty_delta: number;
  reason: string | null;
  po_ref: string | null;
  by: string;
}

const MOVEMENT_SELECT = `
  SELECT m.movement_id::int AS movement_id,
         to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at,
         p.sku, p.name AS product, m.kind, m.qty_delta, m.reason, po.po_ref, m.created_by AS by
  FROM stock_movements m
  JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
  LEFT JOIN purchase_orders po ON po.org_id = m.org_id AND po.po_id = m.po_id`;

export async function listMovements(
  query: Query,
  org: string,
  f: { sku?: string; kind?: MovementRow["kind"]; days: number; limit: number; offset: number },
): Promise<MovementRow[]> {
  return query<MovementRow & Record<string, unknown>>(
    `${MOVEMENT_SELECT}
     WHERE m.org_id = $1
       AND ($2::text IS NULL OR p.sku = $2)
       AND ($3::text IS NULL OR m.kind = $3)
       AND m.created_at >= now() - make_interval(days => $4)
     ORDER BY m.created_at DESC, m.movement_id DESC
     LIMIT $5 OFFSET $6`,
    [org, f.sku?.toUpperCase() ?? null, f.kind ?? null, f.days, f.limit, f.offset],
  );
}

/**
 * Changes a product's stock: one movement row and the matching stock_levels
 * change, in the caller's one transaction, so the two can never disagree.
 * The stock row is locked first (FOR UPDATE), so two parallel movements on
 * the same product are applied one after the other, and stock never goes
 * below zero: a sale or adjustment that would is refused.
 */
export async function applyMovement(
  query: Query,
  org: string,
  m: { productId: number; delta: number; kind: MovementRow["kind"]; reason: string | null; by: string; poId?: number; poLineId?: number },
): Promise<{ on_hand: number; movement_id: number | null }> {
  const [level] = await query<{ on_hand: number }>(
    `SELECT on_hand FROM stock_levels WHERE org_id = $1 AND product_id = $2 FOR UPDATE`,
    [org, m.productId],
  );
  const before = level?.on_hand ?? 0;
  const after = before + m.delta;
  if (after < 0) {
    throw new Rejected(`That would take stock below zero: there are only ${before} on hand. Nothing was recorded. Check the quantity, or record a count first.`);
  }
  const [movement] = await query<{ movement_id: number }>(
    `INSERT INTO stock_movements (org_id, product_id, qty_delta, kind, reason, po_id, po_line_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (org_id, po_line_id) WHERE po_line_id IS NOT NULL DO NOTHING
     RETURNING movement_id::int AS movement_id`,
    [org, m.productId, m.delta, m.kind, m.reason, m.poId ?? null, m.poLineId ?? null, m.by],
  );
  // A purchase order line already received (a retried receipt): nothing changes.
  if (!movement) return { on_hand: before, movement_id: null };
  await query(
    `INSERT INTO stock_levels (org_id, product_id, on_hand, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, product_id) DO UPDATE SET on_hand = $3, updated_at = now()`,
    [org, m.productId, after],
  );
  return { on_hand: after, movement_id: movement.movement_id };
}

// ---------------------------------------------------------------------------
// Suppliers.

export interface SupplierRow {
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

const SUPPLIER_SELECT = `
  SELECT s.supplier_id::int AS supplier_id, s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes,
         (SELECT count(*)::int FROM products p WHERE p.org_id = s.org_id AND p.preferred_supplier_id = s.supplier_id AND p.archived_at IS NULL) AS products,
         (SELECT count(*)::int FROM purchase_orders po WHERE po.org_id = s.org_id AND po.supplier_id = s.supplier_id
            AND po.status IN ('pending_approval', 'approved', 'sent', 'overdue')) AS open_orders,
         s.archived_at IS NOT NULL AS archived
  FROM suppliers s`;

export async function listSuppliers(query: Query, org: string, f: { search?: string; limit: number; offset: number }): Promise<{ suppliers: SupplierRow[]; total: number }> {
  const params = [org, f.search ? likePattern(f.search) : null];
  const suppliers = await query<SupplierRow & Record<string, unknown>>(
    `${SUPPLIER_SELECT} WHERE s.org_id = $1 AND s.archived_at IS NULL AND ($2::text IS NULL OR s.name ILIKE $2)
     ORDER BY s.name LIMIT $3 OFFSET $4`,
    [...params, f.limit, f.offset],
  );
  const [count] = await query<{ total: number }>(
    `SELECT count(*)::int AS total FROM suppliers s WHERE s.org_id = $1 AND s.archived_at IS NULL AND ($2::text IS NULL OR s.name ILIKE $2)`,
    params,
  );
  return { suppliers, total: count?.total ?? 0 };
}

/**
 * One supplier by id. Another company's supplier id gets exactly the same
 * answer as an id that was never used: row-level security hides the row, and
 * the message says "not found", so a guessed id tells the caller nothing.
 */
export async function supplierById(query: Query, org: string, supplierId: number): Promise<SupplierRow> {
  const [row] = await query<SupplierRow & Record<string, unknown>>(`${SUPPLIER_SELECT} WHERE s.org_id = $1 AND s.supplier_id = $2`, [org, supplierId]);
  if (!row) throw new NotFound(`Supplier ${supplierId} was not found in this company. Check the id with list_suppliers.`);
  return row;
}

export interface SupplierInput {
  name?: string;
  email?: string | null;
  phone?: string | null;
  lead_time_days?: number;
  payment_terms?: string | null;
  notes?: string | null;
}

/** pg's unique_violation: a name or SKU already taken in this company. */
const isDuplicate = (error: unknown) => (error as { code?: string })?.code === "23505";

export async function createSupplier(query: Query, org: string, s: SupplierInput & { name: string }): Promise<SupplierRow> {
  try {
    const [row] = await query<{ supplier_id: number }>(
      `INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes)
       VALUES ($1, $2, $3, $4, coalesce($5, 7), $6, $7) RETURNING supplier_id::int AS supplier_id`,
      [org, s.name.trim(), s.email ?? null, s.phone ?? null, s.lead_time_days ?? null, s.payment_terms ?? null, s.notes ?? null],
    );
    return supplierById(query, org, row!.supplier_id);
  } catch (error) {
    if (isDuplicate(error)) throw new Rejected(`A supplier named "${s.name.trim()}" already exists in this company. Use update_supplier to change it.`);
    throw error;
  }
}

export async function updateSupplier(query: Query, org: string, supplierId: number, s: SupplierInput): Promise<SupplierRow> {
  await supplierById(query, org, supplierId);
  try {
    // undefined keeps a value; null (for the optional fields) clears it.
    await query(
      `UPDATE suppliers SET
         name = coalesce($3, name),
         email = CASE WHEN $4::boolean THEN $5 ELSE email END,
         phone = CASE WHEN $6::boolean THEN $7 ELSE phone END,
         lead_time_days = coalesce($8, lead_time_days),
         payment_terms = CASE WHEN $9::boolean THEN $10 ELSE payment_terms END,
         notes = CASE WHEN $11::boolean THEN $12 ELSE notes END
       WHERE org_id = $1 AND supplier_id = $2`,
      [
        org,
        supplierId,
        s.name?.trim() ?? null,
        s.email !== undefined,
        s.email ?? null,
        s.phone !== undefined,
        s.phone ?? null,
        s.lead_time_days ?? null,
        s.payment_terms !== undefined,
        s.payment_terms ?? null,
        s.notes !== undefined,
        s.notes ?? null,
      ],
    );
  } catch (error) {
    if (isDuplicate(error)) throw new Rejected(`Another supplier in this company is already named "${s.name?.trim()}".`);
    throw error;
  }
  return supplierById(query, org, supplierId);
}

// ---------------------------------------------------------------------------
// Products: create, change and archive (managers and the admin).

export interface ProductInput {
  name?: string;
  unit?: string;
  reorder_point?: number;
  reorder_qty?: number;
  unit_cost?: number;
  supplier_id?: number | null;
}

/** Checks a supplier exists in this company and isn't archived. */
async function liveSupplier(query: Query, org: string, supplierId: number): Promise<void> {
  const supplier = await supplierById(query, org, supplierId);
  if (supplier.archived) throw new Rejected(`Supplier ${supplier.name} is archived. Choose another supplier.`);
}

export async function createProduct(query: Query, org: string, p: ProductInput & { sku: string; name: string; opening_stock: number }, by: string): Promise<ProductRow> {
  if (p.supplier_id != null) await liveSupplier(query, org, p.supplier_id);
  const sku = p.sku.toUpperCase();
  let productId: number;
  try {
    const [row] = await query<{ product_id: number }>(
      `INSERT INTO products (org_id, sku, name, unit, reorder_point, reorder_qty, unit_cost, preferred_supplier_id)
       VALUES ($1, $2, $3, coalesce($4, 'piece'), coalesce($5, 0), coalesce($6, 1), coalesce($7, 0), $8)
       RETURNING product_id::int AS product_id`,
      [org, sku, p.name.trim(), p.unit?.trim() ?? null, p.reorder_point ?? null, p.reorder_qty ?? null, p.unit_cost ?? null, p.supplier_id ?? null],
    );
    productId = row!.product_id;
  } catch (error) {
    if (isDuplicate(error)) throw new Rejected(`SKU ${sku} already exists in this company. Use update_product to change it.`);
    throw error;
  }
  await query(`INSERT INTO stock_levels (org_id, product_id, on_hand) VALUES ($1, $2, 0)`, [org, productId]);
  if (p.opening_stock > 0) {
    await applyMovement(query, org, { productId, delta: p.opening_stock, kind: "adjust", reason: "Opening stock", by });
  }
  return productBySku(query, org, sku);
}

export async function updateProduct(query: Query, org: string, sku: string, p: ProductInput): Promise<ProductRow> {
  const product = await productBySku(query, org, sku);
  if (p.supplier_id != null) await liveSupplier(query, org, p.supplier_id);
  await query(
    `UPDATE products SET
       name = coalesce($3, name),
       unit = coalesce($4, unit),
       reorder_point = coalesce($5, reorder_point),
       reorder_qty = coalesce($6, reorder_qty),
       unit_cost = coalesce($7, unit_cost),
       preferred_supplier_id = CASE WHEN $8::boolean THEN $9 ELSE preferred_supplier_id END
     WHERE org_id = $1 AND product_id = $2`,
    [
      org,
      product.product_id,
      p.name?.trim() ?? null,
      p.unit?.trim() ?? null,
      p.reorder_point ?? null,
      p.reorder_qty ?? null,
      p.unit_cost ?? null,
      p.supplier_id !== undefined,
      p.supplier_id ?? null,
    ],
  );
  return productBySku(query, org, sku);
}

/** Archives a product: it disappears from lists and can't be ordered; its history stays. */
export async function archiveProduct(query: Query, org: string, sku: string): Promise<ProductRow> {
  const product = await productBySku(query, org, sku);
  if (product.archived) return product;
  if (product.on_order > 0) {
    throw new Rejected(`${product.sku} is on ${product.on_order} unit(s) of open purchase orders. Receive or cancel those orders before archiving it.`);
  }
  await query(`UPDATE products SET archived_at = now() WHERE org_id = $1 AND product_id = $2`, [org, product.product_id]);
  return productBySku(query, org, sku);
}

// ---------------------------------------------------------------------------
// The dashboard figures.

export interface InventoryKpis {
  stock_value: number;
  products: number;
  below_reorder_point: number;
  open_po_value: number;
  open_pos: number;
  pending_approval: number;
  overdue_deliveries: number;
  /** Cost of goods sold in the last 30 days, at today's unit costs. */
  cost_of_sales_30d: number;
  /** Annualised: 30-day cost of sales × 365/30 ÷ today's stock value. Null when there is no stock. */
  stock_turns: number | null;
}

export async function inventoryKpis(query: Query, org: string): Promise<InventoryKpis> {
  const [row] = await query<InventoryKpis & Record<string, unknown>>(
    `WITH stock AS (
       SELECT coalesce(sum(coalesce(l.on_hand, 0) * p.unit_cost), 0) AS value,
              count(*) AS products,
              count(*) FILTER (WHERE coalesce(l.on_hand, 0) <= p.reorder_point) AS below
       FROM products p LEFT JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.product_id
       WHERE p.org_id = $1 AND p.archived_at IS NULL
     ), open_po AS (
       SELECT coalesce(sum(pl.qty * pl.unit_cost), 0) AS value,
              count(DISTINCT po.po_id) AS orders,
              count(DISTINCT po.po_id) FILTER (WHERE po.status = 'pending_approval') AS pending,
              count(DISTINCT po.po_id) FILTER (WHERE po.status = 'overdue') AS overdue
       FROM purchase_orders po JOIN purchase_order_lines pl ON pl.org_id = po.org_id AND pl.po_id = po.po_id
       WHERE po.org_id = $1 AND po.status IN ('pending_approval', 'approved', 'sent', 'overdue')
     ), sales AS (
       SELECT coalesce(sum(-m.qty_delta * p.unit_cost), 0) AS cost
       FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
       WHERE m.org_id = $1 AND m.kind = 'sale' AND m.created_at >= now() - interval '30 days'
     )
     SELECT stock.value::float8 AS stock_value, stock.products::int AS products, stock.below::int AS below_reorder_point,
            open_po.value::float8 AS open_po_value, open_po.orders::int AS open_pos,
            open_po.pending::int AS pending_approval, open_po.overdue::int AS overdue_deliveries,
            sales.cost::float8 AS cost_of_sales_30d,
            CASE WHEN stock.value > 0 THEN round((sales.cost * 365.0 / 30.0 / stock.value)::numeric, 1)::float8 END AS stock_turns
     FROM stock, open_po, sales`,
    [org],
  );
  return row!;
}

/** Stock value by preferred supplier, largest first (for the dashboard chart). */
export async function stockValueBySupplier(query: Query, org: string): Promise<{ supplier: string; value: number }[]> {
  return query<{ supplier: string; value: number }>(
    `SELECT coalesce(s.name, 'No supplier') AS supplier, sum(coalesce(l.on_hand, 0) * p.unit_cost)::float8 AS value
     FROM products p
     LEFT JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.product_id
     LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.preferred_supplier_id
     WHERE p.org_id = $1 AND p.archived_at IS NULL
     GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
    [org],
  );
}
