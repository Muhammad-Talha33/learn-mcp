import { describe, expect, it } from "vitest";
import { failure, sql } from "./mcp";

// The migrations and the rules the database itself enforces, checked directly
// in SQL against this run's own database (no tools involved). Row-level
// security is forced from migration 0006, so every query here sets the company
// it works on, as the tools do.

const FOREIGN_KEY = "23503";
const CHECK = "23514";
const UNIQUE = "23505";

/** A company with one category, product, customer and order, for the constraint tests. */
async function company(org: string) {
  await sql(`INSERT INTO categories (org_id, name, tax_rate) VALUES ($1, 'Test', 0.1)`, [org], { org });
  await sql(`INSERT INTO products (org_id, category_id, name, list_price) SELECT $1, category_id, 'Thing', 100 FROM categories WHERE org_id = $1`, [org], { org });
  await sql(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Shop', 'shop@example.com', 'Multan')`, [org], { org });
  await sql(`INSERT INTO orders (org_id, order_ref, customer_id, order_date) SELECT $1, 'T-1', customer_id, DATE '2026-12-01' FROM customers WHERE org_id = $1`, [org], { org });
  const [ids] = await sql<{ customer_id: string; order_id: string; product_id: string; category_id: string }>(
    `SELECT c.customer_id, o.order_id, p.product_id, p.category_id
     FROM customers c, orders o, products p WHERE c.org_id = $1 AND o.org_id = $1 AND p.org_id = $1`,
    [org],
    { org },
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
      "0006_least_privilege_and_rls.sql",
      "0007_company_settings.sql",
      "0008_search_by_meaning.sql",
      "0009_vector_indexes.sql",
      "0010_vector_function_grants.sql",
      "0011_company_playbook.sql",
      "0012_order_imports.sql",
      "0013_sales_reports.sql",
      "0014_report_tasks.sql",
      "0015_events.sql",
      "0016_audit_log.sql",
      // Step 20: plans, Checkout sessions and Stripe events.
      "0017_billing.sql",
    ]);
    for (const row of rows) expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("dropped the in-between 1NF and 2NF tables and kept the flat spreadsheet", async () => {
    const rows = await sql<{ name: string }>(
      `SELECT table_schema || '.' || table_name AS name FROM information_schema.tables
       WHERE table_schema IN ('public', 'staging') ORDER BY 1`,
    );
    expect(rows.map((r) => r.name)).toEqual([
      // Step 16: the append-only audit log.
      "public.audit_log",
      // Step 20: billing.
      "public.billing_checkouts",
      "public.categories",
      "public.company_plans",
      "public.company_playbook",
      "public.company_settings",
      "public.customers",
      // Step 15: the events outbox.
      "public.event_counters",
      "public.event_outbox",
      "public.event_subscribers",
      "public.order_import_rows",
      "public.order_imports",
      "public.order_items",
      "public.orders",
      "public.policy_documents",
      "public.policy_passages",
      "public.products",
      "public.sales_reports",
      "public.schema_migrations",
      "public.stripe_events",
      "staging.flat_sales",
    ]);
  });

  it("turned every spreadsheet line into exactly one order line, losing nothing", async () => {
    const flat = await sql<{ product_name: string; unit_price: string; quantity: string }>(
      `SELECT product_name, unit_price, quantity FROM staging.flat_sales WHERE org_id = 'demo-stockroom'`,
      [],
      { org: "demo-stockroom" },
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
      [],
      { org: "demo-stockroom" },
    );
    expect(items?.n).toBe(count);
    expect(items?.revenue).toBeCloseTo(revenue, 2);
  });

  it("stores each customer once, with the city of their latest order", async () => {
    const rows = await sql<{ name: string; city: string }>(
      `SELECT name, city FROM customers WHERE org_id = 'demo-stockroom' AND name IN ('Karachi Foods', 'Ayesha Traders') ORDER BY name`,
      [],
      { org: "demo-stockroom" },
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
      ], { org: "org-constraint-b" }),
    ).toBe(FOREIGN_KEY);
    expect(
      await failure(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org-constraint-b', $1, $2, 1, 100)`, [
        a.order_id,
        a.product_id,
      ], { org: "org-constraint-b" }),
    ).toBe(FOREIGN_KEY);
  });

  it("refuses impossible values", async () => {
    const c = await company("org-constraint-c");
    expect(
      await failure(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org-constraint-c', $1, $2, 0, 100)`, [
        c.order_id,
        c.product_id,
      ], { org: "org-constraint-c" }),
    ).toBe(CHECK);
    expect(await failure(`UPDATE products SET list_price = -1 WHERE org_id = 'org-constraint-c'`, [], { org: "org-constraint-c" })).toBe(CHECK);
    expect(await failure(`UPDATE categories SET tax_rate = 1.5 WHERE org_id = 'org-constraint-c'`, [], { org: "org-constraint-c" })).toBe(CHECK);
    expect(await failure(`UPDATE customers SET email = 'Shop@Example.com' WHERE org_id = 'org-constraint-c'`, [], { org: "org-constraint-c" })).toBe(CHECK);
    expect(await failure(`UPDATE customers SET email = 'not-an-email' WHERE org_id = 'org-constraint-c'`, [], { org: "org-constraint-c" })).toBe(CHECK);
    expect(await failure(`INSERT INTO customers (org_id, name, email, city) VALUES ('org-constraint-c', 'Shop', 'shop@example.com', NULL)`, [], { org: "org-constraint-c" })).toBe(
      "23502",
    );
  });

  it("allows one customer per email within a company, and the same email in another company", async () => {
    await company("org-constraint-d");
    expect(
      await failure(`INSERT INTO customers (org_id, name, email, city) VALUES ('org-constraint-d', 'Copy', 'shop@example.com', 'Multan')`, [], { org: "org-constraint-d" }),
    ).toBe(UNIQUE);
    await company("org-constraint-e"); // also has shop@example.com, without error
  });

  it("keeps past sale prices when the catalog price changes (the copy on purpose)", async () => {
    const f = await company("org-constraint-f");
    await sql(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org-constraint-f', $1, $2, 3, 100)`,
      [f.order_id, f.product_id],
      { org: "org-constraint-f" },
    );
    await sql(`UPDATE products SET list_price = 250 WHERE org_id = 'org-constraint-f'`, [], { org: "org-constraint-f" });
    const [line] = await sql<{ revenue: number }>(
      `SELECT (quantity * unit_price)::float8 AS revenue FROM order_items WHERE org_id = 'org-constraint-f'`,
      [],
      { org: "org-constraint-f" },
    );
    expect(line?.revenue).toBe(300);
  });
});

describe("copy_demo_sales (the seed)", () => {
  it("copies the demo sales once, and does nothing the second time", async () => {
    const [first] = await sql<{ copied: number }>("SELECT copy_demo_sales($1) AS copied", ["org-seed-twice"]);
    const [demo] = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = 'demo-stockroom'`, [], {
      org: "demo-stockroom",
    });
    expect(first?.copied).toBe(demo?.n);
    const [second] = await sql<{ copied: number }>("SELECT copy_demo_sales($1) AS copied", ["org-seed-twice"]);
    expect(second?.copied).toBe(0);
  });

  it("refuses to copy into the demo company", async () => {
    expect(await failure("SELECT copy_demo_sales('demo-stockroom')")).toBe("P0001");
  });
});

// 0010: CI's Postgres created pgvector's functions as the role whose default
// privileges 0006 revoked, so stockroom_app couldn't run <=>. The connector
// must be able to run the extension's functions, and still none of ours.
describe("function privileges for stockroom_app (0010)", () => {
  for (const db of ["HYPERDRIVE", "DEDICATED_DB_1"] as const) {
    it(`can run a <=> search, in ${db}`, async () => {
      const [row] = await sql<{ d: number }>("SELECT '[1,0,0]'::vector <=> '[0,1,0]'::vector AS d", [], { as: "connector", db });
      expect(row?.d).toBeCloseTo(1, 6);
      // The same ORDER BY the search uses, over a real table, under RLS.
      const rows = await sql(
        "SELECT line FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> array_fill(0.1::real, ARRAY[1024])::vector LIMIT 3",
        ["org-privileges"],
        { as: "connector", org: "org-privileges", db },
      );
      expect(rows).toEqual([]);
    });

    it(`can execute every pgvector function, and still cannot run copy_demo_sales, in ${db}`, async () => {
      const missing = await sql<{ fn: string }>(
        `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
         JOIN pg_depend d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
         JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'vector'
         WHERE NOT has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
        [],
        { db },
      );
      expect(missing).toEqual([]);
      expect(await failure("SELECT copy_demo_sales('org-sneaky')", [], { as: "connector", db })).toBe("42501");
    });

    it(`has no EXECUTE on any function of ours (outside an extension), in ${db}`, async () => {
      const ours = await sql<{ fn: string }>(
        `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname IN ('public', 'staging')
         WHERE NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
        [],
        { db },
      );
      expect(ours).toEqual([]);
    });
  }
});
