// The ten business questions answer_business_question can answer. Each one is
// a fixed SQL query, written and reviewed here, with the company and the
// period passed as parameters ($1, $2, ...). The model picks a question by
// name; it never writes or changes SQL, so it can't read another company's
// rows, change data or run something expensive.
//
// Every query filters on org_id = the caller's company, which comes from the
// verified token (src/identity.ts), never from the model. Money is in PKR.
// Revenue is quantity × unit_price, the price each sale was made at, before
// tax.

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "price_changes",
  "slow_movers",
  "inactive_customers",
] as const;
export type QuestionName = (typeof QUESTION_NAMES)[number];

/** The values a query may use, in the order its $n placeholders name them. */
type Param = "org" | "from" | "to" | "limit";

interface Question {
  /** One line, for the tool result. */
  title: string;
  params: Param[];
  sql: string;
}

// Shared pieces. Dates are inclusive; no date means no limit on that side.
const ORDER_LINES = `
  FROM order_items AS i
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id`;
const IN_PERIOD = `o.order_date BETWEEN coalesce($2::date, '-infinity'::date) AND coalesce($3::date, 'infinity'::date)`;
const REVENUE = `round(sum(i.quantity * i.unit_price), 2)::float8`;

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue and number of orders for each month, oldest first",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
      ${ORDER_LINES}
      WHERE i.org_id = $1 AND ${IN_PERIOD}
      GROUP BY 1
      ORDER BY 1
      LIMIT $4`,
  },

  top_products: {
    title: "Products ranked by revenue, highest first",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int AS units, ${REVENUE} AS revenue
      ${ORDER_LINES}
      JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1 AND ${IN_PERIOD}
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $4`,
  },

  top_customers: {
    title: "Customers ranked by revenue, highest first",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
      ${ORDER_LINES}
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE i.org_id = $1 AND ${IN_PERIOD}
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $4`,
  },

  revenue_by_category: {
    title: "Revenue for each product category, highest first",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT c.name AS category, count(DISTINCT p.product_id)::int AS products_sold,
             sum(i.quantity)::int AS units, ${REVENUE} AS revenue
      ${ORDER_LINES}
      JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1 AND ${IN_PERIOD}
      GROUP BY c.category_id, c.name
      ORDER BY revenue DESC, category
      LIMIT $4`,
  },

  revenue_by_city: {
    title: "Revenue by the city each customer is in now, highest first",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
      ${ORDER_LINES}
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE i.org_id = $1 AND ${IN_PERIOD}
      GROUP BY cu.city
      ORDER BY revenue DESC, city
      LIMIT $4`,
  },

  average_order_value: {
    title: "Average order value for each month, oldest first",
    params: ["org", "from", "to", "limit"],
    sql: `
      WITH order_totals AS (
        SELECT o.order_id, o.order_date, sum(i.quantity * i.unit_price) AS total
        ${ORDER_LINES}
        WHERE i.org_id = $1 AND ${IN_PERIOD}
        GROUP BY o.order_id, o.order_date
      )
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(*)::int AS orders,
             round(avg(total), 2)::float8 AS average_order_value
      FROM order_totals
      GROUP BY 1
      ORDER BY 1
      LIMIT $4`,
  },

  repeat_customers: {
    title: "Customers with two or more orders, most orders first",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT cu.name AS customer, count(*)::int AS orders,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM orders AS o
      JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE o.org_id = $1 AND ${IN_PERIOD}
      GROUP BY cu.customer_id, cu.name
      HAVING count(*) >= 2
      ORDER BY orders DESC, customer
      LIMIT $4`,
  },

  price_changes: {
    title: "Products sold at more than one price, with today's list price",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT p.name AS product, p.list_price::float8 AS list_price,
             min(i.unit_price)::float8 AS lowest_sale_price,
             max(i.unit_price)::float8 AS highest_sale_price,
             count(DISTINCT i.unit_price)::int AS prices_charged
      ${ORDER_LINES}
      JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND ${IN_PERIOD}
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT i.unit_price) > 1
      ORDER BY product
      LIMIT $4`,
  },

  slow_movers: {
    title: "Products ranked by units sold, fewest first, including products with no sales",
    params: ["org", "from", "to", "limit"],
    sql: `
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(s.quantity), 0)::int AS units,
             coalesce(round(sum(s.quantity * s.unit_price), 2), 0)::float8 AS revenue
      FROM products AS p
      JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN (
        SELECT i.product_id, i.quantity, i.unit_price
        ${ORDER_LINES}
        WHERE i.org_id = $1 AND ${IN_PERIOD}
      ) AS s ON s.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, c.name
      ORDER BY units, product
      LIMIT $4`,
  },

  inactive_customers: {
    title: "Customers with no order in the 90 days before the end of the period (or before their company's latest order)",
    // Only the end of the period matters here, so the query takes no start date.
    params: ["org", "to", "limit"],
    sql: `
      WITH ref AS (
        SELECT coalesce($2::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
      ),
      last_orders AS (
        SELECT cu.name, cu.city, max(o.order_date) AS last_order
        FROM customers AS cu
        LEFT JOIN orders AS o
          ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         AND o.order_date <= (SELECT day FROM ref)
        WHERE cu.org_id = $1
        GROUP BY cu.customer_id, cu.name, cu.city
      )
      SELECT name AS customer, city,
             to_char(last_order, 'YYYY-MM-DD') AS last_order,
             ((SELECT day FROM ref) - last_order)::int AS days_since_last_order
      FROM last_orders
      WHERE last_order IS NULL OR last_order < (SELECT day FROM ref) - 90
      ORDER BY last_order NULLS FIRST, customer
      LIMIT $3`,
  },
};

/** The parameter values for a question, in its placeholder order. */
export function paramsFor(
  question: QuestionName,
  values: { org: string; from: string | null; to: string | null; limit: number },
): unknown[] {
  return QUESTIONS[question].params.map((name) => values[name]);
}
