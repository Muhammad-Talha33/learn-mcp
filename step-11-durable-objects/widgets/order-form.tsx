import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { count, pkrExact } from "./shared/format";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// OrderForm: open_order_form's result fills the pickers (the company's own
// customers and products); submitting calls create_order back through the
// host with app.callServerTool.
//
// The widget sends only what a person would type: a customer's email,
// product names, quantities and an order reference. It never holds or sends
// a company or user id. The host forwards the call to our server with the
// user's own token, and the server resolves the company and re-checks the
// membership and role from that token, as for any tool call. create_order
// refuses any extra argument, so a tampered widget can't even try to name
// another company (test/tenancy/widgets.test.ts).

interface Options {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; category: string; list_price: number }[];
  customers_total: number;
  products_total: number;
}
interface Line {
  product: string;
  quantity: number;
}
interface Created {
  order_ref: string;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
}

/**
 * One reference per attempt, made before the first submit and kept for any
 * retry: create_order refuses a reused reference, so pressing Submit again
 * after a dropped connection can never record the order twice.
 */
function newOrderRef(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `FORM-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

const MAX_LINES = 25;

function OrderForm() {
  const { app, result, error } = useStockroomApp("Stockroom order form");
  const [options, setOptions] = useState<Options | null>(null);
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [orderRef, setOrderRef] = useState(newOrderRef);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) setOptions(result.structuredContent as unknown as Options);
  }, [result]);

  const prices = useMemo(() => new Map(options?.products.map((p) => [p.name, p.list_price]) ?? []), [options]);
  const chosen = lines.filter((l) => l.product);
  const estimate = chosen.reduce((sum, l) => sum + (prices.get(l.product) ?? 0) * l.quantity, 0);
  const repeated = chosen.some((l, i) => chosen.findIndex((m) => m.product === l.product) !== i);
  const ready = Boolean(customer) && chosen.length > 0 && !repeated && chosen.every((l) => l.quantity >= 1 && l.quantity <= 10_000);

  function update(i: number, change: Partial<Line>) {
    setLines((all) => all.map((l, j) => (j === i ? { ...l, ...change } : l)));
  }

  async function submit() {
    if (!app || !ready || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const reply = await app.callServerTool({
        name: "create_order",
        arguments: { customer_email: customer, items: chosen, order_ref: orderRef },
      });
      if (reply.isError) {
        setProblem(resultText(reply) || "The order wasn't saved.");
        return;
      }
      const order = reply.structuredContent as unknown as Created;
      setCreated(order);
      // Tell the conversation, so the model knows the order exists. The text
      // names the order only by its reference, which is the user's own.
      await app
        .sendMessage({
          role: "user",
          content: [{ type: "text", text: `I created order ${order.order_ref} for ${order.customer} with the order form (total ${pkrExact(order.total)} before tax).` }],
        })
        .catch(() => {
          // A host that can't add messages still shows the confirmation below.
        });
    } catch (e) {
      setProblem(`${e instanceof Error ? e.message : String(e)}. Nothing is lost: press Submit again to retry safely.`);
    } finally {
      setBusy(false);
    }
  }

  function startAgain() {
    setCreated(null);
    setCustomer("");
    setLines([{ product: "", quantity: 1 }]);
    setOrderRef(newOrderRef());
    setProblem(null);
  }

  if (error) return <p className="error">Couldn't connect to the chat: {error}</p>;
  if (problem && !options) return <p className="error">{problem}</p>;
  if (!options) return <p className="muted">Loading the order form…</p>;

  if (created) {
    return (
      <section aria-label="Order created" aria-live="polite">
        <h1 className="ok">Order {created.order_ref} created</h1>
        <p className="sub">
          {created.order_date}, for {created.customer}. Total {pkrExact(created.total)} before tax, at today's list prices.
        </p>
        <ul>
          {created.lines.map((l) => (
            <li key={l.product}>
              {count(l.quantity)} × {l.product} at {pkrExact(l.unit_price)} = {pkrExact(l.line_total)}
            </li>
          ))}
        </ul>
        <button type="button" onClick={startAgain}>
          Enter another order
        </button>
      </section>
    );
  }

  return (
    <form
      aria-label="New order"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h1>New order</h1>
      <p className="sub">Prices are today's list prices; the order is saved only when you press Submit.</p>

      <label htmlFor="customer">Customer</label>
      <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} required style={{ width: "100%" }}>
        <option value="">Choose a customer…</option>
        {options.customers.map((c) => (
          <option key={c.email} value={c.email}>
            {c.name} ({c.city})
          </option>
        ))}
      </select>
      {options.customers.length < options.customers_total && (
        <p className="sub">Showing the first {options.customers.length} of {options.customers_total} customers. Ask in the chat for anyone missing.</p>
      )}

      {lines.map((line, i) => (
        <div className="row" key={i}>
          <div className="grow">
            <label htmlFor={`product-${i}`}>Product {i + 1}</label>
            <select id={`product-${i}`} value={line.product} onChange={(e) => update(i, { product: e.target.value })} style={{ width: "100%" }}>
              <option value="">Choose a product…</option>
              {options.products.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} ({pkrExact(p.list_price)})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={`quantity-${i}`}>Quantity</label>
            <input
              id={`quantity-${i}`}
              type="number"
              min={1}
              max={10_000}
              step={1}
              value={line.quantity}
              onChange={(e) => update(i, { quantity: Math.trunc(Number(e.target.value)) || 0 })}
              style={{ width: 90 }}
            />
          </div>
          {lines.length > 1 && (
            <button type="button" aria-label={`Remove product ${i + 1}`} onClick={() => setLines((all) => all.filter((_, j) => j !== i))} style={{ alignSelf: "flex-end" }}>
              Remove
            </button>
          )}
        </div>
      ))}
      {repeated && <p className="error">Each product may appear once: add the quantities together into one line.</p>}

      <div className="row">
        <button type="button" disabled={lines.length >= MAX_LINES} onClick={() => setLines((all) => [...all, { product: "", quantity: 1 }])}>
          Add a product
        </button>
        <span className="grow num">Estimated total: {pkrExact(estimate)}</span>
      </div>

      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      <div className="row">
        <button type="submit" className="primary" disabled={!ready || busy || !app}>
          {busy ? "Saving…" : "Submit order"}
        </button>
        <span className="muted">Reference {orderRef}</span>
      </div>
    </form>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<OrderForm />);
