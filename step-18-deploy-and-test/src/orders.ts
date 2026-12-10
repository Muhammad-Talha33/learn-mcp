import { QUESTIONS } from "./business-questions";
import { type Query, Rejected } from "./db";
import { recordOrderCreated, recordThresholdIfReached } from "./events";

// The queries behind list_orders, get_sales_summary and create_order. Each
// takes the Query of a forTenant() transaction and the caller's company, so
// the tools (src/order-tools.ts) and the query check (test/query-check.test.ts)
// run exactly the same SQL.
//
// Every query still filters on org_id = $1, even though row-level security
// already hides other companies' rows. That is defence in depth: the policy
// guards against a query that forgets the filter, and the filter guards
// against a policy that is dropped or changed by mistake. The query check
// proves the filters are there.

// ---------------------------------------------------------------------------
// list_orders: filters and cursor pagination
// ---------------------------------------------------------------------------

export interface OrderFilters {
  from: string | null;
  to: string | null;
  customer: string | null;
  product: string | null;
}

export type OrderRow = {
  order_ref: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  lines: number;
  units: number;
  total: number;
};

export interface OrderPage {
  orders: OrderRow[];
  nextCursor: string | null;
  matching: { orders: number; revenue: number };
}

/** "Contains", case-insensitive, with %, _ and \ in the input matched literally. */
function containsPattern(text: string | null): string | null {
  return text === null ? null : `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// The orders that match the filters. $1 company, $2 from, $3 to,
// $4 customer pattern, $5 product pattern.
const MATCHING = `
  matching AS (
    SELECT o.org_id, o.order_id, o.order_ref, o.order_date,
           cu.name AS customer, cu.email AS customer_email, cu.city
    FROM orders AS o
    JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = $1
      AND o.order_date BETWEEN coalesce($2::date, '-infinity'::date) AND coalesce($3::date, 'infinity'::date)
      AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
      AND ($5::text IS NULL OR EXISTS (
            SELECT 1
            FROM order_items AS fi
            JOIN products AS fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
            WHERE fi.org_id = $1 AND fi.order_id = o.order_id AND fp.name ILIKE $5))
  )`;

/**
 * The cursor is the last order on the page (newest first: date, then id),
 * plus the filters it was made for, so it can't be reused for another search.
 * It is opaque to the model, but not secret: it only names the caller's own order.
 */
interface Cursor {
  d: string;
  id: string;
  f: OrderFilters;
}

function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(text: string, filters: OrderFilters): Cursor {
  let cursor: Cursor;
  try {
    cursor = JSON.parse(atob(text.replace(/-/g, "+").replace(/_/g, "/"))) as Cursor;
  } catch {
    throw new Rejected("That cursor isn't valid. Call list_orders again without a cursor to start from the first page.");
  }
  if (typeof cursor?.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(cursor.d) || typeof cursor.id !== "string" || !/^\d{1,19}$/.test(cursor.id)) {
    throw new Rejected("That cursor isn't valid. Call list_orders again without a cursor to start from the first page.");
  }
  if (JSON.stringify(cursor.f) !== JSON.stringify(filters)) {
    throw new Rejected(
      "That cursor belongs to a search with different filters. Use the same filters as the call that returned it, or leave the cursor out to start a new search.",
    );
  }
  return cursor;
}

export async function listOrders(
  query: Query,
  org: string,
  filters: OrderFilters,
  pageSize: number,
  cursorText: string | null,
): Promise<OrderPage> {
  const after = cursorText ? decodeCursor(cursorText, filters) : null;
  const base = [org, filters.from, filters.to, containsPattern(filters.customer), containsPattern(filters.product)];

  // One more row than the page holds tells us whether there is a next page.
  const rows = await query<OrderRow & { order_id: string }>(
    `WITH ${MATCHING}
     SELECT m.order_id::text AS order_id, m.order_ref, to_char(m.order_date, 'YYYY-MM-DD') AS order_date,
            m.customer, m.customer_email, m.city,
            count(i.product_id)::int AS lines,
            coalesce(sum(i.quantity), 0)::int AS units,
            coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS total
     FROM matching AS m
     LEFT JOIN order_items AS i ON i.org_id = $1 AND i.order_id = m.order_id
     WHERE $6::date IS NULL OR (m.order_date, m.order_id) < ($6::date, $7::bigint)
     GROUP BY m.order_id, m.order_ref, m.order_date, m.customer, m.customer_email, m.city
     ORDER BY m.order_date DESC, m.order_id DESC
     LIMIT $8`,
    [...base, after?.d ?? null, after?.id ?? null, pageSize + 1],
  );

  const [matching] = await query<{ orders: number; revenue: number }>(
    `WITH ${MATCHING}
     SELECT (SELECT count(*) FROM matching)::int AS orders,
            (SELECT coalesce(round(sum(i.quantity * i.unit_price), 2), 0)
             FROM order_items AS i
             WHERE i.org_id = $1 AND i.order_id IN (SELECT order_id FROM matching))::float8 AS revenue`,
    base,
  );

  const page = rows.slice(0, pageSize);
  const last = page[page.length - 1];
  const nextCursor = rows.length > pageSize && last ? encodeCursor({ d: last.order_date, id: last.order_id, f: filters }) : null;
  return {
    // The internal id stays inside the server; order_ref is the order's name.
    orders: page.map(({ order_id: _id, ...order }) => order),
    nextCursor,
    matching: matching ?? { orders: 0, revenue: 0 },
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary: totals by month, product or customer
// ---------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// Reuses answer_business_question's reviewed queries for the groups.
const GROUP_QUESTION = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "top_customers",
} as const satisfies Record<SummaryGroup, keyof typeof QUESTIONS>;

export interface SalesSummary {
  rows: Record<string, unknown>[];
  totals: { orders: number; units: number; revenue: number };
  groupsTotal: number;
}

export async function salesSummary(
  query: Query,
  org: string,
  groupBy: SummaryGroup,
  period: { from: string | null; to: string | null },
  limit: number,
): Promise<SalesSummary> {
  const rows = await query(QUESTIONS[GROUP_QUESTION[groupBy]].sql, [org, period.from, period.to, limit]);
  const [totals] = await query<{
    orders: number;
    units: number;
    revenue: number;
    months: number;
    products: number;
    customers: number;
  }>(
    `SELECT count(DISTINCT o.order_id)::int AS orders,
            coalesce(sum(i.quantity), 0)::int AS units,
            coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue,
            count(DISTINCT date_trunc('month', o.order_date))::int AS months,
            count(DISTINCT i.product_id)::int AS products,
            count(DISTINCT o.customer_id)::int AS customers
     FROM order_items AS i
     JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
     WHERE i.org_id = $1
       AND o.order_date BETWEEN coalesce($2::date, '-infinity'::date) AND coalesce($3::date, 'infinity'::date)`,
    [org, period.from, period.to],
  );
  const t = totals ?? { orders: 0, units: 0, revenue: 0, months: 0, products: 0, customers: 0 };
  const groupsTotal = groupBy === "month" ? t.months : groupBy === "product" ? t.products : t.customers;
  return { rows, totals: { orders: t.orders, units: t.units, revenue: t.revenue }, groupsTotal };
}

// ---------------------------------------------------------------------------
// create_order: one order and its lines, in one transaction
// ---------------------------------------------------------------------------

/** create_order refused a reused order_ref. submit_draft uses it to tell a retry from a new order. */
export class OrderRefTaken extends Rejected {}

/** A short, readable order reference for orders made without one, such as MCP-7KQ2M9XA. */
export function newOrderRef(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `MCP-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

/**
 * For errors thrown by createOrder's transaction: a unique, foreign-key or
 * check violation means the input didn't fit after all. Say so without
 * echoing the database's message, which can quote another row's key.
 */
export function rejectConstraintErrors(error: unknown): never {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string" && code.startsWith("23")) {
    throw new Rejected("The order didn't fit your company's data, so nothing was saved. Check the customer, products and quantities, then try again.");
  }
  throw error;
}

export interface NewOrder {
  customerEmail: string;
  items: { product: string; quantity: number }[];
  orderDate: string;
  orderRef: string;
}

export interface CreatedOrder {
  order_ref: string;
  order_date: string;
  customer: string;
  customer_email: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
}

/**
 * Must run in a forTenant(..., { write: true }) transaction: if anything below
 * throws, nothing is saved. "Not found" reads the same whether the customer or
 * product doesn't exist or belongs to another company, because row-level
 * security makes the two cases look identical to this query, and the message
 * names only what the caller typed.
 */
export async function createOrder(query: Query, org: string, order: NewOrder): Promise<CreatedOrder> {
  const [customer] = await query<{ customer_id: string; name: string; email: string }>(
    `SELECT customer_id::text AS customer_id, name, email FROM customers WHERE org_id = $1 AND email = lower($2)`,
    [org, order.customerEmail],
  );
  if (!customer) {
    throw new Rejected(
      `No customer with the email ${order.customerEmail} in your company. Check the email (list_orders shows customers' emails) and try again.`,
    );
  }

  const wanted = order.items.map((item) => item.product.toLowerCase());
  const products = await query<{ product_id: string; name: string; list_price: number }>(
    `SELECT product_id::text AS product_id, name, list_price::float8 AS list_price
     FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [org, wanted],
  );
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const missing = order.items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => `"${item.product}"`);
  if (missing.length) {
    throw new Rejected(
      `No product named ${missing.join(", ")} in your catalog. Use the exact product names (answer_business_question with slow_movers lists every product, sold or not) and try again.`,
    );
  }

  // ON CONFLICT turns a reused order_ref into "nothing inserted" instead of an
  // error that would carry the existing row's key in its detail.
  const [inserted] = await query<{ order_id: string }>(
    `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
     VALUES ($1, $2, $3, $4::date)
     ON CONFLICT (org_id, order_ref) DO NOTHING
     RETURNING order_id::text AS order_id`,
    [org, order.orderRef, customer.customer_id, order.orderDate],
  );
  if (!inserted) {
    throw new OrderRefTaken(
      `Your company already has an order ${order.orderRef}, so nothing was created. If this was a retry, the order already exists: check it with list_orders. Otherwise choose another order_ref or leave it out.`,
    );
  }

  // unit_price is copied from today's list price inside the same transaction,
  // as designed in step 5: the sale keeps the price it was made at.
  const lines = await query<{ product: string; quantity: number; unit_price: number; line_total: number }>(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2::bigint, p.product_id, x.quantity, p.list_price
     FROM unnest($3::bigint[], $4::int[]) AS x(product_id, quantity)
     JOIN products AS p ON p.org_id = $1 AND p.product_id = x.product_id
     RETURNING (SELECT name FROM products WHERE org_id = $1 AND product_id = order_items.product_id) AS product,
               quantity, unit_price::float8 AS unit_price,
               round(quantity * unit_price, 2)::float8 AS line_total`,
    [
      org,
      inserted.order_id,
      order.items.map((item) => byName.get(item.product.toLowerCase())?.product_id),
      order.items.map((item) => item.quantity),
    ],
  );
  if (lines.length !== order.items.length) {
    // Can't happen while the products were found above; if it ever does, roll back.
    throw new Error("create_order wrote a different number of lines than it was given");
  }

  // RETURNING has no guaranteed order, so put the lines back in the order the
  // caller gave them (product names are unique per order, checked by the tool).
  const position = new Map(wanted.map((name, i) => [name, i]));
  lines.sort((a, b) => (position.get(a.product.toLowerCase()) ?? 0) - (position.get(b.product.toLowerCase()) ?? 0));

  const created: CreatedOrder = {
    order_ref: order.orderRef,
    order_date: order.orderDate,
    customer: customer.name,
    customer_email: customer.email,
    lines,
    total: Math.round(lines.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100,
  };

  // Step 15: the events, in this same transaction (the transactional
  // outbox, src/events.ts). If the order rolls back, so do they; if it
  // commits, they are committed with it. The threshold check counts this
  // month's sales including this order, so the order that crosses the
  // company's monthly target is the one that records the event.
  await recordOrderCreated(query, org, created);
  await recordThresholdIfReached(query, org, new Date().toISOString().slice(0, 10));
  return created;
}

// ---------------------------------------------------------------------------
// get_order: one order by its reference (step 7)
// ---------------------------------------------------------------------------

/**
 * The order with this reference in the caller's company, with its lines, or
 * null. Another company's order and an order that doesn't exist both give
 * null: row-level security hides the first, and the org_id filter would too.
 */
export async function getOrder(query: Query, org: string, orderRef: string): Promise<CreatedOrder | null> {
  const [order] = await query<{ order_id: string; order_ref: string; order_date: string; customer: string; customer_email: string }>(
    `SELECT o.order_id::text AS order_id, o.order_ref, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
            cu.name AS customer, cu.email AS customer_email
     FROM orders AS o
     JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_ref = $2`,
    [org, orderRef],
  );
  if (!order) return null;
  const lines = await query<{ product: string; quantity: number; unit_price: number; line_total: number }>(
    `SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
            round(i.quantity * i.unit_price, 2)::float8 AS line_total
     FROM order_items AS i
     JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
     WHERE i.org_id = $1 AND i.order_id = $2::bigint
     ORDER BY p.name`,
    [org, order.order_id],
  );
  const { order_id: _id, ...header } = order;
  return { ...header, lines, total: Math.round(lines.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100 };
}

// ---------------------------------------------------------------------------
// open_order_form: the choices the order form offers (step 9)
// ---------------------------------------------------------------------------

export interface OrderFormOptions {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; category: string; list_price: number }[];
  /** How many exist in the company; more than the lists hold means they were cut at the limit. */
  customersTotal: number;
  productsTotal: number;
}

/**
 * The company's customers and products, for the order form's pickers. Names,
 * emails, cities, categories and list prices only: never an id, so the widget
 * holds nothing it could use to point at a row, let alone another company's.
 */
export async function orderFormOptions(query: Query, org: string, limit: number): Promise<OrderFormOptions> {
  const customers = await query<{ name: string; email: string; city: string }>(
    `SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name, email LIMIT $2`,
    [org, limit],
  );
  const products = await query<{ name: string; category: string; list_price: number }>(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
     ORDER BY p.name
     LIMIT $2`,
    [org, limit],
  );
  const [counts] = await query<{ customers: number; products: number }>(
    `SELECT (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
            (SELECT count(*) FROM products WHERE org_id = $1)::int AS products`,
    [org],
  );
  return {
    customers,
    products,
    customersTotal: counts?.customers ?? customers.length,
    productsTotal: counts?.products ?? products.length,
  };
}

// ---------------------------------------------------------------------------
// The draft order (step 11): checking names as they are added, and today's
// prices when the draft is shown. The draft itself lives in the user's
// UserState Durable Object (src/user-state.ts), never in Neon.
// ---------------------------------------------------------------------------

export interface DraftCustomer {
  name: string;
  email: string;
}

/**
 * The customer (if an email is given) and products, with their names as the
 * catalog spells them, so the draft holds names create_order will find. Throws
 * Rejected naming only what the caller typed, like createOrder: another
 * company's customer or product reads the same as one that doesn't exist.
 */
export async function resolveDraftItems(
  query: Query,
  org: string,
  customerEmail: string | undefined,
  products: string[],
): Promise<{ customer: DraftCustomer | null; products: Map<string, string> }> {
  let customer: DraftCustomer | null = null;
  if (customerEmail !== undefined) {
    const [found] = await query<{ name: string; email: string }>(
      `SELECT name, email FROM customers WHERE org_id = $1 AND email = lower($2)`,
      [org, customerEmail],
    );
    if (!found) {
      throw new Rejected(
        `No customer with the email ${customerEmail} in your company. Check the email (list_orders shows customers' emails) and try again. Nothing was added to the draft.`,
      );
    }
    customer = found;
  }
  const wanted = [...new Set(products.map((p) => p.toLowerCase()))];
  const rows = wanted.length
    ? await query<{ name: string }>(`SELECT name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`, [org, wanted])
    : [];
  const byLower = new Map(rows.map((r) => [r.name.toLowerCase(), r.name]));
  const missing = [...new Set(products.filter((p) => !byLower.has(p.toLowerCase())))].map((p) => `"${p}"`);
  if (missing.length) {
    throw new Rejected(
      `No product named ${missing.join(", ")} in your catalog. Use the exact product names (answer_business_question with slow_movers lists every product, sold or not) and try again. Nothing was added to the draft.`,
    );
  }
  return { customer, products: byLower };
}

/** Today's list price of each product named, keyed by lower-case name. A product that is gone is left out. */
export async function draftPrices(query: Query, org: string, products: string[]): Promise<Map<string, number>> {
  if (!products.length) return new Map();
  const rows = await query<{ name: string; list_price: number }>(
    `SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`,
    [org, products.map((p) => p.toLowerCase())],
  );
  return new Map(rows.map((r) => [r.name.toLowerCase(), r.list_price]));
}
