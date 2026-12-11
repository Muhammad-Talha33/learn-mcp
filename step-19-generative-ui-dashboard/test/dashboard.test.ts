import { beforeAll, describe, expect, it } from "vitest";
import { addMonths, lastDay, monthsBetween, previousPeriod } from "../src/dashboard";
import { callTool, orgOf, rpc, seedCompany, sql } from "./mcp";
import { connectAs } from "./oauth";

// Step 19: show_dashboard and get_sales_forecast, called through /mcp with a
// real token, on the demo sales (December 2025 to November 2026). Figures are
// checked against the database directly, not against the tools' own SQL.
// Both tools only read, so nothing here touches the write limit.

let token = "";
let org = "";

type Kpis = { kind: "kpis"; previous_period: { from: string; to: string } | null; cards: { metric: string; value: number; previous: number | null; change_pct: number | null }[] };
type ChartPanel = { kind: "chart"; title: string; style: string; format: string; points: { label: string; value: number }[]; groups_total: number };
type TablePanel = { kind: "table"; table: string; title: string; columns: string[]; rows: Record<string, unknown>[] };
type Notes = { kind: "notes"; heading: string; points: string[] };
type Dashboard = { title: string; period: { from: string | null; to: string | null }; panels: (Kpis | ChartPanel | TablePanel | Notes)[] };
type Forecast = {
  history_through: string;
  fit_months: number;
  trend_per_month: number;
  points: { month: string; actual: number | null; forecast: number | null }[];
  totals: { forecast: number; actual: number | null; actual_months: number; actual_vs_forecast_pct: number | null };
};

async function dashboard(args: Record<string, unknown>): Promise<Dashboard> {
  const result = await callTool(token, "show_dashboard", args);
  expect(result.isError ?? false, result.content[0]?.text).toBe(false);
  return result.structuredContent as unknown as Dashboard;
}

/** Revenue straight from the tables, for checking the tools' figures. */
async function revenue(from: string, to: string): Promise<number> {
  const [row] = await sql<{ revenue: number }>(
    `SELECT coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
     FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
     WHERE i.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`,
    [org, from, to],
    { org },
  );
  return row?.revenue ?? 0;
}

beforeAll(async () => {
  token = await connectAs("dashboard@example.com");
  org = await orgOf(token);
  await seedCompany(org);
}, 120_000);

describe("the month helpers", () => {
  it("count months across a year end", () => {
    expect(addMonths("2026-11", 3)).toBe("2027-02");
    expect(addMonths("2026-01", -1)).toBe("2025-12");
    expect(monthsBetween("2025-12", "2026-03")).toBe(3);
    expect(lastDay("2026-02")).toBe("2026-02-28");
    expect(lastDay("2026-12")).toBe("2026-12-31");
  });

  it("compare whole months with the months before them, and other periods with the same number of days", () => {
    expect(previousPeriod({ from: "2026-11-01", to: "2026-11-30" })).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(previousPeriod({ from: "2026-07-01", to: "2026-09-30" })).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(previousPeriod({ from: "2026-11-10", to: "2026-11-16" })).toEqual({ from: "2026-11-03", to: "2026-11-09" });
    expect(previousPeriod({ from: null, to: "2026-11-30" })).toBeNull();
  });
});

describe("the dashboard tools are described for the model", () => {
  it("are read-only, take no company or user, and point at their screens", async () => {
    const { tools } = (await rpc(token, "tools/list", {})).result as {
      tools: { name: string; description: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown }; _meta?: { ui?: { resourceUri?: string } } }[];
    };
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const [name, screen] of [
      ["show_dashboard", "ui://stockroom/dashboard.html"],
      ["get_sales_forecast", "ui://stockroom/sales-forecast.html"],
    ] as const) {
      const tool = byName.get(name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool?._meta?.ui?.resourceUri, name).toBe(screen);
      expect(tool?.inputSchema.additionalProperties, name).toBe(false);
      for (const p of Object.keys(tool?.inputSchema.properties ?? {})) expect(p, name).not.toMatch(/org|company|user|tenant/i);
    }
    expect(Object.keys(byName.get("show_dashboard")?.inputSchema.properties ?? {}).sort()).toEqual(["from", "panels", "title", "to"]);
    expect(Object.keys(byName.get("get_sales_forecast")?.inputSchema.properties ?? {}).sort()).toEqual(["history_months", "history_through", "months"]);
    expect(byName.get("show_dashboard")?.description).toMatch(/approved panels/);
    expect(byName.get("get_sales_forecast")?.description).toMatch(/last quarter's sales forecast/);
  });
});

describe("show_dashboard", () => {
  it("fills KPI cards from the database, with the change on the month before", async () => {
    const d = await dashboard({
      title: "November 2026",
      from: "2026-11-01",
      to: "2026-11-30",
      panels: [{ kind: "kpis", metrics: ["revenue", "orders", "average_order"], compare_previous: true }],
    });
    const kpis = d.panels[0] as Kpis;
    expect(kpis.previous_period).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    const nov = await revenue("2026-11-01", "2026-11-30");
    const oct = await revenue("2026-10-01", "2026-10-31");
    const card = kpis.cards.find((c) => c.metric === "revenue");
    expect(card?.value).toBeCloseTo(nov, 2);
    expect(card?.previous).toBeCloseTo(oct, 2);
    expect(card?.change_pct).toBeCloseTo(Math.round(((nov - oct) / oct) * 1000) / 10, 1);
    const orders = kpis.cards.find((c) => c.metric === "orders")?.value ?? 0;
    expect(kpis.cards.find((c) => c.metric === "average_order")?.value).toBeCloseTo(nov / orders, 1);
  });

  it("keeps the panels in the order the model chose, with charts and tables filled", async () => {
    const d = await dashboard({
      title: "Q3 2026",
      from: "2026-07-01",
      to: "2026-09-30",
      panels: [
        { kind: "notes", heading: "Highlights", points: ["Rice led the quarter."] },
        { kind: "chart", by: "month" },
        { kind: "chart", by: "product", limit: 3 },
        { kind: "table", table: "top_customers", limit: 5 },
      ],
    });
    expect(d.panels.map((p) => p.kind)).toEqual(["notes", "chart", "chart", "table"]);
    const months = d.panels[1] as ChartPanel;
    expect(months.style).toBe("line");
    expect(months.points.map((p) => p.label)).toEqual(["2026-07", "2026-08", "2026-09"]);
    const total = months.points.reduce((s, p) => s + p.value, 0);
    expect(total).toBeCloseTo(await revenue("2026-07-01", "2026-09-30"), 0);
    const products = d.panels[2] as ChartPanel;
    expect(products.style).toBe("bar");
    expect(products.points).toHaveLength(3);
    expect(products.groups_total).toBeGreaterThan(3);
    expect(products.points[0]?.value).toBeGreaterThanOrEqual(products.points[2]?.value ?? 0);
    const table = d.panels[3] as TablePanel;
    expect(table.columns).toEqual(["customer", "city", "orders", "revenue"]);
    expect(table.rows.length).toBeLessThanOrEqual(5);
  });

  it("answers in text too, for clients that show no screens", async () => {
    const result = await callTool(token, "show_dashboard", { title: "Year", panels: [{ kind: "kpis", metrics: ["revenue"] }, { kind: "table", table: "inactive_customers" }] });
    expect(result.content[0]?.text).toContain("Revenue: PKR");
    expect(result.content[0]?.text).toContain("Quetta Corner Shop");
  });

  it("refuses what it can't do, with a message the model can act on", async () => {
    const backwards = await callTool(token, "show_dashboard", { title: "x", from: "2026-11-30", to: "2026-11-01", panels: [{ kind: "kpis", metrics: ["revenue"] }] });
    expect(backwards.isError).toBe(true);
    expect(backwards.content[0]?.text).toContain("after it ends");
    const noDates = await callTool(token, "show_dashboard", { title: "x", panels: [{ kind: "kpis", metrics: ["revenue"], compare_previous: true }] });
    expect(noDates.isError).toBe(true);
    expect(noDates.content[0]?.text).toContain("compare_previous needs both from and to");
  });

  it("refuses panels outside the approved list, SQL and too many panels", async () => {
    const bad: Record<string, unknown>[] = [
      { title: "x", panels: [{ kind: "html", html: "<b>hi</b>" }] },
      { title: "x", panels: [{ kind: "table", table: "orders; DROP TABLE orders" }] },
      { title: "x", panels: [{ kind: "chart", by: "org_id" }] },
      { title: "x", panels: Array.from({ length: 7 }, () => ({ kind: "kpis", metrics: ["revenue"] })) },
      { title: "x", panels: [] },
    ];
    for (const args of bad) {
      const reply = await rpc(token, "tools/call", { name: "show_dashboard", arguments: args }, "show_dashboard");
      const refused = Boolean(reply.error) || (reply.result as { isError?: boolean }).isError === true;
      expect(refused, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("get_sales_forecast", () => {
  it("shows last quarter's forecast beside last quarter's actuals", async () => {
    const result = await callTool(token, "get_sales_forecast", { history_through: "2026-06", months: 3 });
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
    const f = result.structuredContent as unknown as Forecast;
    // The demo sales start in December 2025: seven months of history to June.
    expect(f.fit_months).toBe(7);
    const ahead = f.points.filter((p) => p.forecast !== null);
    expect(ahead.map((p) => p.month)).toEqual(["2026-07", "2026-08", "2026-09"]);
    expect(f.totals.actual_months).toBe(3);
    expect(f.totals.actual).toBeCloseTo(await revenue("2026-07-01", "2026-09-30"), 0);
    expect(f.totals.forecast).toBeCloseTo(ahead.reduce((s, p) => s + (p.forecast ?? 0), 0), 1);
    expect(f.totals.actual_vs_forecast_pct).not.toBeNull();
    // The history months are actuals only, straight from the database.
    expect(f.points.find((p) => p.month === "2026-06")?.actual).toBeCloseTo(await revenue("2026-06-01", "2026-06-30"), 0);
    expect(result.content[0]?.text).toContain("not a promise");
  });

  it("matches a straight line fitted by hand", async () => {
    const f = (await callTool(token, "get_sales_forecast", { history_through: "2026-04", months: 1, history_months: 3 })).structuredContent as unknown as Forecast;
    const ys = [await revenue("2026-02-01", "2026-02-28"), await revenue("2026-03-01", "2026-03-31"), await revenue("2026-04-01", "2026-04-30")];
    const slope = (ys[2]! - ys[0]!) / 2;
    const mean = (ys[0]! + ys[1]! + ys[2]!) / 3;
    expect(f.trend_per_month).toBeCloseTo(slope, 1);
    expect(f.points.at(-1)?.forecast).toBeCloseTo(Math.max(0, mean + slope * 2), 1);
  });

  it("forecasts months that haven't happened with no actuals", async () => {
    const f = (await callTool(token, "get_sales_forecast", { history_through: "2026-11", months: 2 })).structuredContent as unknown as Forecast;
    expect(f.points.filter((p) => p.forecast !== null).map((p) => p.month)).toEqual(["2026-12", "2027-01"]);
    expect(f.totals.actual).toBeNull();
    expect(f.totals.actual_vs_forecast_pct).toBeNull();
  });

  it("refuses a forecast from too little history, and a badly written month", async () => {
    const early = await callTool(token, "get_sales_forecast", { history_through: "2026-01", months: 3 });
    expect(early.isError).toBe(true);
    expect(early.content[0]?.text).toContain("needs at least 3");
    const reply = await rpc(token, "tools/call", { name: "get_sales_forecast", arguments: { history_through: "June 2026" } }, "get_sales_forecast");
    expect(Boolean(reply.error) || (reply.result as { isError?: boolean }).isError === true).toBe(true);
  });
});
