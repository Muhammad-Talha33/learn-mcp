import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { count, pkr, pkrExact } from "./shared/format";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// OrdersTable: shows list_orders' result as a table. "Show more" asks for the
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

  if (error) return <p className="error">Couldn't connect to the chat: {error}</p>;
  if (problem && !page) return <p className="error">{problem}</p>;
  if (!page) return <p className="muted">Loading orders…</p>;

  return (
    <section aria-label="Orders">
      <h1>Orders</h1>
      <p className="sub">
        {count(page.matching.orders)} matching orders worth {pkr(page.matching.revenue)} before tax. Showing {count(orders.length)}, newest first. Click an order for its lines.
      </p>
      {orders.length === 0 ? (
        <p className="muted">No orders match these filters.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.flatMap((o) => {
                const detail = lines[o.order_ref];
                const rows = [
                  <tr
                    key={o.order_ref}
                    className="clickable"
                    tabIndex={0}
                    aria-expanded={open === o.order_ref}
                    onClick={() => void toggle(o.order_ref)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void toggle(o.order_ref);
                      }
                    }}
                  >
                    <td>{o.order_ref}</td>
                    <td>{o.order_date}</td>
                    <td>
                      {o.customer}
                      <div className="muted">{o.customer_email}</div>
                    </td>
                    <td>{o.city}</td>
                    <td className="num">{count(o.units)}</td>
                    <td className="num">{pkr(o.total)}</td>
                  </tr>,
                ];
                if (open === o.order_ref) {
                  rows.push(
                    <tr key={`${o.order_ref}-detail`} className="detail">
                      <td colSpan={6}>
                        {detail === undefined ? (
                          <span className="muted">Loading lines…</span>
                        ) : typeof detail === "string" ? (
                          <span className="error">{detail}</span>
                        ) : (
                          <ul>
                            {detail.map((l) => (
                              <li key={l.product}>
                                {count(l.quantity)} × {l.product} at {pkrExact(l.unit_price)} = {pkrExact(l.line_total)}
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>,
                  );
                }
                return rows;
              })}
            </tbody>
          </table>
        </div>
      )}
      {problem && <p className="error">{problem}</p>}
      {page.next_cursor && (
        <div className="row">
          <button type="button" onClick={() => void showMore()} disabled={busy || !app}>
            {busy ? "Loading…" : "Show more"}
          </button>
        </div>
      )}
    </section>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<OrdersTable />);
