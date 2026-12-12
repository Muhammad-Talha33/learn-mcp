// The props every component in the widget library shares (step 19).
//
// One vocabulary for all of them, so a screen is put together the same way
// whichever parts it uses:
//   - title and caption: the heading and the one-line note under it;
//   - format: how a number is written. Money is always PKR, before tax;
//   - data arrives as plain values (value, series, rows), never as markup.
// Every string is rendered as text by React, so a customer named "<b>x</b>"
// shows those characters and never becomes HTML.

/** How a number is written: PKR rounded, a count, a percentage, or plain text. */
import type { ReactNode } from "react";

export type ValueFormat = "pkr" | "count" | "percent" | "text";

export interface BaseProps {
  /** The heading. Leave out for a part that sits under another heading. */
  title?: string;
  /** One line under the heading: the period, the source, what is cut short. */
  caption?: string;
}

/** One point of a chart: its label on the axis and its value. */
export interface ChartPoint {
  label: string;
  value: number | null;
  /** Draw this point in the attention colour (orange), such as a supplier with low stock. */
  attention?: boolean;
}

/** One line or set of bars. A dashed series is an estimate, such as a forecast. */
export interface ChartSeries {
  name: string;
  points: ChartPoint[];
  dashed?: boolean;
}

/** A table column: which key of a row it shows, its heading and its format. */
export interface Column {
  key: string;
  label: string;
  format?: ValueFormat;
  /** Draw the cell yourself, such as a status badge. The value is still plain data. */
  render?: (row: Row) => ReactNode;
}

export type Row = Record<string, string | number | boolean | null>;
