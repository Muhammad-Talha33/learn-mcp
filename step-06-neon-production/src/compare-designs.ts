import type { Query, Row } from "./db";

// compare_designs: the same question asked of the flat spreadsheet
// (staging.flat_sales) and of the normalized tables, side by side, so the
// model can show why normalization matters with the caller's own data.
// Fixed SQL only, with the company as $1, like every other tool query.

export const COMPARISON_NAMES = ["customer_cities", "total_revenue", "product_prices", "product_list"] as const;
export type ComparisonName = (typeof COMPARISON_NAMES)[number];

export interface Comparison {
  comparison: ComparisonName;
  question: string;
  flat: Row[];
  normalized: Row[];
  differences: string[];
  anomaly: string;
}

const LIMIT = 20;

async function customerCities(query: Query, org: string): Promise<Comparison> {
  const flat = await query<{ email: string; customer: string; cities: string; rows: number }>(
    `WITH per_city AS (
       SELECT lower(trim(customer_email)) AS email, min(trim(customer_name)) AS customer,
              trim(customer_city) AS city, count(*)::int AS rows
       FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY 1, 3
     )
     SELECT email, min(customer) AS customer,
            string_agg(city || ' (' || rows || ' rows)', ', ' ORDER BY rows DESC, city) AS cities,
            sum(rows)::int AS rows
     FROM per_city
     GROUP BY email
     HAVING count(*) > 1
     ORDER BY customer
     LIMIT ${LIMIT}`,
    [org],
  );
  const normalized = await query<{ email: string; customer: string; city: string }>(
    `SELECT email, name AS customer, city FROM customers WHERE org_id = $1 AND email = ANY($2::text[]) ORDER BY name`,
    [org, flat.map((r) => r.email)],
  );
  const cityOf = new Map(normalized.map((r) => [r.email, r.city]));
  return {
    comparison: "customer_cities",
    question: "Which city is each customer in?",
    flat: flat.map(({ customer, cities, rows }) => ({ customer, cities, rows })),
    normalized: normalized.map(({ customer, city }) => ({ customer, city })),
    differences: flat.map(
      (r) => `${r.customer}: the spreadsheet gives ${r.cities}; the customers table stores one city, ${cityOf.get(r.email) ?? "unknown"}.`,
    ),
    anomaly:
      "Update anomaly. The flat design repeats the customer's city on every order line, so a move or a typing slip has to be fixed on every row, and any row that is missed disagrees with the rest. In 3NF the city is stored once, in customers, and every order points to it.",
  };
}

async function totalRevenue(query: Query, org: string): Promise<Comparison> {
  // CASE, not FILTER, so Postgres never tries to turn "2450.00; 690.00" into a number.
  const flat = await query<{ rows: number; rows_with_several_products: number; revenue_from_summable_rows: number }>(
    `SELECT count(*)::int AS rows,
            count(*) FILTER (WHERE unit_price LIKE '%;%')::int AS rows_with_several_products,
            coalesce(round(sum(CASE WHEN unit_price NOT LIKE '%;%'
                                    THEN unit_price::numeric * quantity::numeric END), 2), 0)::float8
              AS revenue_from_summable_rows
     FROM staging.flat_sales
     WHERE org_id = $1`,
    [org],
  );
  const normalized = await query<{ order_lines: number; revenue: number }>(
    `SELECT count(*)::int AS order_lines, coalesce(round(sum(quantity * unit_price), 2), 0)::float8 AS revenue
     FROM order_items
     WHERE org_id = $1`,
    [org],
  );
  const f = flat[0];
  const n = normalized[0];
  const missing = n && f ? Math.round((n.revenue - f.revenue_from_summable_rows) * 100) / 100 : 0;
  return {
    comparison: "total_revenue",
    question: "What is the total revenue?",
    flat,
    normalized,
    differences: [
      `A plain SUM over the spreadsheet finds ${f?.revenue_from_summable_rows ?? 0} PKR; the normalized tables find ${n?.revenue ?? 0} PKR.`,
      `${f?.rows_with_several_products ?? 0} spreadsheet rows hold several products in one cell, so SQL can't sum them: ${missing} PKR of sales are left out.`,
    ],
    anomaly:
      "A first normal form (1NF) violation. A cell that holds a list (\"Basmati Rice 5kg; Mustard Oil 1L\") can't be summed, filtered or joined without string tricks, so simple questions give wrong answers. In 1NF every cell holds one value, and each order line is its own row.",
  };
}

async function productPrices(query: Query, org: string): Promise<Comparison> {
  const flat = await query(
    `SELECT product_name AS product,
            string_agg(DISTINCT unit_price, ', ') AS prices_in_sheet,
            count(*)::int AS rows
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_name NOT LIKE '%;%'
     GROUP BY product_name
     HAVING count(DISTINCT unit_price) > 1
     ORDER BY product_name
     LIMIT ${LIMIT}`,
    [org],
  );
  const normalized = await query(
    `SELECT p.name AS product, p.list_price::float8 AS list_price,
            min(i.unit_price)::float8 AS lowest_sale_price,
            max(i.unit_price)::float8 AS highest_sale_price
     FROM products AS p
     JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
     WHERE p.org_id = $1
     GROUP BY p.product_id, p.name, p.list_price
     HAVING count(DISTINCT i.unit_price) > 1
     ORDER BY p.name
     LIMIT ${LIMIT}`,
    [org],
  );
  return {
    comparison: "product_prices",
    question: "What does each product cost?",
    flat,
    normalized,
    differences: flat.map(
      (r) => `${String(r.product)}: the spreadsheet shows ${String(r.prices_in_sheet)} with nothing to say which is today's price.`,
    ),
    anomaly:
      "The flat design mixes two facts in one column: the catalog price and the price a sale was made at. Normalized, products.list_price holds today's price once, and order_items.unit_price keeps the price of each sale. That second copy breaks 3NF on purpose, because a price rise must never rewrite past revenue.",
  };
}

async function productList(query: Query, org: string): Promise<Comparison> {
  const flat = await query(
    `SELECT count(DISTINCT product_name)::int AS distinct_product_cells,
            count(DISTINCT product_name) FILTER (WHERE product_name LIKE '%;%')::int AS cells_with_several_products
     FROM staging.flat_sales
     WHERE org_id = $1`,
    [org],
  );
  const normalized = await query(
    `SELECT p.name AS product, c.name AS category, count(i.product_id)::int AS times_sold
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     LEFT JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
     WHERE p.org_id = $1
     GROUP BY p.product_id, p.name, c.name
     HAVING count(i.product_id) <= 1
     ORDER BY times_sold, p.name
     LIMIT ${LIMIT}`,
    [org],
  );
  const productCount = await query<{ products: number }>(
    `SELECT count(*)::int AS products FROM products WHERE org_id = $1`,
    [org],
  );
  const unsold = normalized.filter((r) => r.times_sold === 0).map((r) => String(r.product));
  const once = normalized.filter((r) => r.times_sold === 1).map((r) => `${String(r.product)} (${String(r.category)})`);
  return {
    comparison: "product_list",
    question: "Which products do we sell?",
    flat,
    normalized: [...productCount, ...normalized],
    differences: [
      `The spreadsheet has ${String(flat[0]?.distinct_product_cells ?? 0)} different product cells, ${String(flat[0]?.cells_with_several_products ?? 0)} of them lists of several products; the products table has ${productCount[0]?.products ?? 0} products, one per row.`,
      unsold.length
        ? `Never sold, so the spreadsheet has no row for them: ${unsold.join(", ")}.`
        : "Every product has been sold at least once.",
      once.length ? `Sold only once, so deleting that order line from the spreadsheet would lose them: ${once.join(", ")}.` : "",
    ].filter(Boolean),
    anomaly:
      "Insert and delete anomalies. In the flat design a product exists only on a sale, so a new product can't be added until someone buys it, and deleting the only sale of a product (or of a whole category) deletes the product and its category with it. Normalized, products and categories are rows of their own.",
  };
}

export async function compareDesigns(query: Query, org: string, comparison: ComparisonName): Promise<Comparison> {
  switch (comparison) {
    case "customer_cities":
      return customerCities(query, org);
    case "total_revenue":
      return totalRevenue(query, org);
    case "product_prices":
      return productPrices(query, org);
    case "product_list":
      return productList(query, org);
  }
}
