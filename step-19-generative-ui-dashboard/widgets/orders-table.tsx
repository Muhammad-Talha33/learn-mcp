import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { type Column, DataTable, Panel, type Row, StateNote } from "./lib";
import { count, pkr, pkrExact } from "./shared/format";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// OrdersTable: shows list_orders' result as a table (the library's DataTable,
// widgets/lib, step 19). "Show more" asks for the
// next page and a click on an order shows its lines, both by calling tools
// back through the host (list_orders and get_order), so every extra row is
// fetched with the user's own token and checked by the server.
//
// Everything is rendered as text by React. A customer called
// "<img onerror=...>" shows up as those characters, never as HTML.

interface Order {
  order_ref: string;
  order_date: string;
  customer: string;
  customer_email: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface Page {
  orders: Order[];
  next_cursor: string | null;
  matching: { orders: number; revenue: number };
}
interface OrderLine {
  product: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

const COLUMNS: Column[] = [
  { key: "order_ref", label: "Order" },
  { key: "order_date", label: "Date" },
  { key: "customer", label: "Customer" },
  { key: "city", label: "City" },
  { key: "units", label: "Units", format: "count" },
  { key: "total", label: "Total", format: "pkr" },
];

/** The filters list_orders was called with; a next page must repeat them exactly. */
const FILTERS = ["from", "to", "customer", "product", "page_size"] as const;

function OrdersTable() {
  const { app, input, result, error } = useStockroomApp("Stockroom orders table");
  const [orders, setOrders] = useState<Order[]>([]);
  const [page, setPage] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [lines, setLines] = useState<Record<string, OrderLine[] | string>>({});

  // A new result from the model replaces the table.
  useEffect(() => {
    if (!result) return;
    if (result.isError) {
      setProblem(resultText(result));
      return;
    }
    const first = result.structuredContent as unknown as Page | undefined;
    if (!first) return;
    setPage(first);
    setOrders(first.orders);
    setProblem(null);
    setOpen(null);
  }, [result]);

  async function showMore() {
    if (!app || !page?.next_cursor) return;
    setBusy(true);
    setProblem(null);
    try {
      const filters = Object.fromEntries(FILTERS.filter((k) => input?.[k] !== undefined).map((k) => [k, input?.[k]]));
      const next = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor: page.next_cursor } });
      if (next.isError) {
        setProblem(resultText(next));
        return;
      }
      const more = next.structuredContent as unknown as Page;
      setOrders((shown) => [...shown, ...more.orders]);
      setPage(more);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(ref: string) {
    if (open === ref) {
      setOpen(null);
      return;
    }
    setOpen(ref);
    if (!app || lines[ref]) return;
    try {
      const order = await app.callServerTool({ name: "get_order", arguments: { order_ref: ref } });
      const detail = order.structuredContent as unknown as { lines?: OrderLine[] } | undefined;
      setLines((all) => ({ ...all, [ref]: order.isError || !detail?.lines ? resultText(order) || "Couldn't load this order." : detail.lines }));
    } catch (e) {
      setLines((all) => ({ ...all, [ref]: e instanceof Error ? e.message : String(e) }));
    }
  }

  if (!page) return <StateNote error={error} problem={problem} loading="Loading orders…" />;

  function detail(row: Row) {
    const ref = String(row.order_ref);
    const shown = lines[ref];
    return (
      <>
        <div className="muted">{String(row.customer_email ?? "")}</div>
        {shown === undefined ? (
          <span className="muted">Loading lines…</span>
        ) : typeof shown === "string" ? (
          <span className="error">{shown}</span>
        ) : (
          <ul>
            {shown.map((l) => (
              <li key={l.product}>
                {count(l.quantity)} × {l.product} at {pkrExact(l.unit_price)} = {pkrExact(l.line_total)}
              </li>
            ))}
          </ul>
        )}
      </>
    );
  }

  return (
    <Panel
      level={1}
      title="Orders"
      caption={`${count(page.matching.orders)} matching orders worth ${pkr(page.matching.revenue)} before tax. Showing ${count(orders.length)}, newest first. Click an order for its lines.`}
    >
      <DataTable
        columns={COLUMNS}
        rows={orders as unknown as Row[]}
        rowKey="order_ref"
        empty="No orders match these filters."
        openKey={open}
        onToggle={(ref) => void toggle(ref)}
        renderDetail={detail}
      />
      {problem && <p className="error">{problem}</p>}
      {page.next_cursor && (
        <div className="row">
          <button type="button" onClick={() => void showMore()} disabled={busy || !app}>
            {busy ? "Loading…" : "Show more"}
          </button>
        </div>
      )}
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<OrdersTable />);
