import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CHART_BY,
  CHART_MEASURES,
  KPI_LABELS,
  KPI_METRICS,
  MIN_FIT_MONTHS,
  type Period,
  TABLES,
  changePercent,
  chartData,
  kpiTotals,
  previousPeriod,
  salesForecast,
  tableData,
} from "./dashboard";
import type { Tenant } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, Rows, asText, cells, recoverable, toolError } from "./tool-helpers";
import { widgetMeta } from "./widgets";

// Step 19: generative UI. Two read-only tools that let the model build the
// screen that fits what the user asked, instead of navigating to a page.
//
//   show_dashboard      APPROVED PARTS (book lesson 20.10). The model picks
//                       up to six panels (KPI cards, a chart, a table, short
//                       notes) and the period; the dashboard widget lays them
//                       out from the widget library. The model chooses the
//                       parts, never the numbers: each panel names a fixed
//                       query (an enum), and the server runs it for the
//                       caller's company. Only the notes panel carries the
//                       model's own words, rendered as plain text.
//   get_sales_forecast  A FIXED screen: a straight-line trend over monthly
//                       revenue, shown as KPI cards and a line chart with the
//                       forecast dashed beside the actuals.
//
// Both run through data.run() (the tenant router, then forTenant()), so the
// company comes from the verified token, the query goes to that company's own
// database on the enterprise tier, and row-level security applies. Neither
// takes a company or user id, and neither result carries one.

const Period = {
  from: z.iso.date().optional().describe("First day, YYYY-MM-DD, inclusive. Leave out for no start."),
  to: z.iso.date().optional().describe("Last day, YYYY-MM-DD, inclusive. Leave out for no end."),
};

const Title = z.string().min(1).max(80);

// Inputs are strict objects: an extra argument, such as an org_id smuggled in
// by a fooled model or a tampered widget, is refused rather than ignored.

const PanelInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("kpis"),
    metrics: z
      .array(z.enum(KPI_METRICS))
      .min(1)
      .max(5)
      .describe("Headline figures, one card each: revenue, orders, units, average_order, customers (how many customers ordered)."),
    compare_previous: z
      .boolean()
      .default(false)
      .describe("Also show the change against the period just before (the previous month or quarter for whole months). Needs both from and to."),
  }),
  z.strictObject({
    kind: z.literal("chart"),
    by: z.enum(CHART_BY).describe("What each bar or point is: a month, product, customer, category or city."),
    measure: z.enum(CHART_MEASURES).default("revenue").describe("What is measured. Defaults to revenue."),
    style: z.enum(["bar", "line"]).optional().describe("Defaults to line for months and bars for everything else."),
    limit: z.number().int().min(1).max(24).default(12).describe("Most bars or points, 1 to 24. Defaults to 12."),
    title: Title.optional().describe("Heading for the chart; a sensible one is made if left out."),
  }),
  z.strictObject({
    kind: z.literal("table"),
    table: z
      .enum(TABLES)
      .describe(
        "Which fixed table: top_products, top_customers, inactive_customers (no order in the 90 days before the period's end), price_changes, slow_movers, repeat_customers, revenue_by_category, revenue_by_city.",
      ),
    limit: z.number().int().min(1).max(25).default(10).describe("Most rows, 1 to 25. Defaults to 10."),
    title: Title.optional().describe("Heading for the table; the query's own title if left out."),
  }),
  z.strictObject({
    kind: z.literal("notes"),
    heading: z.string().min(1).max(60).describe("Heading, such as 'Highlights' or 'Next steps'."),
    points: z
      .array(z.string().min(1).max(240))
      .min(1)
      .max(6)
      .describe("Short takeaways in words. Put figures in kpis, chart and table panels, which come from the database; don't type numbers here."),
  }),
]);

const KpiCardOut = z.object({
  metric: z.enum(KPI_METRICS),
  label: z.string(),
  value: z.number(),
  format: z.enum(["pkr", "count"]),
  previous: z.number().nullable(),
  change_pct: z.number().nullable().describe("Change against the previous period, in percent; null if not compared or nothing to compare with."),
});

const PanelOutput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpis"), previous_period: z.object({ from: z.string(), to: z.string() }).nullable(), cards: z.array(KpiCardOut) }),
  z.object({
    kind: z.literal("chart"),
    title: z.string(),
    by: z.enum(CHART_BY),
    measure: z.enum(CHART_MEASURES),
    style: z.enum(["bar", "line"]),
    format: z.enum(["pkr", "count"]),
    points: z.array(z.object({ label: z.string(), value: z.number() })),
    groups_total: z.number(),
  }),
  z.object({ kind: z.literal("table"), table: z.enum(TABLES), title: z.string(), columns: z.array(z.string()), rows: Rows }),
  z.object({ kind: z.literal("notes"), heading: z.string(), points: z.array(z.string()) }),
]);
type PanelOut = z.infer<typeof PanelOutput>;

const MEASURE_WORDS = { revenue: "Revenue", orders: "Orders", units: "Units" } as const;
const BY_WORDS = { month: "by month", product: "by product", customer: "by customer", category: "by category", city: "by city" } as const;

function periodText(period: Period): string {
  return period.from || period.to ? `${period.from ?? "start"} to ${period.to ?? "latest"}` : "all time";
}

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

/** One panel as text, for clients that show no screens and for the model. */
function panelText(panel: PanelOut): string {
  switch (panel.kind) {
    case "kpis":
      return panel.cards
        .map((c) => {
          const value = c.format === "pkr" ? pkr(c.value) : c.value.toLocaleString("en-US");
          const change = c.change_pct === null ? "" : ` (${c.change_pct > 0 ? "+" : ""}${c.change_pct}% vs previous period)`;
          return `- ${c.label}: ${value}${change}`;
        })
        .join("\n");
    case "chart":
      return `${panel.title}:\n${panel.points.map((p) => `- ${p.label}: ${panel.format === "pkr" ? pkr(p.value) : p.value}`).join("\n") || "- no sales"}`;
    case "table":
      return `${panel.title}:\n${panel.rows.length ? asText(panel.rows) : "- no rows"}`;
    case "notes":
      return `${panel.heading}:\n${panel.points.map((p) => `- ${p}`).join("\n")}`;
  }
}

export function registerDashboardTools(server: McpServer, data: TenantData, tenant: Tenant): void {
  const org = tenant.orgId;

  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Build a dashboard for what the user asked, from approved panels, shown as one screen (in clients that show screens; others get the same figures as text). " +
        "Use it when an answer needs more than one view together: 'how did we do last month?' (kpis with compare_previous, plus a chart by product), 'top customers and best products this quarter' (two tables and a chart), 'which customers have gone quiet?' (an inactive_customers table plus a customers KPI), a monthly review (kpis, a chart, tables and notes). " +
        "Panels: kpis (headline cards), chart (bars or a line, by month, product, customer, category or city), table (one of the fixed tables) and notes (your takeaways in words). Pick 1 to 6 panels in the order they should appear. " +
        "Every figure comes from the company's database for the period; you choose the panels, not the numbers, so never put figures in notes. " +
        "The server doesn't know today's date: work out dates like 'last month' or 'this quarter' yourself, and give from and to. " +
        "For a single chart use get_sales_summary; for a list of orders use list_orders; for a forecast use get_sales_forecast. Money is PKR before tax. Changes nothing.",
      inputSchema: z.strictObject({
        title: Title.describe("The dashboard's heading, such as 'November 2026 at a glance'."),
        ...Period,
        panels: z.array(PanelInput).min(1).max(6).describe("The panels, top to bottom."),
      }),
      outputSchema: z.object({
        title: z.string(),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        currency: z.literal("PKR"),
        panels: z.array(PanelOutput),
      }),
      annotations: { title: "Show a sales dashboard", ...READ_ONLY },
      _meta: widgetMeta("dashboard"),
    },
    recoverable(tenant, "show_dashboard", async ({ title, from, to, panels }) => {
      if (from && to && from > to) {
        return toolError(`The period starts (${from}) after it ends (${to}). Swap the dates or fix one of them, then try again.`);
      }
      const period: Period = { from: from ?? null, to: to ?? null };
      const before = previousPeriod(period);
      if (panels.some((p) => p.kind === "kpis" && p.compare_previous) && !before) {
        return toolError("compare_previous needs both from and to, so there is a previous period to compare with. Add the dates, or set compare_previous to false.");
      }

      // One transaction for the whole dashboard: every panel sees the same data.
      const out = await data.run(async (query) => {
        const resolved: PanelOut[] = [];
        let totals: Awaited<ReturnType<typeof kpiTotals>> | null = null;
        let earlier: Awaited<ReturnType<typeof kpiTotals>> | null = null;
        for (const panel of panels) {
          if (panel.kind === "kpis") {
            totals ??= await kpiTotals(query, org, period);
            if (panel.compare_previous && before) earlier ??= await kpiTotals(query, org, before);
            const now = totals;
            const then = panel.compare_previous ? earlier : null;
            resolved.push({
              kind: "kpis",
              previous_period: then && before ? { from: before.from ?? "", to: before.to ?? "" } : null,
              cards: panel.metrics.map((metric) => ({
                metric,
                label: KPI_LABELS[metric].label,
                format: KPI_LABELS[metric].format,
                value: now[metric],
                previous: then ? then[metric] : null,
                change_pct: then ? changePercent(now[metric], then[metric]) : null,
              })),
            });
          } else if (panel.kind === "chart") {
            const chart = await chartData(query, org, panel.by, panel.measure, period, panel.limit);
            resolved.push({
              kind: "chart",
              title: panel.title ?? `${MEASURE_WORDS[panel.measure]} ${BY_WORDS[panel.by]}`,
              by: panel.by,
              measure: panel.measure,
              style: panel.style ?? (panel.by === "month" ? "line" : "bar"),
              format: panel.measure === "revenue" ? "pkr" : "count",
              points: chart.points,
              groups_total: chart.groups_total,
            });
          } else if (panel.kind === "table") {
            const table = await tableData(query, org, panel.table, period, panel.limit);
            const rows = cells(table.rows);
            resolved.push({ kind: "table", table: panel.table, title: panel.title ?? table.title, columns: rows[0] ? Object.keys(rows[0]) : [], rows });
          } else {
            resolved.push({ kind: "notes", heading: panel.heading, points: panel.points });
          }
        }
        return resolved;
      });

      const text = [`${title} (${periodText(period)}, PKR before tax)`, ...out.map(panelText)].join("\n\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { title, period, currency: "PKR" as const, panels: out },
      };
    }),
  );

  registerAppTool(
    server,
    "get_sales_forecast",
    {
      title: "Forecast sales",
      description:
        "Forecast the signed-in company's monthly revenue with a straight-line trend, shown as KPI cards and a line chart with the forecast dashed beside the actuals (in clients that show screens; others get the same figures as text). " +
        `Fits the trend to history_months of revenue up to and including history_through (at least ${MIN_FIT_MONTHS} months with sales are needed), then projects the next 'months' months. ` +
        "Where those months have already happened, their actual revenue is returned beside the forecast, so a past forecast can be checked. " +
        "Use it for 'forecast next quarter' (history_through = the last full month) and for 'show me last quarter's sales forecast' (history_through = the month before last quarter began, months = 3, so the forecast sits beside last quarter's actuals). " +
        "The server doesn't know today's date: work out the months yourself. It is a simple trend, not a promise: say so when you report it. Money is PKR before tax. Changes nothing.",
      inputSchema: z.strictObject({
        history_through: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM, such as 2026-06.")
          .describe("The last month of history the trend is fitted to, YYYY-MM."),
        months: z.number().int().min(1).max(6).default(3).describe("How many months to forecast after history_through, 1 to 6. Defaults to 3."),
        history_months: z
          .number()
          .int()
          .min(MIN_FIT_MONTHS)
          .max(24)
          .default(12)
          .describe(`How many months of history to fit, ${MIN_FIT_MONTHS} to 24. Defaults to 12.`),
      }),
      outputSchema: z.object({
        history_through: z.string(),
        fit_months: z.number(),
        method: z.string(),
        trend_per_month: z.number().describe("PKR the trend adds (negative: loses) each month."),
        currency: z.literal("PKR"),
        points: z.array(z.object({ month: z.string(), actual: z.number().nullable(), forecast: z.number().nullable() })),
        totals: z.object({
          forecast: z.number(),
          actual: z.number().nullable(),
          actual_months: z.number(),
          actual_vs_forecast_pct: z.number().nullable(),
        }),
      }),
      annotations: { title: "Forecast sales", ...READ_ONLY },
      _meta: widgetMeta("salesForecast"),
    },
    recoverable(tenant, "get_sales_forecast", async ({ history_through, months, history_months }) => {
      const forecast = await data.run((query) => salesForecast(query, org, history_through, months, history_months));
      const ahead = forecast.points.filter((p) => p.forecast !== null);
      const t = forecast.totals;
      const text = [
        `${forecast.method}. Trend: ${forecast.trend_per_month >= 0 ? "+" : ""}${pkr(forecast.trend_per_month)} a month.`,
        ...ahead.map((p) => `- ${p.month}: forecast ${pkr(p.forecast ?? 0)}${p.actual === null ? "" : `, actual ${pkr(p.actual)}`}`),
        `Forecast total ${pkr(t.forecast)}` +
          (t.actual === null ? "." : `; actual so far ${pkr(t.actual)} over ${t.actual_months} month(s)`) +
          (t.actual_vs_forecast_pct === null ? "" : ` (${t.actual_vs_forecast_pct > 0 ? "+" : ""}${t.actual_vs_forecast_pct}% against the forecast).`),
        "A straight-line trend is a rough guide, not a promise.",
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { ...forecast, currency: "PKR" as const } };
    }),
  );
}
