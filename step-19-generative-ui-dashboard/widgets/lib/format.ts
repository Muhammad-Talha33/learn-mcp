import { count, pkr } from "../shared/format";
import type { ValueFormat } from "./types";

// Writes a value in one of the library's formats. Every part uses this, so a
// figure looks the same in a KPI card, a chart label and a table cell.

const percent = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, signDisplay: "exceptZero" });

export function formatValue(value: string | number | boolean | null | undefined, format: ValueFormat = "text"): string {
  if (value === null || value === undefined) return "–";
  if (typeof value !== "number") return String(value);
  if (format === "pkr") return pkr(value);
  if (format === "count") return count(value);
  if (format === "percent") return `${percent.format(value)}%`;
  return String(value);
}

/** Right-align numbers, so columns of figures line up. */
export const isNumeric = (format: ValueFormat | undefined) => format === "pkr" || format === "count" || format === "percent";
