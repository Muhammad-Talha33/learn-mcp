import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { callTool, orgOf, rpc, seedCompany, sql } from "./mcp";
import { connectAs } from "./oauth";

// list_orders, get_sales_summary and create_order, called through /mcp with a
// real token. Figures are checked against the database directly, not against
// the tools' own SQL.

let token = "";
let org = "";

type Order = { order_ref: string; order_date: string; customer: string; customer_email: string; total: number };
type Page = { orders: Order[]; next_cursor: string | null; matching: { orders: number; revenue: number } };

const page = async (args: Record<string, unknown>) => {
  const result = await callTool(token, "list_orders", args);
  expect(result.isError ?? false, result.content[0]?.text).toBe(false);
  return result.structuredContent as unknown as Page;
};

/** Every page of a search, following next_cursor. */
async function allPages(filters: Record<string, unknown>, pageSize = 50): Promise<{ orders: Order[]; pages: number; first: Page }> {
  const first = await page({ ...filters, page_size: pageSize });
  const orders = [...first.orders];
  let cursor = first.next_cursor;
  let pages = 1;
  while (cursor) {
    const next = await page({ ...filters, page_size: pageSize, cursor });
    orders.push(...next.orders);
    cursor = next.next_cursor;
    pages += 1;
    expect(pages).toBeLessThan(100);
  }
  return { orders, pages, first };
}

const countOrders = async () =>
  (await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org], { org }))[0]?.n ?? 0;

beforeAll(async () => {
  token = await connectAs("orders@example.com");
  org = await orgOf(token);
  await seedCompany(org);
}, 120_000);

describe("the new tools are described for the model", () => {
  it("marks list_orders and get_sales_summary read-only, and create_order as a non-destructive write", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as {
      tools: { name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> } }[];
    };
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ["list_orders", "get_sales_summary"]) {
      expect(byName.get(name)?.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    expect(byName.get("create_order")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    for (const name of ["list_orders", "get_sales_summary", "create_order"]) {
      const inputs = Object.keys(byName.get(name)?.inputSchema.properties ?? {});
      for (const forbidden of ["sql", "orgId", "org_id", "userId", "unit_price", "price"]) expect(inputs, name).not.toContain(forbidden);
    }
  });
});

describe("list_orders", () => {
  it("pages through every order once, newest first, with a summary of the whole match", async () => {
    const { orders, pages, first } = await allPages({}, 50);
    const total = await countOrders();
    expect(pages).toBeGreaterThan(1);
    expect(orders.length).toBe(total);
    expect(first.matching.orders).toBe(total);
    expect(new Set(orders.map((o) => o.order_ref)).size).toBe(total);
    const dates = orders.map((o) => o.order_date);
    expect([...dates].sort().reverse()).toEqual(dates);

    const [revenue] = await sql<{ r: number }>(
      "SELECT round(sum(quantity * unit_price), 2)::float8 AS r FROM order_items WHERE org_id = $1",
      [org],
      { org },
    );
    expect(first.matching.revenue).toBeCloseTo(revenue?.r ?? 0, 2);
    expect(orders.reduce((sum, o) => sum + o.total, 0)).toBeCloseTo(revenue?.r ?? 0, 1);
  });

  it("returns a small first page by default, with a cursor", async () => {
    const first = await page({});
    expect(first.orders.length).toBe(20);
    expect(first.next_cursor).toEqual(expect.any(String));
  });

  it("puts the next cursor in the text summary when there is a next page, and none on the last page", async () => {
    const first = await callTool(token, "list_orders", {});
    const cursor = (first.structuredContent as unknown as Page).next_cursor;
    expect(cursor).toEqual(expect.any(String));
    expect(first.content[0]?.text).toContain(`cursor: "${cursor}"`);

    // Follow the text's cursor to the last page, which names none.
    let result = first;
    for (let pages = 1; (result.structuredContent as unknown as Page).next_cursor; pages++) {
      const next = (result.structuredContent as unknown as Page).next_cursor as string;
      expect(result.content[0]?.text).toContain(`cursor: "${next}"`);
      result = await callTool(token, "list_orders", { cursor: next });
      expect(pages).toBeLessThan(100);
    }
    expect(result.content[0]?.text).toContain("This is the last page.");
    expect(result.content[0]?.text).not.toContain("cursor:");
  });

  it("filters by customer, product and period", async () => {
    const karachi = await allPages({ customer: "karachi foods" });
    expect(karachi.orders.length).toBeGreaterThan(0);
    expect(new Set(karachi.orders.map((o) => o.customer))).toEqual(new Set(["Karachi Foods"]));

    const [basmati] = await sql<{ n: number }>(
      `SELECT count(DISTINCT i.order_id)::int AS n FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE i.org_id = $1 AND p.name ILIKE '%basmati%'`,
      [org],
      { org },
    );
    expect((await page({ product: "BASMATI" })).matching.orders).toBe(basmati?.n);

    const november = await allPages({ from: "2026-11-01", to: "2026-11-30" });
    expect(november.orders.length).toBeGreaterThan(0);
    for (const o of november.orders) expect(o.order_date.startsWith("2026-11"), o.order_date).toBe(true);
  });

  it("treats % and _ in a filter as plain characters", async () => {
    expect((await page({ customer: "%" })).matching.orders).toBe(0);
  });

  it("refuses a cursor from another search, and a broken one, with a way forward", async () => {
    const first = await page({ customer: "karachi" , page_size: 1 });
    const reused = await callTool(token, "list_orders", { customer: "lahore", cursor: first.next_cursor });
    expect(reused.isError).toBe(true);
    expect(reused.content[0]?.text).toContain("different filters");

    const broken = await callTool(token, "list_orders", { cursor: "not-a-cursor" });
    expect(broken.isError).toBe(true);
    expect(broken.content[0]?.text).toContain("without a cursor");
  });
});

describe("get_sales_summary", () => {
  it("gives totals that match the database, and monthly rows that add up to them", async () => {
    const result = await callTool(token, "get_sales_summary", { group_by: "month", limit: 24 });
    const s = result.structuredContent as {
      totals: { orders: number; revenue: number };
      rows: { revenue: number }[];
      groups_total: number;
    };
    expect(s.totals.orders).toBe(await countOrders());
    expect(s.groups_total).toBe(s.rows.length);
    expect(s.rows.reduce((sum, r) => sum + r.revenue, 0)).toBeCloseTo(s.totals.revenue, 1);
  });

  it("ranks products and customers by revenue and says how many groups exist", async () => {
    for (const group_by of ["product", "customer"]) {
      const s = (await callTool(token, "get_sales_summary", { group_by, limit: 3 })).structuredContent as {
        rows: { revenue: number }[];
        groups_total: number;
      };
      expect(s.rows.length).toBe(3);
      expect(s.groups_total).toBeGreaterThan(3);
      const revenues = s.rows.map((r) => r.revenue);
      expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
    }
  });
});

describe("create_order", () => {
  let email = "";
  let products: { name: string; list_price: number }[] = [];

  beforeAll(async () => {
    [{ email = "" } = { email: "" }] = await sql<{ email: string }>(
      "SELECT email FROM customers WHERE org_id = $1 AND name = 'Karachi Foods'",
      [org],
      { org },
    );
    products = await sql<{ name: string; list_price: number }>(
      "SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 2",
      [org],
      { org },
    );
  });

  it("saves the order and its lines at today's list price, and list_orders shows it", async () => {
    const before = await countOrders();
    const [a, b] = products;
    const result = await callTool(token, "create_order", {
      customer_email: email.toUpperCase(),
      order_ref: "TEST-1001",
      order_date: "2026-12-01",
      items: [
        { product: a?.name.toUpperCase(), quantity: 3 },
        { product: b?.name, quantity: 1 },
      ],
    });
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    const order = result.structuredContent as { total: number; lines: { product: string; unit_price: number }[]; customer: string };
    expect(order.customer).toBe("Karachi Foods");
    expect(order.lines.map((l) => l.unit_price)).toEqual([a?.list_price, b?.list_price]);
    expect(order.total).toBeCloseTo(3 * (a?.list_price ?? 0) + (b?.list_price ?? 0), 2);
    expect(await countOrders()).toBe(before + 1);

    const listed = await page({ customer: "karachi foods", from: "2026-12-01", to: "2026-12-01" });
    expect(listed.orders.map((o) => o.order_ref)).toContain("TEST-1001");
  });

  it("makes an order reference when none is given", async () => {
    const result = await callTool(token, "create_order", { customer_email: email, items: [{ product: products[0]?.name, quantity: 1 }] });
    expect(result.structuredContent?.order_ref).toMatch(/^MCP-[A-Z0-9]{8}$/);
  });

  it("refuses a reused order reference and saves nothing", async () => {
    const before = await countOrders();
    const result = await callTool(token, "create_order", {
      customer_email: email,
      order_ref: "TEST-1001",
      items: [{ product: products[0]?.name, quantity: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("already has an order TEST-1001");
    expect(await countOrders()).toBe(before);
  });

  it("refuses an unknown product or customer, naming it, and saves nothing", async () => {
    const before = await countOrders();
    const product = await callTool(token, "create_order", {
      customer_email: email,
      items: [
        { product: products[0]?.name, quantity: 1 },
        { product: "Moon Cheese", quantity: 1 },
      ],
    });
    expect(product.isError).toBe(true);
    expect(product.content[0]?.text).toContain('"Moon Cheese"');
    const customer = await callTool(token, "create_order", {
      customer_email: "nobody@example.com",
      items: [{ product: products[0]?.name, quantity: 1 }],
    });
    expect(customer.isError).toBe(true);
    expect(customer.content[0]?.text).toContain("No customer with the email nobody@example.com");
    expect(await countOrders()).toBe(before);
  });

  it("refuses bad input before touching the database", async () => {
    const cases: Record<string, unknown>[] = [
      { customer_email: email, items: [] },
      { customer_email: email, items: [{ product: products[0]?.name, quantity: 0 }] },
      { customer_email: email, items: [{ product: products[0]?.name, quantity: 1.5 }] },
      { customer_email: "not-an-email", items: [{ product: products[0]?.name, quantity: 1 }] },
      { customer_email: email, order_ref: "bad ref!", items: [{ product: products[0]?.name, quantity: 1 }] },
    ];
    for (const args of cases) expect((await callTool(token, "create_order", args)).isError, JSON.stringify(args)).toBe(true);

    const twice = await callTool(token, "create_order", {
      customer_email: email,
      items: [
        { product: products[0]?.name, quantity: 1 },
        { product: products[0]?.name.toLowerCase(), quantity: 2 },
      ],
    });
    expect(twice.content[0]?.text).toContain("more than once");
    const future = await callTool(token, "create_order", {
      customer_email: email,
      order_date: "2999-01-01",
      items: [{ product: products[0]?.name, quantity: 1 }],
    });
    expect(future.content[0]?.text).toContain("in the future");
  });
});

describe("forTenant transactions are all or nothing", () => {
  it("rolls back an order header when a later statement fails", async () => {
    const before = await countOrders();
    await expect(
      forTenant(
        { db: env.HYPERDRIVE, orgId: org },
        async (query) => {
          await query(
            `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
             SELECT $1, 'HALF-1', customer_id, DATE '2026-12-01' FROM customers WHERE org_id = $1 LIMIT 1`,
            [org],
          );
          // A line that breaks the quantity CHECK, after the header went in.
          await query(
            `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
             SELECT $1, o.order_id, p.product_id, 0, 1 FROM orders o, products p
             WHERE o.org_id = $1 AND o.order_ref = 'HALF-1' AND p.org_id = $1 LIMIT 1`,
            [org],
          );
        },
        { write: true },
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await countOrders()).toBe(before);
  });

  it("can't write in a read-only transaction", async () => {
    await expect(
      forTenant({ db: env.HYPERDRIVE, orgId: org }, (query) => query("UPDATE products SET list_price = list_price WHERE org_id = $1", [org])),
    ).rejects.toMatchObject({ code: "25006" });
  });
});
