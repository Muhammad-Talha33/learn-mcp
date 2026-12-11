import { QUESTIONS, type QuestionName, paramsFor } from "./business-questions";
import { type Query, Rejected } from "./db";

// The queries behind the step 19 dashboard tools: show_dashboard's approved
// panels and get_sales_forecast (src/dashboard-tools.ts).
//
// The model chooses which panels to show and for which period, from fixed
// lists (enums). It never writes SQL, a column name or a figure: every number
// on a dashboard comes from one of the fixed queries below, run by the server
// for the caller's company. Each query filters on org_id = $1, the company
// from the verified token, and runs inside forTenant()'s transaction, so
// row-level security applies too. Money is PKR before tax: quantity times
// the price each line was sold at, as everywhere else.

export interface Period {
  from: string | null;
  to: string | null;
}

const ORDER_LINES = `
  FROM order_items AS i
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id`;
const IN_PERIOD = `o.order_date BETWEEN coalesce($2::date, '-infinity'::date) AND coalesce($3::date, 'infinity'::date)`;

// ---------------------------------------------------------------------------
// KPI cards
// ---------------------------------------------------------------------------

export const KPI_METRICS = ["revenue", "orders", "units", "average_order", "customers"] as const;
export type KpiMetric = (typeof KPI_METRICS)[number];

export const KPI_LABELS: Record<KpiMetric, { label: string; format: "pkr" | "count" }> = {
  revenue: { label: "Revenue", format: "pkr" },
  orders: { label: "Orders", format: "count" },
  units: { label: "Units sold", format: "count" },
  average_order: { label: "Average order", format: "pkr" },
  customers: { label: "Customers who ordered", format: "count" },
};

export type KpiTotals = Record<KpiMetric, number>;

export async function kpiTotals(query: Query, org: string, period: Period): Promise<KpiTotals> {
  const [row] = await query<{ revenue: number; orders: number; units: number; customers: number }>(
    `SELECT coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue,
            count(DISTINCT o.order_id)::int AS orders,
            coalesce(sum(i.quantity), 0)::int AS units,
            count(DISTINCT o.customer_id)::int AS customers
     ${ORDER_LINES}
     WHERE i.org_id = $1 AND ${IN_PERIOD}`,
    [org, period.from, period.to],
  );
  const t = row ?? { revenue: 0, orders: 0, units: 0, customers: 0 };
  return { ...t, average_order: t.orders ? Math.round((t.revenue / t.orders) * 100) / 100 : 0 };
}

/** The period of the same length just before this one, for "vs previous period". */
export function previousPeriod(period: Period): Period | null {
  if (!period.from || !period.to) return null;
  const from = Date.parse(`${period.from}T00:00:00Z`);
  const to = Date.parse(`${period.to}T00:00:00Z`);
  const day = 86_400_000;
  // Whole calendar months compare with the months before them (November with
  // October, Q3 with Q2), not with the same number of days.
  const months = wholeMonths(period);
  if (months) {
    const start = addMonths(period.from.slice(0, 7), -months);
    return { from: `${start}-01`, to: new Date(from - day).toISOString().slice(0, 10) };
  }
  const length = to - from + day;
  return { from: new Date(from - length).toISOString().slice(0, 10), to: new Date(from - day).toISOString().slice(0, 10) };
}

/** How many calendar months the period covers exactly, or 0 if it doesn't start and end on month boundaries. */
function wholeMonths(period: Period): number {
  if (!period.from || !period.to || !period.from.endsWith("-01")) return 0;
  const next = Date.parse(`${period.to}T00:00:00Z`) + 86_400_000;
  const nextDay = new Date(next).toISOString().slice(0, 10);
  if (!nextDay.endsWith("-01")) return 0;
  return monthsBetween(period.from.slice(0, 7), nextDay.slice(0, 7));
}

export function changePercent(now: number, before: number): number | null {
  if (!before) return null;
  return Math.round(((now - before) / before) * 1000) / 10;
}

// ---------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------

export const CHART_BY = ["month", "product", "customer", "category", "city"] as const;
export type ChartBy = (typeof CHART_BY)[number];
export const CHART_MEASURES = ["revenue", "orders", "units"] as const;
export type ChartMeasure = (typeof CHART_MEASURES)[number];

// Fixed SQL fragments, chosen by enum: the model's input never reaches the SQL text.
const CHART_LABEL: Record<ChartBy, { label: string; join: string; group: string }> = {
  month: { label: `to_char(date_trunc('month', o.order_date), 'YYYY-MM')`, join: "", group: "1" },
  product: {
    label: "p.name",
    join: "JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id",
    group: "p.product_id, p.name",
  },
  customer: {
    label: "cu.name",
    join: "JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id",
    group: "cu.customer_id, cu.name",
  },
  category: {
    label: "c.name",
    join: `JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
           JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id`,
    group: "c.category_id, c.name",
  },
  city: {
    label: "cu.city",
    join: "JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id",
    group: "cu.city",
  },
};
const CHART_ORDER: Record<ChartMeasure, string> = {
  revenue: "revenue DESC, label",
  orders: "orders DESC, label",
  units: "units DESC, label",
};

export interface ChartData {
  points: { label: string; value: number }[];
  /** How many groups exist; more than points.length means the chart was cut at limit. */
  groups_total: number;
}

export async function chartData(
  query: Query,
  org: string,
  by: ChartBy,
  measure: ChartMeasure,
  period: Period,
  limit: number,
): Promise<ChartData> {
  const { label, join, group } = CHART_LABEL[by];
  const rows = await query<{ label: string; orders: number; units: number; revenue: number; groups_total: number }>(
    `SELECT ${label} AS label,
            count(DISTINCT o.order_id)::int AS orders,
            sum(i.quantity)::int AS units,
            round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue,
            (count(*) OVER ())::int AS groups_total
     ${ORDER_LINES}
     ${join}
     WHERE i.org_id = $1 AND ${IN_PERIOD}
     GROUP BY ${group}
     ORDER BY ${by === "month" ? "label" : CHART_ORDER[measure]}
     LIMIT $4`,
    [org, period.from, period.to, limit],
  );
  return {
    points: rows.map((r) => ({ label: String(r.label), value: Number(r[measure]) })),
    groups_total: rows[0]?.groups_total ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Tables: answer_business_question's reviewed queries
// ---------------------------------------------------------------------------

export const TABLES = [
  "top_products",
  "top_customers",
  "inactive_customers",
  "price_changes",
  "slow_movers",
  "repeat_customers",
  "revenue_by_category",
  "revenue_by_city",
] as const satisfies readonly QuestionName[];
export type TableName = (typeof TABLES)[number];

export async function tableData(query: Query, org: string, table: TableName, period: Period, limit: number) {
  const { title, sql } = QUESTIONS[table];
  const rows = await query(sql, paramsFor(table, { org, from: period.from, to: period.to, limit }));
  return { title, rows };
}

// ---------------------------------------------------------------------------
// get_sales_forecast: a straight-line trend over monthly revenue
// ---------------------------------------------------------------------------

/** "2026-06" plus n months. */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const index = y * 12 + (m - 1) + n;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** Whole months from a to b ("2026-01" to "2026-04" is 3). */
export function monthsBetween(a: string, b: string): number {
  const [ay, am] = a.split("-").map(Number) as [number, number];
  const [by, bm] = b.split("-").map(Number) as [number, number];
  return by * 12 + bm - (ay * 12 + am);
}

/** The last day of a month, YYYY-MM-DD. */
export function lastDay(month: string): string {
  return new Date(Date.parse(`${addMonths(month, 1)}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

export interface ForecastPoint {
  month: string;
  /** Revenue that really happened; null for a month with no orders yet. */
  actual: number | null;
  /** The trend's estimate; null for the history months. */
  forecast: number | null;
}

export interface Forecast {
  history_through: string;
  fit_months: number;
  method: string;
  /** Revenue the trend adds (or loses) each month, PKR. */
  trend_per_month: number;
  points: ForecastPoint[];
  totals: {
    forecast: number;
    /** Actual revenue in the forecast months that already have orders, or null if none do. */
    actual: number | null;
    actual_months: number;
    /** actual against forecast, in percent, when every forecast month has actuals. */
    actual_vs_forecast_pct: number | null;
  };
}

/** The fewest months of history a trend is fitted to; fewer would be a guess. */
export const MIN_FIT_MONTHS = 3;

/**
 * Fits a least-squares straight line to monthly revenue over the history
 * window (historyMonths up to and including historyThrough) and extends it
 * `months` ahead. Months in the window before the company's first sale are
 * left out of the fit; months after it with no orders count as zero.
 * Where the forecast months have already happened, their actual revenue is
 * returned beside the estimate, so "last quarter's forecast" can be checked
 * against what really happened.
 */
export async function salesForecast(
  query: Query,
  org: string,
  historyThrough: string,
  months: number,
  historyMonths: number,
): Promise<Forecast> {
  const firstMonth = addMonths(historyThrough, -(historyMonths - 1));
  const lastMonth = addMonths(historyThrough, months);
  const rows = await query<{ month: string; revenue: number }>(QUESTIONS.monthly_revenue.sql, [
    org,
    `${firstMonth}-01`,
    lastDay(lastMonth),
    historyMonths + months,
  ]);
  const revenue = new Map(rows.map((r) => [r.month, Number(r.revenue)]));

  const history: { month: string; revenue: number }[] = [];
  let started = false;
  for (let i = 0; i < historyMonths; i++) {
    const month = addMonths(firstMonth, i);
    if (revenue.has(month)) started = true;
    if (started) history.push({ month, revenue: revenue.get(month) ?? 0 });
  }
  if (history.length < MIN_FIT_MONTHS) {
    throw new Rejected(
      `Only ${history.length} month(s) of sales up to ${historyThrough}, and a trend needs at least ${MIN_FIT_MONTHS}. ` +
        "Pick a later history_through month, or tell the user there isn't enough history for a forecast.",
    );
  }

  // Least squares: x is the month's position, y its revenue.
  const n = history.length;
  const meanX = (n - 1) / 2;
  const meanY = history.reduce((s, h) => s + h.revenue, 0) / n;
  let sxy = 0;
  let sxx = 0;
  history.forEach((h, x) => {
    sxy += (x - meanX) * (h.revenue - meanY);
    sxx += (x - meanX) ** 2;
  });
  const slope = sxx ? sxy / sxx : 0;
  const at = (x: number) => Math.max(0, Math.round((meanY + slope * (x - meanX)) * 100) / 100);

  const ahead: ForecastPoint[] = [];
  for (let k = 1; k <= months; k++) {
    const month = addMonths(historyThrough, k);
    ahead.push({ month, actual: revenue.has(month) ? (revenue.get(month) ?? null) : null, forecast: at(n - 1 + k) });
  }
  const forecastTotal = Math.round(ahead.reduce((s, p) => s + (p.forecast ?? 0), 0) * 100) / 100;
  const known = ahead.filter((p) => p.actual !== null);
  const actualTotal = known.length ? Math.round(known.reduce((s, p) => s + (p.actual ?? 0), 0) * 100) / 100 : null;

  return {
    history_through: historyThrough,
    fit_months: n,
    method: `Straight-line trend (least squares) over ${n} months of revenue, ${history[0]?.month} to ${historyThrough}`,
    trend_per_month: Math.round(slope * 100) / 100,
    points: [...history.map((h) => ({ month: h.month, actual: h.revenue, forecast: null })), ...ahead],
    totals: {
      forecast: forecastTotal,
      actual: actualTotal,
      actual_months: known.length,
      actual_vs_forecast_pct: known.length === months && actualTotal !== null ? changePercent(actualTotal, forecastTotal) : null,
    },
  };
}
