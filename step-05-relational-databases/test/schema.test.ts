import { describe, expect, it } from "vitest";
import { sql } from "./mcp";

// The migrations and the rules the database itself enforces, checked directly
// in SQL against this run's own database (no tools involved).

/** Runs SQL that must fail, and returns the Postgres error code. */
async function failure(text: string, params: unknown[] = []): Promise<string> {
  try {
    await sql(text, params);
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error(`expected this to fail: ${text}`);
}

const FOREIGN_KEY = "23503";
const CHECK = "23514";
const UNIQUE = "23505";

/** A company with one category, product, customer and order, for the constraint tests. */
async function company(org: string) {
  await sql(`INSERT INTO categories (org_id, name, tax_rate) VALUES ($1, 'Test', 0.1)`, [org]);
  await sql(`INSERT INTO products (org_id, category_id, name, list_price) SELECT $1, category_id, 'Thing', 100 FROM categories WHERE org_id = $1`, [org]);
  await sql(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Shop', 'shop@example.com', 'Multan')`, [org]);
  await sql(`INSERT INTO orders (org_id, order_ref, customer_id, order_date) SELECT $1, 'T-1', customer_id, DATE '2026-12-01' FROM customers WHERE org_id = $1`, [org]);
  const [ids] = await sql<{ customer_id: string; order_id: string; product_id: string; category_id: string }>(
    `SELECT c.customer_id, o.order_id, p.product_id, p.category_id
     FROM customers c, orders o, products p WHERE c.org_id = $1 AND o.org_id = $1 AND p.org_id = $1`,
    [org],
  );
  if (!ids) throw new Error("company not created");
  return ids;
}

describe("migrations", () => {
  it("applied every numbered file once, in order, with a checksum", async () => {
    const rows = await sql<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations ORDER BY name");
    expect(rows.map((r) => r.name)).toEqual([
      "0001_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_copy_demo_sales.sql",
    ]);
    for (const row of rows) expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("dropped the in-between 1NF and 2NF tables and kept the flat spreadsheet", async () => {
    const rows = await sql<{ name: string }>(
      `SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
       WHERE table_schema IN ('public', 'staging') ORDER BY 1`,
    );
    expect(rows.map((r) => r.name)).toEqual([
      "public.categories",
      "public.customers",
      "public.order_items",
      "public.orders",
      "public.products",
      "public.schema_migrations",
      "staging.flat_sales",
    ]);
  });

  it("turned every spreadsheet line into exactly one order line, losing nothing", async () => {
    const flat = await sql<{ product_name: string; unit_price: string; quantity: string }>(
      `SELECT product_name, unit_price, quantity FROM staging.flat_sales WHERE org_id = 'demo-stockroom'`,
    );
    let count = 0;
    let revenue = 0;
    for (const row of flat) {
      const prices = row.unit_price.split(";");
      const quantities = row.quantity.split(";");
      row.product_name.split(";").forEach((_, i) => {
        count += 1;
        revenue += Number(prices[i]) * Number(quantities[i]);
      });
    }
    const [items] = await sql<{ n: number; revenue: number }>(
      `SELECT count(*)::int AS n, sum(quantity * unit_price)::float8 AS revenue FROM order_items WHERE org_id = 'demo-stockroom'`,
    );
    expect(items?.n).toBe(count);
    expect(items?.revenue).toBeCloseTo(revenue, 2);
  });

  it("stores each customer once, with the city of their latest order", async () => {
    const rows = await sql<{ name: string; city: string }>(
      `SELECT name, city FROM customers WHERE org_id = 'demo-stockroom' AND name IN ('Karachi Foods', 'Ayesha Traders') ORDER BY name`,
    );
    expect(rows).toEqual([
      { name: "Ayesha Traders", city: "Islamabad" },
      { name: "Karachi Foods", city: "Karachi" },
    ]);
  });
});

describe("the database enforces the design", () => {
  it("refuses an order that points at another company's customer", async () => {
    const a = await company("org-constraint-a");
    await company("org-constraint-b");
    // Company B's order, pointing at company A's customer id: the foreign key
    // includes org_id, so (org-constraint-b, A's id) matches no customer.
    expect(
      await failure(`INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ('org-constraint-b', 'X-1', $1, DATE '2026-12-02')`, [
        a.customer_id,
      ]),
    ).toBe(FOREIGN_KEY);
    expect(
      await failure(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org-constraint-b', $1, $2, 1, 100)`, [
        a.order_id,
        a.product_id,
      ]),
    ).toBe(FOREIGN_KEY);
  });

  it("refuses impossible values", async () => {
    const c = await company("org-constraint-c");
    expect(
      await failure(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org-constraint-c', $1, $2, 0, 100)`, [
        c.order_id,
        c.product_id,
      ]),
    ).toBe(CHECK);
    expect(await failure(`UPDATE products SET list_price = -1 WHERE org_id = 'org-constraint-c'`)).toBe(CHECK);
    expect(await failure(`UPDATE categories SET tax_rate = 1.5 WHERE org_id = 'org-constraint-c'`)).toBe(CHECK);
    expect(await failure(`UPDATE customers SET email = 'Shop@Example.com' WHERE org_id = 'org-constraint-c'`)).toBe(CHECK);
    expect(await failure(`UPDATE customers SET email = 'not-an-email' WHERE org_id = 'org-constraint-c'`)).toBe(CHECK);
    expect(await failure(`INSERT INTO customers (org_id, name, email, city) VALUES ('org-constraint-c', 'Shop', 'shop@example.com', NULL)`)).toBe(
      "23502",
    );
  });

  it("allows one customer per email within a company, and the same email in another company", async () => {
    await company("org-constraint-d");
    expect(
      await failure(`INSERT INTO customers (org_id, name, email, city) VALUES ('org-constraint-d', 'Copy', 'shop@example.com', 'Multan')`),
    ).toBe(UNIQUE);
    await company("org-constraint-e"); // also has shop@example.com, without error
  });

  it("keeps past sale prices when the catalog price changes (the copy on purpose)", async () => {
    const f = await company("org-constraint-f");
    await sql(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org-constraint-f', $1, $2, 3, 100)`, [
      f.order_id,
      f.product_id,
    ]);
    await sql(`UPDATE products SET list_price = 250 WHERE org_id = 'org-constraint-f'`);
    const [line] = await sql<{ revenue: number }>(
      `SELECT (quantity * unit_price)::float8 AS revenue FROM order_items WHERE org_id = 'org-constraint-f'`,
    );
    expect(line?.revenue).toBe(300);
  });
});

describe("copy_demo_sales (the seed)", () => {
  it("copies the demo sales once, and does nothing the second time", async () => {
    const [first] = await sql<{ copied: number }>("SELECT copy_demo_sales($1) AS copied", ["org-seed-twice"]);
    const [demo] = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = 'demo-stockroom'`);
    expect(first?.copied).toBe(demo?.n);
    const [second] = await sql<{ copied: number }>("SELECT copy_demo_sales($1) AS copied", ["org-seed-twice"]);
    expect(second?.copied).toBe(0);
  });

  it("refuses to copy into the demo company", async () => {
    expect(await failure("SELECT copy_demo_sales('demo-stockroom')")).toBe("P0001");
  });
});
