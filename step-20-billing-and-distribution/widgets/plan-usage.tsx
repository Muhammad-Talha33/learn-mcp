import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DataTable, KpiRow, Panel, StateNote, type KpiCardProps } from "./lib";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// PlanUsage (step 20): get_my_plan's result as a fixed screen, made from
// library parts: KPI cards (units used, left, reset date), a usage bar, and a
// table of the plans. It has no checkout and no button that starts a payment:
// upgrading is the upgrade_plan tool, and paying happens on Stripe's own page
// (book lesson 20.15). The screen only shows what the tool returned.

interface PlanUsage {
  plan: string;
  plan_name: string;
  price: string;
  status: "active" | "past_due" | "canceled";
  custom_limit: boolean;
  period: string;
  monthly_units: number;
  used_units: number;
  remaining_units: number;
  used_percent: number;
  resets_at: string;
  limits: { max_report_months: number; max_import_rows: number };
  next_plan: string | null;
  can_upgrade: boolean;
  plans: { plan: string; name: string; price: string; monthly_units: number; max_report_months: number; max_import_rows: number }[];
}

function PlanUsageScreen() {
  const { result, error } = useStockroomApp("Stockroom plan and usage");
  const [data, setData] = useState<PlanUsage | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) {
      setData(result.structuredContent as unknown as PlanUsage);
      setProblem(null);
    }
  }, [result]);

  if (!data) return <StateNote error={error} problem={problem} loading="Reading your plan…" />;
  const cards: KpiCardProps[] = [
    { label: `Used in ${data.period}`, value: data.used_units, format: "count", caption: `${data.used_percent}% of ${data.monthly_units.toLocaleString("en-US")}` },
    { label: "Units left", value: data.remaining_units, format: "count", caption: `The count starts again on ${data.resets_at.slice(0, 10)}` },
  ];
  const share = Math.min(100, Math.max(0, data.used_percent));
  const status =
    data.status === "past_due" ? "Stripe is retrying a payment; the plan still works meanwhile." :
    data.status === "canceled" ? "The paid subscription was cancelled, so the Free plan applies." : "Active.";
  const next = data.plans.find((p) => p.plan === data.next_plan);
  return (
    <Panel level={1} title={`${data.plan_name} plan${data.custom_limit ? " (custom limit)" : ""}`} caption={`${data.price}. ${status}`}>
      <KpiRow cards={cards} />
      <div className="usage-bar" role="img" aria-label={`${share}% of this month's units used`}>
        <div className={`usage-fill${share >= 90 ? " high" : ""}`} style={{ width: `${share}%` }} />
      </div>
      {data.plans.length > 0 && (
      <Panel>
        <DataTable
          title="Plans"
          caption={`Your plan allows reports of up to ${data.limits.max_report_months} months and imports of up to ${data.limits.max_import_rows.toLocaleString("en-US")} rows.`}
          rowKey="plan"
          columns={[
            { key: "name", label: "Plan" },
            { key: "price", label: "Price" },
            { key: "monthly_units", label: "Units a month", format: "count" },
            { key: "max_report_months", label: "Longest report (months)", format: "count" },
            { key: "max_import_rows", label: "Largest import (rows)", format: "count" },
          ]}
          rows={data.plans.map((p) => ({ ...p, name: p.plan === data.plan ? `${p.name} (yours)` : p.name }))}
        />
      </Panel>
      )}
      <p className="sub">
        {data.plans.length === 0
          ? "A company admin manages the plan from the company's Stockroom account."
          : next
          ? data.can_upgrade
            ? `To move to ${next.name}, ask the assistant to upgrade. You pay on Stripe's secure page, not here.`
            : `${next.name} is available; a company admin manages the plan.`
          : "This is the largest plan."}
      </p>
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<PlanUsageScreen />);
