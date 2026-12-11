import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Chart, KpiRow, Panel, StateNote } from "./lib";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// SalesChart: shows get_sales_summary's result as KPI cards and a bar chart
// of revenue, both from the widget library (widgets/lib, step 19). The
// month / product / customer buttons call get_sales_summary again through the
// host with the same period, so the user can regroup without asking the model.
// The library's Chart adds a table of the same figures for screen readers.

type Group = "month" | "product" | "customer";
interface Summary {
  group_by: Group;
  period: { from: string | null; to: string | null };
  totals: { orders: number; units: number; revenue: number };
  rows: Record<string, string | number | null>[];
  groups_total: number;
}

const GROUPS: { value: Group; label: string }[] = [
  { value: "month", label: "By month" },
  { value: "product", label: "By product" },
  { value: "customer", label: "By customer" },
];

function SalesChart() {
  const { app, result, error } = useStockroomApp("Stockroom sales chart");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) {
      setProblem(resultText(result));
      return;
    }
    const s = result.structuredContent as unknown as Summary | undefined;
    if (s) {
      setSummary(s);
      setProblem(null);
    }
  }, [result]);

  async function regroup(group: Group) {
    if (!app || !summary || group === summary.group_by) return;
    setBusy(true);
    setProblem(null);
    try {
      const args: Record<string, unknown> = { group_by: group };
      if (summary.period.from) args.from = summary.period.from;
      if (summary.period.to) args.to = summary.period.to;
      const next = await app.callServerTool({ name: "get_sales_summary", arguments: args });
      if (next.isError) setProblem(resultText(next));
      else setSummary(next.structuredContent as unknown as Summary);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!summary) return <StateNote error={error} problem={problem} loading="Loading sales…" />;

  const { from, to } = summary.period;
  const when = from || to ? `${from ?? "start"} to ${to ?? "latest"}` : "All time";
  const label = GROUPS.find((g) => g.value === summary.group_by)?.label.toLowerCase() ?? "";
  return (
    <Panel level={1} title={`Sales: ${when}`} caption="PKR before tax.">
      <KpiRow
        cards={[
          { label: "Revenue", value: summary.totals.revenue, format: "pkr" },
          { label: "Orders", value: summary.totals.orders, format: "count" },
          { label: "Units", value: summary.totals.units, format: "count" },
        ]}
      />
      <div className="row" role="group" aria-label="Group sales">
        {GROUPS.map((g) => (
          <button
            key={g.value}
            type="button"
            aria-pressed={summary.group_by === g.value}
            disabled={busy || !app}
            onClick={() => void regroup(g.value)}
          >
            {g.label}
          </button>
        ))}
      </div>
      {problem && <p className="error">{problem}</p>}
      <Chart
        title={`Revenue ${label}`}
        caption={summary.rows.length < summary.groups_total ? `Top ${summary.rows.length} of ${summary.groups_total}.` : undefined}
        kind="bar"
        format="pkr"
        series={[
          {
            name: "Revenue",
            points: summary.rows.map((r) => ({ label: String(r[summary.group_by] ?? "?"), value: Number(r.revenue ?? 0) })),
          },
        ]}
      />
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<SalesChart />);
