import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { count, pkr } from "./shared/format";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// SalesChart: shows get_sales_summary's result as a bar chart of revenue,
// drawn as plain SVG (no chart library, so the bundle stays small). The
// month / product / customer buttons call get_sales_summary again through the
// host with the same period, so the user can regroup without asking the model.
// A table under the chart gives the same figures for screen readers.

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

function Bars({ summary }: { summary: Summary }) {
  const rows = summary.rows.map((r) => ({ label: String(r[summary.group_by] ?? "?"), revenue: Number(r.revenue ?? 0) }));
  const max = Math.max(1, ...rows.map((r) => r.revenue));
  const rowHeight = 26;
  const labelWidth = 150;
  const width = 560;
  const barSpace = width - labelWidth - 110;
  return (
    <svg
      viewBox={`0 0 ${width} ${rows.length * rowHeight + 4}`}
      width="100%"
      role="img"
      aria-label={`Revenue ${GROUPS.find((g) => g.value === summary.group_by)?.label.toLowerCase()}`}
    >
      {rows.map((r, i) => {
        const y = i * rowHeight + 2;
        const w = Math.max(2, (r.revenue / max) * barSpace);
        // Long names are cut on screen; the table below has them in full.
        const label = r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label;
        return (
          <g key={`${r.label}-${i}`}>
            <text x={labelWidth - 8} y={y + 16} textAnchor="end" fontSize="12" fill="currentColor">
              {label}
            </text>
            <rect x={labelWidth} y={y + 4} width={w} height={rowHeight - 8} rx="3" fill="var(--sr-accent)" />
            <text x={labelWidth + w + 6} y={y + 16} fontSize="12" fill="currentColor" opacity="0.75">
              {pkr(r.revenue)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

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

  if (error) return <p className="error">Couldn't connect to the chat: {error}</p>;
  if (problem && !summary) return <p className="error">{problem}</p>;
  if (!summary) return <p className="muted">Loading sales…</p>;

  const { from, to } = summary.period;
  const when = from || to ? `${from ?? "start"} to ${to ?? "latest"}` : "All time";
  return (
    <section aria-label="Sales">
      <h1>Sales: {when}</h1>
      <p className="sub">
        {count(summary.totals.orders)} orders, {count(summary.totals.units)} units, {pkr(summary.totals.revenue)} before tax.
        {summary.rows.length < summary.groups_total && ` Top ${summary.rows.length} of ${summary.groups_total}.`}
      </p>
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
      {summary.rows.length === 0 ? (
        <p className="muted">No sales in this period.</p>
      ) : (
        <>
          <Bars summary={summary} />
          <details>
            <summary className="muted">Figures as a table</summary>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{summary.group_by}</th>
                    <th scope="col" className="num">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.rows.map((r, i) => (
                    <tr key={`${String(r[summary.group_by])}-${i}`}>
                      <td>{String(r[summary.group_by] ?? "?")}</td>
                      <td className="num">{pkr(Number(r.revenue ?? 0))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<SalesChart />);
