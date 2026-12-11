import { MAX_MONTHS, monthsIn } from "./reports";
import { IMPORT_LIMITS } from "./imports";

// Step 20: Stockroom's plans, and what each tool call costs.
//
// The plan check is on the server, at the start of every tool call
// (src/guard.ts), never in a screen, a skill or a tool description, which
// anyone can read and a direct tool call goes around (book lessons 17.9 and
// 20.15). The prices are set from what the server costs to run: about $25 a
// month fixed (Workers Paid $5, a small Neon Launch compute about $15 to $20)
// and a fraction of a cent per call (NOTES.md, "Plan design").
//
// A unit is one ordinary tool call. Heavier work costs more units: a search
// that embeds text with Workers AI costs 2, a sales report 20 per month of
// its period (a Workflow that reads every order line in it), and a bulk
// import 1 per 10 rows. Looking at your own plan, and upgrading it, are free.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlanId = (typeof PAID_PLANS)[number];

export interface Plan {
  id: PlanId;
  name: string;
  /** What it costs, for people. Stripe's price is the one charged. */
  price: string;
  monthlyUnits: number;
  maxReportMonths: number;
  maxImportRows: number;
}

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", price: "$0", monthlyUnits: 100, maxReportMonths: 3, maxImportRows: 50 },
  pro: { id: "pro", name: "Pro", price: "$19 a month", monthlyUnits: 2_000, maxReportMonths: 12, maxImportRows: 500 },
  team: { id: "team", name: "Team", price: "$49 a month", monthlyUnits: 10_000, maxReportMonths: MAX_MONTHS, maxImportRows: IMPORT_LIMITS.rows },
};

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

/** A company's plan as the server applies it: the plan, its status and its effective limit. */
export interface CompanyPlan {
  plan: PlanId;
  status: "active" | "past_due" | "canceled";
  /** The plan's monthly units, or the company's custom limit when one is set. */
  monthlyUnits: number;
  /** Whether the company has a custom limit (set by the operator). */
  custom: boolean;
}

export function companyPlan(plan: PlanId, status: CompanyPlan["status"] = "active", customUnits: number | null = null): CompanyPlan {
  return { plan, status, monthlyUnits: customUnits ?? PLANS[plan].monthlyUnits, custom: customUnits !== null };
}

/** The usage period: one calendar month, in UTC. */
export function periodOf(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/** When the period ends and the count starts again: the first of next month, UTC. */
export function periodEnd(period: string): string {
  const [year, month] = period.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 1)).toISOString();
}

/** Tools that cost nothing: looking at who you are and at your plan, and upgrading. */
export const FREE_TOOLS = new Set(["whoami", "get_my_plan", "upgrade_plan"]);

/** Tools that embed text with Workers AI on every call. */
const EMBEDDING_TOOLS = new Set(["search_sales_policy", "find_products", "add_policy_document"]);

/** Tools that start a report: they cost per month and are limited by the plan's longest report. */
export const REPORT_TOOLS = new Set(["generate_sales_report", "start_sales_report"]);

export const UNITS_PER_REPORT_MONTH = 20;
export const ROWS_PER_IMPORT_UNIT = 10;

/**
 * A call that uses this share of the monthly limit or more asks the user
 * first, stating the share (only the report tools, which carry the
 * confirmation fields). A year report on Pro (240 of 2,000 units) asks.
 */
export const COSTLY_SHARE = 0.1;

/** The months a report call asks for, the same way the report tools read it. */
export function reportMonths(args: { from?: unknown; to?: unknown }, now = new Date()): number {
  const from = typeof args.from === "string" ? args.from : undefined;
  const to = typeof args.to === "string" ? args.to : undefined;
  const year = now.getUTCFullYear();
  const period =
    !from && !to ? { from: `${year}-01`, to: `${year}-12` }
    : from && to ? { from, to }
    : from ? { from, to: `${from.slice(0, 4)}-12` }
    : { from: `${(to as string).slice(0, 4)}-01`, to: to as string };
  const months = monthsIn(period);
  return Number.isFinite(months) ? Math.max(1, months) : 1;
}

/** The data rows in an import's CSV text (lines after the header that aren't blank). */
export function importRows(csv: unknown): number {
  if (typeof csv !== "string") return 0;
  return Math.max(0, csv.split(/\r?\n/).filter((line) => line.trim() !== "").length - 1);
}

/** What one call of a tool costs, in units. */
export function unitsFor(tool: string, args: Record<string, unknown>): number {
  if (FREE_TOOLS.has(tool)) return 0;
  if (REPORT_TOOLS.has(tool)) return UNITS_PER_REPORT_MONTH * reportMonths(args);
  if (tool === "bulk_import_orders") return Math.max(1, Math.ceil(importRows(args.csv) / ROWS_PER_IMPORT_UNIT));
  if (EMBEDDING_TOOLS.has(tool)) return 2;
  return 1;
}

/**
 * What the plan itself doesn't allow, whatever units are left: a report
 * longer than the plan's longest, or an import bigger than its largest.
 * Null when the call is allowed.
 */
export function planProblem(tool: string, args: Record<string, unknown>, plan: CompanyPlan): string | null {
  const limits = PLANS[plan.plan];
  // Past the server's own maximum no plan helps: the tool refuses it with its
  // own, more precise message (and the units are refunded), so only requests
  // a bigger plan would allow are refused here.
  if (REPORT_TOOLS.has(tool)) {
    const months = reportMonths(args);
    if (months > limits.maxReportMonths && months <= MAX_MONTHS) {
      return `The ${limits.name} plan allows reports of up to ${limits.maxReportMonths} months, and this one covers ${months}.`;
    }
  }
  if (tool === "bulk_import_orders") {
    const rows = importRows(args.csv);
    if (rows > limits.maxImportRows && rows <= IMPORT_LIMITS.rows) {
      return `The ${limits.name} plan allows imports of up to ${limits.maxImportRows} rows per call, and this one has ${rows}.`;
    }
  }
  return null;
}

/** The cheapest paid plan that allows what planProblem refused, or that has more units. */
export function suggestedPlan(current: PlanId): PaidPlanId | null {
  if (current === "free") return "pro";
  if (current === "pro") return "team";
  return null;
}

export function percent(part: number, whole: number): number {
  if (whole <= 0) return 100;
  return Math.round((part / whole) * 1000) / 10;
}
