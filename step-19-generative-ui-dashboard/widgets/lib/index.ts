// The Stockroom widget library (step 19): the approved parts every screen is
// built from. Each part takes the same BaseProps (title, caption) and the same
// ValueFormat, and draws with the shared theme (../shared/styles.css), which
// follows the host's light or dark mode and its CSS variables.
//
//   KpiCard, KpiRow  headline figures, with a change against a comparison
//   Chart            bars or lines (a dashed line is an estimate)
//   DataTable        rows under headings, optionally opening for detail
//   Form, Field      a form that submits through a tool call
//   Report           written findings in sections
//   Panel, StateNote the frame around a part, and loading and error states
export { Chart, type ChartProps } from "./chart";
export { DataTable, columnsFor, type DataTableProps } from "./data-table";
export { Field, Form, FormActions } from "./form";
export { formatValue } from "./format";
export { KpiCard, KpiRow, type KpiCardProps } from "./kpi-card";
export { Panel, StateNote } from "./panel";
export { Report, type ReportSection } from "./report";
export type { BaseProps, ChartPoint, ChartSeries, Column, Row, ValueFormat } from "./types";
