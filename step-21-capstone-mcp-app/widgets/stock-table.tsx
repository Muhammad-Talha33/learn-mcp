import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Badge, DataTable, KpiRow, Panel, StateNote, type Row } from "./lib";
import { count, pkr, pkrExact } from "./shared/format";
import type { Product, Viewer } from "./shared/inventory";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// StockTable: show_stock_table's result as a table, low products first and
// marked, with a "Low only" filter and a row that opens to show the reorder
// rule. A button sends the user on to the reorder form through the chat
// (sendMessage), so the model calls open_reorder_form with the user's own
// words: the widget never calls a write tool itself.

interface Data {
  products: Product[];
  total: number;
  below_reorder_point: number;
  stock_value: number;
  viewer: Viewer;
}

function StockTable() {
  const { app, result, error } = useStockroomApp("Stockroom stock table");
  const [data, setData] = useState<Data | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [lowOnly, setLowOnly] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) setData(result.structuredContent as unknown as Data);
  }, [result]);

  const rows = useMemo<Row[]>(() => {
    const products = [...(data?.products ?? [])].filter((p) => !lowOnly || p.below_reorder_point);
    // Low products first, then by name: what needs action is at the top.
    products.sort((a, b) => Number(b.below_reorder_point) - Number(a.below_reorder_point) || a.name.localeCompare(b.name));
    return products.map((p) => ({
      sku: p.sku,
      name: p.name,
      low: p.below_reorder_point,
      on_hand: p.on_hand,
      reorder_point: p.reorder_point,
      on_order: p.on_order,
      stock_value: p.stock_value,
      supplier: p.supplier ?? "–",
    }));
  }, [data, lowOnly]);

  if (!data) return <StateNote error={error} problem={problem} loading="Loading the stock…" />;

  const bySku = new Map(data.products.map((p) => [p.sku, p]));
  const askToReorder = () =>
    void app
      ?.sendMessage({ role: "user", content: [{ type: "text", text: "Open the reorder form for the products that are running low." }] })
      .catch(() => setProblem("This chat can't take a message from the screen: ask for the reorder form in the chat."));

  return (
    <Panel level={1} title="Stock" caption={`${count(data.total)} product(s)${data.total > data.products.length ? `, showing the first ${data.products.length}` : ""}. Money is PKR.`}>
      <KpiRow
        cards={[
          { label: "Products", value: data.total, format: "count", icon: "box" },
          { label: "At or below reorder point", value: data.below_reorder_point, format: "count", icon: "alert", tone: data.below_reorder_point > 0 ? "attention" : undefined },
          { label: "Stock value", value: data.stock_value, format: "pkr", icon: "coins" },
        ]}
      />
      <div className="row">
        <button type="button" aria-pressed={lowOnly} onClick={() => setLowOnly((v) => !v)}>
          {lowOnly ? "Showing low stock only" : "Show low stock only"}
        </button>
        {data.below_reorder_point > 0 && (
          <button type="button" className="primary" onClick={askToReorder} disabled={!app}>
            Reorder what's low
          </button>
        )}
      </div>
      <DataTable
        columns={[
          { key: "sku", label: "SKU" },
          {
            key: "name",
            label: "Product",
            render: (row) => (
              <>
                {row.name} {row.low ? <Badge kind="low">Low</Badge> : null}
              </>
            ),
          },
          { key: "on_hand", label: "On hand", format: "count" },
          { key: "reorder_point", label: "Reorder at", format: "count" },
          { key: "on_order", label: "On order", format: "count" },
          { key: "stock_value", label: "Value", format: "pkr" },
          { key: "supplier", label: "Supplier" },
        ]}
        rows={rows}
        rowKey="sku"
        rowClass={(row) => (row.low ? "low" : undefined)}
        empty={lowOnly ? "Nothing is at or below its reorder point." : "No products match."}
        openKey={open}
        onToggle={(key) => setOpen((k) => (k === key ? null : key))}
        renderDetail={(row) => {
          const p = bySku.get(String(row.sku));
          if (!p) return null;
          return (
            <p>
              {p.name}, sold by the {p.unit}. Reorder {count(p.reorder_qty)} when stock falls to {count(p.reorder_point)}. Usual cost {pkrExact(p.unit_cost)} a unit, so {count(p.on_hand)} on hand is worth {pkr(p.stock_value)}.
              {p.supplier ? ` Preferred supplier: ${p.supplier}.` : " No preferred supplier yet."}
            </p>
          );
        }}
      />
      {problem && <p className="error">{problem}</p>}
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<StockTable />);
