import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type DatabaseBinding, callTool, orgOf, plantCompany, rpc, seedCompany, sql } from "../mcp";
import { connectAs } from "../oauth";

// Tenant isolation for the step 19 dashboard tools.
//
// show_dashboard and get_sales_forecast build whole screens from several
// queries, so each one is a chance to read another company's rows. This
// suite calls them as three companies and checks that:
//   - every panel and every forecast month holds the caller's own figures
//     only, on the shared database and on an enterprise company's own one;
//   - the figures add up to the caller's own rows (so an empty answer can't
//     pass as safe);
//   - no result carries a company or user id;
//   - a company or user id smuggled into the arguments is refused.
// Neither tool writes, so nothing here touches the write limit.
//
//   Fiza   shared tier, the demo sales
//   Gul    shared tier, rows marked "Gul", four months of sales
//   Huma   enterprise tier (DEDICATED_DB_1), rows marked "Huma", four months

let fiza = "";
let gul = "";
let huma = "";
let fizaOrg = "";
let gulOrg = "";
let humaOrg = "";
let fizaUser = "";

/** Fails if any of `words` appears anywhere in the result. */
function expectNone(what: string, result: unknown, ...words: string[]) {
  const text = JSON.stringify(result);
  for (const word of words) expect(text, `${what} contains ${word}`).not.toContain(word);
}

/**
 * plantCompany gives one order on 2026-11-20 (10 × 150 = 1,500). This adds
 * three earlier months, so the company has enough history for a forecast:
 * August 1,000, September 2,000, October 3,000 (quantity × 100).
 */
async function plantHistory(org: string, marker: string, db: DatabaseBinding) {
  const prefix = marker.slice(0, 2).toUpperCase();
  for (const [n, day, quantity] of [
    [2, "2026-08-10", 10],
    [3, "2026-09-10", 20],
    [4, "2026-10-10", 30],
  ] as const) {
    await sql(
      `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
       SELECT $1, $2, customer_id, $3::date FROM customers WHERE org_id = $1`,
      [org, `${prefix}-${n}`, day],
      { org, db },
    );
    await sql(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, o.order_id, p.product_id, $3, 100 FROM orders o, products p
       WHERE o.org_id = $1 AND p.org_id = $1 AND o.order_ref = $2`,
      [org, `${prefix}-${n}`, quantity],
      { org, db },
    );
  }
}

const EVERY_PANEL = {
  title: "Everything",
  from: "2026-08-01",
  to: "2026-11-30",
  panels: [
    { kind: "kpis", metrics: ["revenue", "orders", "units", "average_order", "customers"] },
    { kind: "chart", by: "month" },
    { kind: "chart", by: "customer", measure: "orders", limit: 24 },
    { kind: "table", table: "top_products", limit: 25 },
    { kind: "table", table: "inactive_customers", limit: 25 },
    { kind: "table", table: "revenue_by_city", limit: 25 },
  ],
};

const kpi = (result: { structuredContent?: Record<string, unknown> }, metric: string) => {
  const panels = (result.structuredContent?.panels ?? []) as { kind: string; cards?: { metric: string; value: number }[] }[];
  return panels.find((p) => p.kind === "kpis")?.cards?.find((c) => c.metric === metric)?.value;
};

beforeAll(async () => {
  fiza = await connectAs("fiza.dashboard@example.com");
  fizaOrg = await orgOf(fiza);
  fizaUser = (await callTool(fiza, "whoami")).structuredContent?.userId as string;
  gul = await connectAs("gul.dashboard@example.com");
  gulOrg = await orgOf(gul);
  huma = await connectAs("huma.dashboard@example.com");
  humaOrg = await orgOf(huma);

  // Huma's company moves to its own database, as npm run tenant:tier does.
  await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?1, 'enterprise', 'DEDICATED_DB_1')`)
    .bind(humaOrg)
    .run();

  await seedCompany(fizaOrg);
  await plantCompany(gulOrg, "Gul");
  await plantHistory(gulOrg, "Gul", "HYPERDRIVE");
  await plantCompany(humaOrg, "Huma", "DEDICATED_DB_1");
  await plantHistory(humaOrg, "Huma", "DEDICATED_DB_1");
}, 180_000);

describe("show_dashboard shows only the signed-in company's data", () => {
  it("for a shared-tier company with the demo sales", async () => {
    const result = await callTool(fiza, "show_dashboard", EVERY_PANEL);
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    // Gwadar is the planted companies' city; the demo sales have none.
    expectNone("Fiza's dashboard", result, "Gul", "Huma", "Gwadar", gulOrg, humaOrg);
    expect(JSON.stringify(result.structuredContent)).toContain("Karachi Foods");
  });

  it("for a second shared-tier company: its own rows, and its own totals exactly", async () => {
    const result = await callTool(gul, "show_dashboard", EVERY_PANEL);
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    expectNone("Gul's dashboard", result, "Huma", "Karachi", fizaOrg, humaOrg);
    expect(JSON.stringify(result.structuredContent)).toContain("Gul Crisps 100g");
    // 1,000 + 2,000 + 3,000 + 1,500: Gul's four orders and nothing else.
    expect(kpi(result, "revenue")).toBe(7500);
    expect(kpi(result, "orders")).toBe(4);
    expect(kpi(result, "customers")).toBe(1);
  });

  it("for an enterprise company, from its own database only", async () => {
    const result = await callTool(huma, "show_dashboard", EVERY_PANEL);
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    expectNone("Huma's dashboard", result, "Gul", "Karachi", fizaOrg, gulOrg);
    expect(JSON.stringify(result.structuredContent)).toContain("Huma Corner");
    expect(kpi(result, "revenue")).toBe(7500);
    // Huma has no rows on the shared database, so a dashboard read from there would be empty.
    const shared = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [humaOrg], { org: humaOrg });
    expect(shared[0]?.n).toBe(0);
  });
});

describe("get_sales_forecast forecasts from the signed-in company's sales only", () => {
  const ARGS = { history_through: "2026-10", months: 2, history_months: 6 };
  type Forecast = { points: { month: string; actual: number | null; forecast: number | null }[]; fit_months: number };

  it("fits Gul's three months and shows Gul's November", async () => {
    const result = await callTool(gul, "get_sales_forecast", ARGS);
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    const f = result.structuredContent as unknown as Forecast;
    expect(f.fit_months).toBe(3);
    expect(f.points.map((p) => [p.month, p.actual])).toEqual([
      ["2026-08", 1000],
      ["2026-09", 2000],
      ["2026-10", 3000],
      ["2026-11", 1500],
      ["2026-12", null],
    ]);
    // A straight line through 1,000, 2,000, 3,000 goes on to 4,000 and 5,000.
    expect(f.points.slice(3).map((p) => p.forecast)).toEqual([4000, 5000]);
    expectNone("Gul's forecast", result, fizaOrg, humaOrg, "org_id", "orgId", "userId");
  });

  it("gives Huma the same figures from Huma's own database", async () => {
    const result = await callTool(huma, "get_sales_forecast", ARGS);
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    const f = result.structuredContent as unknown as Forecast;
    expect(f.points.map((p) => p.actual)).toEqual([1000, 2000, 3000, 1500, null]);
    expectNone("Huma's forecast", result, fizaOrg, gulOrg);
  });

  it("gives Fiza a forecast of the demo sales, not of anyone's planted months", async () => {
    const result = await callTool(fiza, "get_sales_forecast", ARGS);
    const f = result.structuredContent as unknown as Forecast;
    expect(f.fit_months).toBe(6);
    expect(f.points.find((p) => p.month === "2026-08")?.actual).not.toBe(1000);
    expectNone("Fiza's forecast", result, gulOrg, humaOrg);
  });
});

describe("no dashboard result carries a company or user id", () => {
  it("not even the caller's own", async () => {
    const results = [await callTool(fiza, "show_dashboard", EVERY_PANEL), await callTool(fiza, "get_sales_forecast", { history_through: "2026-06" })];
    for (const result of results) {
      expect(result.isError ?? false, result.content[0]?.text).toBe(false);
      expectNone("a dashboard result", result, fizaOrg, fizaUser, "org_id", "orgId", "userId");
    }
  });
});

describe("a company or user id smuggled into the arguments", () => {
  it("is refused, never used", async () => {
    const tampered: [string, Record<string, unknown>][] = [
      ["show_dashboard", { ...EVERY_PANEL, org_id: gulOrg }],
      ["show_dashboard", { ...EVERY_PANEL, orgId: humaOrg }],
      ["show_dashboard", { ...EVERY_PANEL, userId: "someone-else" }],
      ["show_dashboard", { title: "x", panels: [{ kind: "kpis", metrics: ["revenue"], org_id: gulOrg }] }],
      ["get_sales_forecast", { history_through: "2026-10", org_id: gulOrg }],
      ["get_sales_forecast", { history_through: "2026-10", organizationId: humaOrg }],
    ];
    for (const [name, args] of tampered) {
      const reply = await rpc(fiza, "tools/call", { name, arguments: args }, name);
      if (!reply.error) {
        const result = reply.result as { isError?: boolean; content: { text: string }[] };
        expect(result.isError, `${name} accepted ${JSON.stringify(args)}`).toBe(true);
        expectNone(`${name} refusal`, result, "Gul Crisps", "Huma Crisps");
      }
    }
  });
});
