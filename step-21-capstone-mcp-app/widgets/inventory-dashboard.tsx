import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Chart, DataTable, KpiRow, Panel, StateNote, StatusBadge } from "./lib";
import type { PoStatus, PoSummary, Product, Viewer } from "./shared/inventory";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// InventoryDashboard: show_inventory_dashboard's result, built only from the
// library's parts (KpiRow, Chart, DataTable, Panel). Every figure comes from
// the server, read in one transaction; the widget only lays them out. Clicking
// an order asks for its card in the chat, so the model calls
// show_purchase_order with the reference.

interface Data {
  kpis: {
    stock_value: number;
    products: number;
    below_reorder_point: number;
    open_po_value: number;
    open_pos: number;
    pending_approval: number;
    overdue_deliveries: number;
    cost_of_sales_30d: number;
    stock_turns: number | null;
  };
  by_supplier: { supplier: string; value: number }[];
  to_reorder: Product[];
  needs_attention: PoSummary[];
  viewer: Viewer;
}

function InventoryDashboard() {
  const { app, result, error } = useStockroomApp("Stockroom inventory dashboard");
  const [data, setData] = useState<Data | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) setData(result.structuredContent as unknown as Data);
  }, [result]);

  if (!data) return <StateNote error={error} problem={problem} loading="Loading the dashboard…" />;

  const k = data.kpis;
  // Suppliers with something to reorder get an orange bar in the chart.
  const lowSuppliers = new Set(data.to_reorder.map((p) => p.supplier).filter((s): s is string => Boolean(s)));
  const ask = (text: string) => void app?.sendMessage({ role: "user", content: [{ type: "text", text }] }).catch(() => {});

  return (
    <Panel level={1} title="Inventory" caption="Stock and purchasing now. Money is PKR; stock turns are the last 30 days' cost of sales, annualised, over today's stock value.">
      <KpiRow
        cards={[
          { label: "Stock value", value: k.stock_value, format: "pkr", icon: "coins" },
          { label: "To reorder", value: k.below_reorder_point, format: "count", caption: `of ${k.products} products`, icon: "alert", tone: k.below_reorder_point > 0 ? "attention" : undefined },
          { label: "Open purchase orders", value: k.open_po_value, format: "pkr", caption: `${k.open_pos} order(s)`, icon: "cart" },
          { label: "Waiting for approval", value: k.pending_approval, format: "count", icon: "clock", tone: k.pending_approval > 0 ? "attention" : undefined },
          { label: "Overdue deliveries", value: k.overdue_deliveries, format: "count", icon: "truck", tone: k.overdue_deliveries > 0 ? "attention" : undefined },
          { label: "Stock turns", value: k.stock_turns, format: "text", icon: "turns" },
        ]}
      />
      <Panel title="Stock value by supplier" caption={lowSuppliers.size > 0 ? "Orange: a supplier with products to reorder." : undefined}>
        <Chart
          kind="bar"
          format="pkr"
          series={[{ name: "Stock value", points: data.by_supplier.map((s) => ({ label: s.supplier, value: s.value, attention: lowSuppliers.has(s.supplier) })) }]}
        />
      </Panel>
      <Panel title="To reorder" caption="At or below the reorder point, lowest first.">
        <DataTable
          columns={[
            { key: "sku", label: "SKU" },
            { key: "name", label: "Product" },
            { key: "on_hand", label: "On hand", format: "count" },
            { key: "reorder_point", label: "Reorder at", format: "count" },
            { key: "on_order", label: "On order", format: "count" },
            { key: "supplier", label: "Supplier" },
          ]}
          rows={data.to_reorder.map((p) => ({ sku: p.sku, name: p.name, on_hand: p.on_hand, reorder_point: p.reorder_point, on_order: p.on_order, supplier: p.supplier ?? "–" }))}
          rowKey="sku"
          rowClass={() => "low"}
          empty="Nothing needs reordering."
        />
        {data.to_reorder.length > 0 && (
          <div className="row">
            <button type="button" className="primary" disabled={!app} onClick={() => ask("Open the reorder form for the products that are running low.")}>
              Reorder these
            </button>
          </div>
        )}
      </Panel>
      <Panel title="Orders that need attention" caption="Overdue first, then waiting for approval. Select one to open it.">
        <DataTable
          columns={[
            { key: "po_ref", label: "Order" },
            { key: "status", label: "Status", render: (row) => <StatusBadge status={row.status as PoStatus} /> },
            { key: "supplier", label: "Supplier" },
            { key: "total", label: "Total", format: "pkr" },
            { key: "expected_at", label: "Expected" },
          ]}
          rows={data.needs_attention.map((o) => ({ po_ref: o.po_ref, status: o.status, supplier: o.supplier, total: o.total, expected_at: o.expected_at }))}
          rowKey="po_ref"
          empty="No order needs attention."
          onToggle={(ref) => ask(`Show me purchase order ${ref}.`)}
        />
      </Panel>
      {problem && <p className="error">{problem}</p>}
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<InventoryDashboard />);
