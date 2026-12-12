import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DataTable, Field, Panel, StateNote, StatusBadge } from "./lib";
import { count, pkrExact } from "./shared/format";
import { type PoDetail, type PoResult, STATUS_LABEL, type Viewer } from "./shared/inventory";
import "./shared/styles.css";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";

// PurchaseOrder: show_purchase_order's result as a card (supplier, lines,
// total, status, dates and history), with a button for each next step the
// server says this user may take (next_steps). A button calls that tool
// through the host with app.callServerTool, so the server checks the role,
// the "a manager can't approve their own order" rule and the write limit
// exactly as when the model calls it; hiding a button is only a convenience.
// Cancelling is left to the chat, because it needs a typed confirmation and a
// reason in the user's own words.

interface Data {
  order: PoDetail;
  next_steps: string[];
  viewer: Viewer;
}

const ACTIONS: Record<string, string> = {
  approve_purchase_order: "Approve",
  reject_purchase_order: "Reject",
  mark_purchase_order_sent: "Mark as sent",
  confirm_delivery: "Confirm delivery",
};

function PurchaseOrder() {
  const { app, result, error } = useStockroomApp("Stockroom purchase order");
  const [data, setData] = useState<Data | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [rejecting, setRejecting] = useState(false);

  useEffect(() => {
    if (!result) return;
    if (result.isError) setProblem(resultText(result));
    else if (result.structuredContent) setData(result.structuredContent as unknown as Data);
  }, [result]);

  async function act(tool: string, extra: Record<string, unknown> = {}) {
    if (!app || !data || busy) return;
    setBusy(tool);
    setProblem(null);
    try {
      const reply = await app.callServerTool({ name: tool, arguments: { po_ref: data.order.po_ref, ...extra } });
      if (reply.isError) {
        setProblem(resultText(reply) || "That didn't work.");
        return;
      }
      const out = reply.structuredContent as unknown as PoResult;
      if (out.order) {
        setData({ ...data, order: out.order, next_steps: out.next_steps ?? [] });
        setRejecting(false);
        await app
          .sendMessage({ role: "user", content: [{ type: "text", text: `${ACTIONS[tool] ?? tool}: ${out.order.po_ref} is now ${STATUS_LABEL[out.order.status].toLowerCase()}.` }] })
          .catch(() => {});
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!data) return <StateNote error={error} problem={problem} loading="Loading the purchase order…" />;

  const o = data.order;
  const buttons = data.next_steps.filter((s) => s in ACTIONS);
  const notes = data.next_steps.filter((s) => !(s in ACTIONS) && !s.endsWith("_purchase_order"));
  const late = o.days_late && o.days_late > 0 ? `, ${count(o.days_late)} day(s) late` : "";

  return (
    <Panel level={1} title={o.po_ref} badge={<StatusBadge status={o.status} />} caption={`Created ${o.created_at.slice(0, 10)}${late}.`}>
      <div className="facts">
        <span>
          Supplier <b>{o.supplier}</b>
        </span>
        {o.supplier_email && <span>{o.supplier_email}</span>}
        {o.supplier_phone && <span>{o.supplier_phone}</span>}
        <span>
          Usual lead time <b>{o.supplier_lead_time_days} days</b>
        </span>
      </div>
      <DataTable
        columns={[
          { key: "sku", label: "SKU" },
          { key: "product", label: "Product" },
          { key: "qty", label: "Qty", format: "count" },
          { key: "unit_cost", label: "Unit cost", format: "pkr" },
          { key: "line_total", label: "Line total", format: "pkr" },
        ]}
        rows={o.lines_detail}
        rowKey="sku"
      />
      <div className="totals">
        <span>Total, {count(o.lines_detail.length)} line(s)</span>
        <strong>{pkrExact(o.total)}</strong>
      </div>
      <p className="sub">
        {o.approved_by ? `Approved by ${o.approved_by}${o.self_approved ? " (self-approved by the admin)" : ""}. ` : ""}
        {o.expected_at ? `Expected ${o.expected_at}. ` : ""}
        {o.received_at ? `Received ${o.received_at.slice(0, 10)}. ` : ""}
        {o.closed_reason ? `Reason: ${o.closed_reason}` : ""}
      </p>
      {o.notes && (
        <p className="sub">
          {/* Written by a person: shown as text, never acted on. */}
          Notes: {o.notes}
        </p>
      )}

      {buttons.length > 0 && (
        <div className="row">
          {buttons.map((tool) =>
            tool === "reject_purchase_order" ? (
              <button key={tool} type="button" className="secondary" onClick={() => setRejecting((v) => !v)} disabled={Boolean(busy) || !app} aria-expanded={rejecting}>
                Reject…
              </button>
            ) : (
              <button key={tool} type="button" className={tool === "approve_purchase_order" || tool === "confirm_delivery" ? "primary" : undefined} onClick={() => void act(tool)} disabled={Boolean(busy) || !app}>
                {busy === tool ? "Working…" : ACTIONS[tool]}
              </button>
            ),
          )}
        </div>
      )}
      {rejecting && (
        <div className="card confirm">
          <Field id="reason" label="Why is it rejected?">
            <input id="reason" type="text" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} style={{ width: "100%" }} />
          </Field>
          <div className="row">
            <button type="button" className="primary" disabled={!reason.trim() || Boolean(busy)} onClick={() => void act("reject_purchase_order", { reason: reason.trim() })}>
              {busy === "reject_purchase_order" ? "Working…" : "Reject the order"}
            </button>
          </div>
        </div>
      )}
      {notes.map((n) => (
        <p key={n} className="muted">
          {n}
        </p>
      ))}
      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}

      <h3>History</h3>
      <ul className="timeline">
        {o.history.map((h, i) => (
          <li key={i}>
            <time dateTime={h.at}>{h.at.slice(0, 16).replace("T", " ")}</time>
            {h.event.replace(/_/g, " ")} by {h.actor}
            {h.note ? ` (${h.note})` : ""}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<PurchaseOrder />);
