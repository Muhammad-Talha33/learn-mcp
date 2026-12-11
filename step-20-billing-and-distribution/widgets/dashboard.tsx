import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Chart, DataTable, KpiRow, Panel, Report, StateNote, columnsFor } from "./lib";
import type { Row } from "./lib";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// Dashboard (step 19): show_dashboard's result, laid out from the widget
// library. The assistant chose the panels and their order; the server filled
// each one from a fixed query. This widget only arranges approved parts:
//   kpis  → KpiRow (a change against the previous period, when asked)
//   chart → Chart (bars, or a line for months)
//   table → DataTable (columns as the server returned them)
//   notes → Report (the assistant's takeaways, shown as plain text)
// It calls no tools and holds nothing but the result it was given.

type Kpis = {
  kind: "kpis";
  previous_period: { from: string; to: string } | null;
  cards: { metric: string; label: string; value: number; format: "pkr" | "count"; change_pct: number | null }[];
};
type ChartPanel = {
  kind: "chart";
  title: string;
  style: "bar" | "line";
  format: "pkr" | "count";
  points: { label: string; value: number }[];
  groups_total: number;
};
type TablePanel = { kind: "table"; title: string; rows: Row[] };
type Notes = { kind: "notes"; heading: string; points: string[] };
type PanelData = Kpis | ChartPanel | TablePanel | Notes;

interface DashboardData {
  title: string;
  period: { from: string | null; to: string | null };
  panels: PanelData[];
}

const MONEY_COLUMNS = new Set(["revenue", "list_price", "lowest_sale_price", "highest_sale_price", "average_order_value"]);

function PanelView({ panel }: { panel: PanelData }) {
  switch (panel.kind) {
    case "kpis":
      return (
        <Panel caption={panel.previous_period ? `Change against ${panel.previous_period.from} to ${panel.previous_period.to}` : undefined}>
          <KpiRow
            cards={panel.cards.map((c) => ({ label: c.label, value: c.value, format: c.format, change: c.change_pct, changeLabel: c.change_pct === null ? undefined : "vs previous" }))}
          />
        </Panel>
      );
    case "chart":
      return (
        <Panel>
          <Chart
            title={panel.title}
            caption={panel.points.length < panel.groups_total ? `Top ${panel.points.length} of ${panel.groups_total}` : undefined}
            kind={panel.style}
            format={panel.format}
            series={[{ name: panel.title, points: panel.points }]}
          />
        </Panel>
      );
    case "table": {
      const formats = Object.fromEntries([...MONEY_COLUMNS].map((k) => [k, "pkr" as const]));
      return (
        <Panel>
          <DataTable title={panel.title} columns={columnsFor(panel.rows, formats)} rows={panel.rows} empty="No rows for this period." />
        </Panel>
      );
    }
    case "notes":
      return (
        <Panel>
          <Report sections={[{ heading: panel.heading, points: panel.points }]} />
        </Panel>
      );
  }
}

function Dashboard() {
  const { result, error } = useStockroomApp("Stockroom dashboard");
  const [data, setData] = useState<DashboardData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) {
      setData(result.structuredContent as unknown as DashboardData);
      setProblem(null);
    }
  }, [result]);

  if (!data) return <StateNote error={error} problem={problem} loading="Building the dashboard…" />;
  const { from, to } = data.period;
  const when = from || to ? `${from ?? "start"} to ${to ?? "latest"}` : "All time";
  return (
    <Panel level={1} title={data.title} caption={`${when}. PKR before tax.`}>
      {data.panels.map((panel, i) => (
        <PanelView key={i} panel={panel} />
      ))}
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Dashboard />);
