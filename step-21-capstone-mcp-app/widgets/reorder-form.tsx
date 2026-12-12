import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Badge, Brand, Field, Form, FormActions, StateNote, StatusBadge } from "./lib";
import { count, pkr, pkrExact } from "./shared/format";
import { type PoResult, type Product, STATUS_LABEL, type Supplier, type Viewer } from "./shared/inventory";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// ReorderForm: open_reorder_form's result fills the form (the company's own
// suppliers and products, and the suggested quantities for what is low);
// submitting calls create_purchase_order back through the host with
// app.callServerTool.
//
// The widget sends only what a person would choose: a supplier, SKUs,
// quantities, a note and the reference the server gave it. It never sends a
// company or user id; the server takes both from the user's token and
// re-checks the role, the approval threshold and the supplier, as for any
// call. A reused reference returns the order already saved, so pressing
// Submit twice after a dropped connection can't create two orders.
//
// At or over the approval threshold the server asks for a confirmation. A
// host with elicitation shows its own form; otherwise the result is
// needs_confirmation, and this screen asks the person to type the word, then
// sends it with the sealed token. The widget never fills the word in itself.

interface Data {
  po_ref: string;
  approval_threshold: number;
  suppliers: Supplier[];
  suggestions: (Product & { suggested_qty: number })[];
  products: Product[];
  supplier_id: number | null;
  viewer: Viewer;
}
interface Line {
  sku: string;
  qty: number;
}

const MAX_LINES = 25;

function ReorderForm() {
  const { app, result, error } = useStockroomApp("Stockroom reorder form");
  const [data, setData] = useState<Data | null>(null);
  const [supplierId, setSupplierId] = useState<number | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState<NonNullable<PoResult["confirmation"]> | null>(null);
  const [typed, setTyped] = useState("");
  const [saved, setSaved] = useState<PoResult | null>(null);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) {
      const d = result.structuredContent as unknown as Data;
      setData(d);
      chooseSupplier(d, d.supplier_id);
    }
  }, [result]);

  /** Picks a supplier and fills in its suggested lines. */
  function chooseSupplier(d: Data, id: number | null) {
    setSupplierId(id);
    const suggested = d.suggestions.filter((p) => p.supplier_id === id).map((p) => ({ sku: p.sku, qty: p.suggested_qty }));
    setLines(suggested.length ? suggested : [{ sku: "", qty: 1 }]);
  }

  const bySku = useMemo(() => new Map(data?.products.map((p) => [p.sku, p]) ?? []), [data]);
  const chosen = lines.filter((l) => l.sku);
  const total = chosen.reduce((sum, l) => sum + (bySku.get(l.sku)?.unit_cost ?? 0) * l.qty, 0);
  const repeated = chosen.some((l, i) => chosen.findIndex((m) => m.sku === l.sku) !== i);
  const ready = supplierId !== null && chosen.length > 0 && !repeated && chosen.every((l) => l.qty >= 1 && l.qty <= 100_000);
  const needsApproval = data ? total >= data.approval_threshold : false;

  function update(i: number, change: Partial<Line>) {
    setLines((all) => all.map((l, j) => (j === i ? { ...l, ...change } : l)));
  }

  async function send(confirmation?: { token: string; word: string }) {
    if (!app || !data || !ready || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const reply = await app.callServerTool({
        name: "create_purchase_order",
        arguments: {
          po_ref: data.po_ref,
          supplier_id: supplierId,
          lines: chosen,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
          ...(confirmation ? { confirmation_token: confirmation.token, confirm_text: confirmation.word } : {}),
        },
      });
      if (reply.isError) {
        setProblem(resultText(reply) || "The purchase order wasn't saved.");
        return;
      }
      const out = reply.structuredContent as unknown as PoResult;
      if (out.confirmation?.status === "needs_confirmation") {
        setPending(out.confirmation);
        setTyped("");
        return;
      }
      if (out.confirmation?.status === "cancelled" || !out.order) {
        setPending(null);
        setProblem("Cancelled: nothing was saved.");
        return;
      }
      setPending(null);
      setSaved(out);
      // Tell the conversation, so the model knows the order exists.
      await app
        .sendMessage({
          role: "user",
          content: [{ type: "text", text: `I created purchase order ${out.order.po_ref} for ${out.order.supplier} with the reorder form (${pkr(out.order.total)}, ${STATUS_LABEL[out.order.status].toLowerCase()}).` }],
        })
        .catch(() => {
          // A host that can't add messages still shows the result below.
        });
    } catch (e) {
      setProblem(`${e instanceof Error ? e.message : String(e)}. Nothing is lost: press Submit again to retry safely.`);
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <StateNote error={error} problem={problem} loading="Loading the reorder form…" />;

  if (saved?.order) {
    const o = saved.order;
    return (
      <section aria-label="Purchase order created" aria-live="polite">
        <Brand />
        <h1>
          {o.po_ref}
          <StatusBadge status={o.status} />
        </h1>
        <p className="sub">
          {o.supplier}, {count(o.lines)} line(s), {pkrExact(o.total)}.{" "}
          {o.status === "pending_approval" ? "A manager must approve it before it is sent." : "It can be sent to the supplier now."}
        </p>
        <ul className="timeline">
          {o.lines_detail.map((l) => (
            <li key={l.sku}>
              {count(l.qty)} × {l.product} at {pkrExact(l.unit_cost)} = {pkrExact(l.line_total)}
            </li>
          ))}
        </ul>
        <p className="muted">Ask in the chat to start another order: each form gets its own reference.</p>
      </section>
    );
  }

  const supplierProducts = data.products.filter((p) => !p.archived && (p.supplier_id === supplierId || p.supplier_id === null));
  const otherProducts = data.products.filter((p) => !p.archived && p.supplier_id !== supplierId && p.supplier_id !== null);

  return (
    <Form
      title="Reorder"
      badge={<Badge kind="draft">Draft</Badge>}
      caption={`Purchase orders of ${pkr(data.approval_threshold)} or more wait for a manager's approval. Costs are each product's usual unit cost.`}
      onSubmit={() => void send()}
    >
      {data.suggestions.length > 0 && (
        <p className="sub">
          {count(data.suggestions.length)} product(s) are at or below their reorder point with nothing on order. Pick a supplier to fill in its suggestions.
        </p>
      )}
      <div className="section">
        <h2>Who to order from</h2>
        <Field id="supplier" label="Supplier">
          <select
            id="supplier"
            value={supplierId ?? ""}
            onChange={(e) => chooseSupplier(data, e.target.value ? Number(e.target.value) : null)}
            required
            style={{ width: "100%" }}
            disabled={Boolean(pending)}
          >
            <option value="">Choose a supplier…</option>
            {data.suppliers
              .filter((s) => !s.archived)
              .map((s) => {
                const n = data.suggestions.filter((p) => p.supplier_id === s.supplier_id).length;
                return (
                  <option key={s.supplier_id} value={s.supplier_id}>
                    {s.name} ({s.lead_time_days} days){n ? `: ${n} to reorder` : ""}
                  </option>
                );
              })}
          </select>
        </Field>
      </div>

      <div className="section">
        <h2>Products</h2>
        {lines.map((line, i) => (
          <div className="row" key={i}>
            <Field id={`sku-${i}`} label={`Product ${i + 1}`} grow>
              <select id={`sku-${i}`} value={line.sku} onChange={(e) => update(i, { sku: e.target.value })} style={{ width: "100%" }} disabled={Boolean(pending)}>
                <option value="">Choose a product…</option>
                <optgroup label="From this supplier">
                  {supplierProducts.map((p) => (
                    <option key={p.sku} value={p.sku}>
                      {p.sku} {p.name} ({count(p.on_hand)} on hand{p.below_reorder_point ? ", low" : ""})
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Usually from another supplier">
                  {otherProducts.map((p) => (
                    <option key={p.sku} value={p.sku}>
                      {p.sku} {p.name}
                    </option>
                  ))}
                </optgroup>
              </select>
            </Field>
            <Field id={`qty-${i}`} label="Quantity">
              <input
                id={`qty-${i}`}
                type="number"
                min={1}
                max={100_000}
                step={1}
                value={line.qty}
                onChange={(e) => update(i, { qty: Math.trunc(Number(e.target.value)) || 0 })}
                style={{ width: 90 }}
                disabled={Boolean(pending)}
              />
            </Field>
            {lines.length > 1 && !pending && (
              <button type="button" aria-label={`Remove product ${i + 1}`} onClick={() => setLines((all) => all.filter((_, j) => j !== i))} style={{ alignSelf: "flex-end" }}>
                Remove
              </button>
            )}
          </div>
        ))}
        {repeated && <p className="error">Each product may appear once: put the quantities together on one line.</p>}

        {!pending && (
          <div className="row">
            <button type="button" className="secondary" disabled={lines.length >= MAX_LINES} onClick={() => setLines((all) => [...all, { sku: "", qty: 1 }])}>
              Add a product
            </button>
          </div>
        )}
      </div>

      <div className="totals" aria-live="polite">
        <span>
          Estimated total{" "}
          {needsApproval ? <Badge kind="pending_approval">Needs approval</Badge> : null}
        </span>
        <strong>{pkrExact(total)}</strong>
      </div>

      <Field id="notes" label="Notes for the supplier or the approver (optional)">
        <input id="notes" type="text" maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} style={{ width: "100%" }} disabled={Boolean(pending)} />
      </Field>

      {pending && (
        <div className="card confirm" role="alertdialog" aria-label="Confirm the purchase order">
          <p>{pending.summary}</p>
          <Field id="confirm" label={`Type ${pending.confirm_text_required ?? "the word"} to place the order`}>
            <input id="confirm" type="text" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </Field>
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={busy || !pending.token || typed.trim() !== pending.confirm_text_required}
              onClick={() => void send({ token: pending.token ?? "", word: typed.trim() })}
            >
              {busy ? "Saving…" : "Place order"}
            </button>
            <button type="button" onClick={() => setPending(null)} disabled={busy}>
              Go back
            </button>
          </div>
        </div>
      )}

      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      {!pending && (
        <FormActions>
          <button type="submit" className="primary" disabled={!ready || busy || !app}>
            {busy ? "Saving…" : needsApproval ? "Submit for approval" : "Create purchase order"}
          </button>
          <span className="muted">Reference {data.po_ref}</span>
        </FormActions>
      )}
    </Form>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<ReorderForm />);
