import { beforeAll, describe, expect, it } from "vitest";
import { callTool, orgOf, rpc, seedCompany, sql } from "./mcp";
import { connectAs } from "./oauth";

// The three read-only tools from step 5, called through /mcp with a real token, against a
// company seeded with the demo sales. Where a tool returns a figure, the test
// works the same figure out another way, from the raw spreadsheet rows in
// JavaScript, instead of trusting the tool's SQL.

let token = "";
let org = "";

type FlatRow = {
  order_ref: string;
  order_date: string;
  customer_name: string;
  customer_email: string;
  product_name: string;
  unit_price: string;
  quantity: string;
};

/** The spreadsheet split into one line per product, by hand, not by SQL. */
let lines: { ref: string; month: string; customer: string; product: string; revenue: number }[] = [];

beforeAll(async () => {
  token = await connectAs("seller@example.com");
  org = await orgOf(token);
  await seedCompany(org);

  const flat = await sql<FlatRow>(
    `SELECT order_ref, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer_name, customer_email,
            product_name, unit_price, quantity
     FROM staging.flat_sales WHERE org_id = $1`,
    [org],
    { org },
  );
  lines = flat.flatMap((row) => {
    const names = row.product_name.split(";");
    const prices = row.unit_price.split(";");
    const quantities = row.quantity.split(";");
    return names.map((name, i) => ({
      ref: row.order_ref,
      month: row.order_date.slice(0, 7),
      customer: row.customer_name,
      product: name.trim(),
      revenue: Number(prices[i]) * Number(quantities[i]),
    }));
  });
}, 120_000);

const round = (n: number) => Math.round(n * 100) / 100;

describe("the tool list", () => {
  it("has three read-only sales tools that take no SQL and no company", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as {
      tools: { name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> } }[];
    };
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      const inputs = Object.keys(tool?.inputSchema.properties ?? {});
      for (const forbidden of ["sql", "query", "table", "orgId", "org_id", "userId"]) {
        expect(inputs).not.toContain(forbidden);
      }
    }
    // The notes tools from steps 2 to 4 are gone.
    expect(tools.map((t) => t.name)).not.toContain("create_note");
  });
});

describe("describe_schema", () => {
  it("describes the five tables and the staging spreadsheet, with the company in every key", async () => {
    const result = await callTool(token, "describe_schema");
    expect(result.isError ?? false).toBe(false);
    const tables = result.structuredContent?.tables as {
      name: string;
      primaryKey: string[];
      foreignKeys: { columns: string[]; references: string }[];
      columns: { name: string }[];
      rowsInYourCompany: number;
    }[];
    expect(tables.map((t) => t.name)).toEqual([
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
      "staging.flat_sales",
    ]);
    for (const table of tables.filter((t) => !t.name.startsWith("staging."))) {
      expect(table.primaryKey[0], table.name).toBe("org_id");
      for (const fk of table.foreignKeys) expect(fk.columns, `${table.name} → ${fk.references}`).toContain("org_id");
      expect(table.rowsInYourCompany, table.name).toBeGreaterThan(0);
    }
    const items = tables.find((t) => t.name === "order_items");
    expect(items?.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(items?.foreignKeys.map((f) => f.references).sort()).toEqual(["orders", "products"]);
    expect(items?.columns.map((c) => c.name)).toContain("unit_price");
  });
});

describe("answer_business_question", () => {
  it.each([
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
  ])("answers %s with rows and a text summary", async (question) => {
    const result = await callTool(token, "answer_business_question", { question });
    expect(result.isError ?? false).toBe(false);
    expect((result.structuredContent?.rows as unknown[]).length).toBeGreaterThan(0);
    expect(result.content[0]?.text).toContain("PKR");
  });

  it("gives monthly revenue that matches the spreadsheet worked out by hand", async () => {
    const result = await callTool(token, "answer_business_question", { question: "monthly_revenue", limit: 50 });
    const rows = result.structuredContent?.rows as { month: string; revenue: number; orders: number }[];
    const byMonth = new Map<string, number>();
    for (const line of lines) byMonth.set(line.month, (byMonth.get(line.month) ?? 0) + line.revenue);
    expect(rows.map((r) => r.month)).toEqual([...byMonth.keys()].sort());
    for (const row of rows) expect(row.revenue, row.month).toBeCloseTo(byMonth.get(row.month) ?? 0, 2);
  });

  it("ranks the same top customer as the spreadsheet", async () => {
    const result = await callTool(token, "answer_business_question", { question: "top_customers", limit: 1 });
    const top = (result.structuredContent?.rows as { customer: string; revenue: number }[])[0];
    const byCustomer = new Map<string, number>();
    for (const line of lines) byCustomer.set(line.customer, (byCustomer.get(line.customer) ?? 0) + line.revenue);
    const [expectedName, expectedRevenue] = [...byCustomer.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    expect(top?.customer).toBe(expectedName);
    expect(top?.revenue).toBeCloseTo(round(expectedRevenue), 2);
  });

  it("limits answers to a period", async () => {
    const result = await callTool(token, "answer_business_question", {
      question: "monthly_revenue",
      from: "2026-11-01",
      to: "2026-11-30",
    });
    const rows = result.structuredContent?.rows as { month: string }[];
    expect(rows.map((r) => r.month)).toEqual(["2026-11"]);
    expect(result.structuredContent?.period).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("finds the planted facts: price rises, the unsold product and the customer who stopped ordering", async () => {
    const prices = (await callTool(token, "answer_business_question", { question: "price_changes" })).structuredContent?.rows;
    expect(prices).toEqual(
      expect.arrayContaining([
        { product: "Basmati Rice 5kg", list_price: 2650, lowest_sale_price: 2450, highest_sale_price: 2650, prices_charged: 2 },
      ]),
    );
    const slow = (await callTool(token, "answer_business_question", { question: "slow_movers" })).structuredContent?.rows as {
      product: string;
      units: number;
    }[];
    expect(slow[0]).toMatchObject({ product: "Olive Oil 500ml", units: 0 });
    const inactive = (await callTool(token, "answer_business_question", { question: "inactive_customers" })).structuredContent
      ?.rows as { customer: string }[];
    expect(inactive.map((r) => r.customer)).toContain("Quetta Corner Shop");
  });

  it("returns a recoverable error for a period that ends before it starts", async () => {
    const result = await callTool(token, "answer_business_question", {
      question: "top_products",
      from: "2026-12-01",
      to: "2026-01-01",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("starts (2026-12-01) after it ends (2026-01-01)");
  });

  it("refuses a question that isn't on the list", async () => {
    const result = await callTool(token, "answer_business_question", { question: "DROP TABLE orders" });
    expect(result.isError).toBe(true);
    const still = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org], { org });
    expect(still[0]?.n).toBeGreaterThan(0);
  });
});

describe("compare_designs", () => {
  it("shows the customers the spreadsheet puts in two cities, and the one city kept", async () => {
    const result = await callTool(token, "compare_designs", { comparison: "customer_cities" });
    const normalized = result.structuredContent?.normalized as { customer: string; city: string }[];
    expect(normalized).toEqual(
      expect.arrayContaining([
        { customer: "Ayesha Traders", city: "Islamabad" },
        { customer: "Karachi Foods", city: "Karachi" },
      ]),
    );
    expect(result.structuredContent?.anomaly).toContain("Update anomaly");
  });

  it("shows the revenue a plain SUM over the spreadsheet misses", async () => {
    const result = await callTool(token, "compare_designs", { comparison: "total_revenue" });
    const flat = (result.structuredContent?.flat as { rows_with_several_products: number; revenue_from_summable_rows: number }[])[0];
    const normalized = (result.structuredContent?.normalized as { revenue: number }[])[0];
    const total = round(lines.reduce((sum, l) => sum + l.revenue, 0));
    expect(normalized?.revenue).toBeCloseTo(total, 2);
    expect(flat?.rows_with_several_products).toBeGreaterThan(0);
    expect(flat?.revenue_from_summable_rows).toBeLessThan(total);
  });

  it("shows the products the spreadsheet can't hold or would lose", async () => {
    const result = await callTool(token, "compare_designs", { comparison: "product_list" });
    const differences = (result.structuredContent?.differences as string[]).join(" ");
    expect(differences).toContain("Olive Oil 500ml");
    expect(differences).toContain("Saffron 1g (Spices)");
  });

  it("explains the price kept on each order line", async () => {
    const result = await callTool(token, "compare_designs", { comparison: "product_prices" });
    expect(JSON.stringify(result.structuredContent?.flat)).toContain("Basmati Rice 5kg");
    expect(result.structuredContent?.anomaly).toContain("on purpose");
  });
});
