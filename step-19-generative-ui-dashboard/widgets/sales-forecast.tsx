import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Chart, KpiRow, Panel, StateNote, type KpiCardProps } from "./lib";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// SalesForecast (step 19): get_sales_forecast's result as a fixed screen, made
// from library parts: KPI cards (forecast total, actual so far, trend) and a
// line chart with the actuals solid and the forecast dashed.

interface Forecast {
  history_through: string;
  method: string;
  trend_per_month: number;
  points: { month: string; actual: number | null; forecast: number | null }[];
  totals: { forecast: number; actual: number | null; actual_months: number; actual_vs_forecast_pct: number | null };
}

function SalesForecast() {
  const { result, error } = useStockroomApp("Stockroom sales forecast");
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) {
      setForecast(result.structuredContent as unknown as Forecast);
      setProblem(null);
    }
  }, [result]);

  if (!forecast) return <StateNote error={error} problem={problem} loading="Working out the forecast…" />;
  const ahead = forecast.points.filter((p) => p.forecast !== null);
  const span = ahead.length ? `${ahead[0]?.month} to ${ahead[ahead.length - 1]?.month}` : "";
  const t = forecast.totals;
  const cards: KpiCardProps[] = [
    { label: `Forecast, ${span}`, value: t.forecast, format: "pkr" },
    {
      label: t.actual_months === ahead.length ? "Actual" : `Actual so far (${t.actual_months} of ${ahead.length} months)`,
      value: t.actual,
      format: "pkr",
      change: t.actual_vs_forecast_pct,
      changeLabel: t.actual_vs_forecast_pct === null ? undefined : "vs forecast",
    },
    { label: "Trend per month", value: forecast.trend_per_month, format: "pkr" },
  ];
  // The forecast line starts at the last actual month, so the two lines join.
  const last = forecast.points.find((p) => p.month === forecast.history_through);
  return (
    <Panel level={1} title={`Sales forecast, ${span}`} caption={`${forecast.method}. A rough guide, not a promise. PKR before tax.`}>
      <KpiRow cards={cards} />
      <Panel>
        <Chart
          title="Monthly revenue"
          kind="line"
          format="pkr"
          series={[
            { name: "Actual", points: forecast.points.map((p) => ({ label: p.month, value: p.actual })) },
            {
              name: "Forecast",
              dashed: true,
              points: [...(last ? [{ label: last.month, value: last.actual }] : []), ...ahead.map((p) => ({ label: p.month, value: p.forecast }))],
            },
          ]}
        />
      </Panel>
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<SalesForecast />);
