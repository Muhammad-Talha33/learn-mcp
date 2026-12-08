import { beforeAll, describe, expect, it } from "vitest";
import { callTool, orgOf, seedCompany, sql } from "./mcp";
import { connectAs, connectAsMemberOf } from "./oauth";

// Tenant isolation for the sales data, and the admin-only tool. Three people:
//   Asma   - admin of her own company, which gets the demo sales
//   Bilal  - a plain member of Asma's company
//   Chen   - admin of a different company, which gets its own different sales
// Each gets a real access token through the OAuth flow, and every query runs
// against this run's own Neon database.

let asma = "";
let bilal = "";
let chen = "";
let asmaOrg = "";
let chenOrg = "";

beforeAll(async () => {
  asma = await connectAs("asma@example.com");
  asmaOrg = await orgOf(asma);
  bilal = await connectAsMemberOf(asmaOrg, "bilal@example.com");
  chen = await connectAs("chen@example.com");
  chenOrg = await orgOf(chen);

  await seedCompany(asmaOrg);
  // Chen's company has one customer and one order of its own.
  await sql(`INSERT INTO categories (org_id, name, tax_rate) VALUES ($1, 'Snacks', 0.18)`, [chenOrg]);
  await sql(
    `INSERT INTO products (org_id, category_id, name, list_price)
     SELECT $1, category_id, 'Chen Crisps 100g', 150 FROM categories WHERE org_id = $1`,
    [chenOrg],
  );
  await sql(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Chen Corner', 'chen.corner@example.com', 'Gwadar')`, [chenOrg]);
  await sql(
    `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
     SELECT $1, 'CH-1', customer_id, DATE '2026-11-20' FROM customers WHERE org_id = $1`,
    [chenOrg],
  );
  await sql(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, o.order_id, p.product_id, 10, 150 FROM orders o, products p WHERE o.org_id = $1 AND p.org_id = $1`,
    [chenOrg],
  );
}, 120_000);

describe("each company sees only its own sales", () => {
  it("gives a member of the same company the same answers as its admin", async () => {
    const forAsma = await callTool(asma, "answer_business_question", { question: "top_customers" });
    const forBilal = await callTool(bilal, "answer_business_question", { question: "top_customers" });
    expect(forBilal.structuredContent?.rows).toEqual(forAsma.structuredContent?.rows);
    expect(JSON.stringify(forAsma.structuredContent)).toContain("Karachi Foods");
  });

  it("never shows another company's customers, products or totals", async () => {
    for (const question of ["top_customers", "top_products", "revenue_by_city", "slow_movers"]) {
      const forChen = JSON.stringify((await callTool(chen, "answer_business_question", { question })).structuredContent);
      expect(forChen).not.toContain("Karachi Foods");
      expect(forChen).not.toContain("Basmati");
      expect(forChen).not.toContain("Lahore");

      const forAsma = JSON.stringify((await callTool(asma, "answer_business_question", { question })).structuredContent);
      expect(forAsma).not.toContain("Chen");
      expect(forAsma).not.toContain("Gwadar");
    }
    const chenRevenue = await callTool(chen, "answer_business_question", { question: "monthly_revenue" });
    expect(chenRevenue.structuredContent?.rows).toEqual([{ month: "2026-11", orders: 1, revenue: 1500 }]);
  });

  it("counts only the caller's rows in describe_schema", async () => {
    const tables = (await callTool(chen, "describe_schema")).structuredContent?.tables as { name: string; rowsInYourCompany: number }[];
    expect(tables.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(1);
    expect(tables.find((t) => t.name === "staging.flat_sales")?.rowsInYourCompany).toBe(0);
  });

  it("compares designs on the caller's own data only", async () => {
    const forChen = await callTool(chen, "compare_designs", { comparison: "customer_cities" });
    expect(forChen.structuredContent?.differences).toEqual([]);
    expect(JSON.stringify(forChen.structuredContent)).not.toContain("Karachi Foods");
  });

  it("ignores a company id the model tries to pass", async () => {
    // The input schemas have no company field, so an extra one is dropped
    // before the handler runs. Chen still gets Chen's data.
    const result = await callTool(chen, "answer_business_question", { question: "top_customers", orgId: asmaOrg });
    expect(JSON.stringify(result.structuredContent ?? result.content)).not.toContain("Karachi Foods");
  });

  it("keeps the demo company's own copy out of everyone's reach", async () => {
    const before = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = 'demo-stockroom'`);
    expect(before[0]?.n).toBeGreaterThan(100);
    const forChen = await callTool(chen, "answer_business_question", { question: "repeat_customers" });
    expect(forChen.structuredContent?.rows).toEqual([]);
  });
});

describe("list_company_members is for admins only", () => {
  it("refuses a member with a clear 403-style error and lists no one", async () => {
    const result = await callTool(bilal, "list_company_members");
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("Forbidden (403)");
    expect(text).toContain('"member"');
    expect(text).not.toContain("asma@example.com");
  });

  it("lists the admin's own company, with roles", async () => {
    const result = await callTool(asma, "list_company_members");
    expect(result.isError ?? false).toBe(false);
    const members = (result.structuredContent?.members ?? []) as { email: string; role: string }[];
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: "asma@example.com", role: "admin" }),
        expect.objectContaining({ email: "bilal@example.com", role: "member" }),
      ]),
    );
    expect(members.map((m) => m.email)).not.toContain("chen@example.com");
  });

  it("shows another company's admin only their own company", async () => {
    const result = await callTool(chen, "list_company_members");
    const emails = ((result.structuredContent?.members ?? []) as { email: string }[]).map((m) => m.email);
    expect(emails).toEqual(["chen@example.com"]);
  });
});
