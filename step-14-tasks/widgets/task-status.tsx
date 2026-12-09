import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { count, pkr } from "./shared/format";
import "./shared/styles.css";
import { type ToolResultLike, resultText, useStockroomApp } from "./shared/use-stockroom-app";

// TaskStatus (step 14): one sales report, from "reading page 3 of 12" to the
// finished summary. It works the same whichever way the report was started:
//   - a task client gets the completed task's result, { reports: [view] };
//   - a client without Tasks gets start_sales_report's { status, report_id },
//     and the widget then follows the report itself with get_report_status;
//   - get_report_status's own result is { reports: [view] } too.
// While the report runs it calls get_report_status through the host every few
// seconds (the host sends the user's own token, so the server checks company
// and user as for any call). It stops polling once the report has finished.
// The Cancel button calls cancel_sales_report, which only the person who
// started the report may do; the server says so if someone else tries.

type Status =
  | "running"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

interface View {
  report_id: string;
  from: string;
  to: string;
  months: number;
  order_lines: number | null;
  status: Status;
  current_step: string;
  progress: { page: number; pages: number } | null;
  error: string | null;
  next_step: string;
  summary: {
    revenue: number;
    orders: number;
    units: number;
    best_month: string | null;
    by_month: { month: string; revenue: number }[];
    top_products: { product: string; revenue: number }[];
    top_customers: { customer: string; revenue: number }[];
  } | null;
}

/** start_sales_report's answer when it asks for confirmation instead of starting. */
interface NeedsConfirmation {
  from: string;
  to: string;
  months: number;
  order_lines: number | null;
}

const POLL_MS = 3000;
const STILL_GOING: Status[] = ["running", "awaiting_confirmation"];
const CANCELLABLE: Status[] = ["running", "awaiting_confirmation", "awaiting_approval"];
const LABEL: Record<Status, string> = {
  running: "Running",
  awaiting_confirmation: "Waiting for your confirmation",
  awaiting_approval: "Saved, waiting for an admin's approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** Reads whichever result shape arrived. */
function read(result: ToolResultLike): { view?: View; reportId?: string; ask?: NeedsConfirmation } {
  const s = result.structuredContent as Record<string, unknown> | undefined;
  if (!s) return {};
  if (Array.isArray(s.reports) && s.reports.length > 0) return { view: s.reports[0] as View };
  if (s.status === "needs_confirmation") return { ask: s as unknown as NeedsConfirmation };
  if (typeof s.report_id === "string") return { reportId: s.report_id };
  return {};
}

function Progress({ view }: { view: View }) {
  if (view.status === "awaiting_confirmation") {
    return (
      <p>
        This report covers {view.months} months
        {view.order_lines !== null && ` (${count(view.order_lines)} order lines)`}, more than a year. Answer the confirmation
        your chat app shows, or tell the assistant whether to go ahead.
      </p>
    );
  }
  if (view.status !== "running") return null;
  const p = view.progress;
  if (!p || p.pages === 0) return <p className="muted">Getting started: {view.current_step}…</p>;
  return (
    <div>
      <progress value={p.page} max={p.pages} style={{ width: "100%" }} aria-label="Pages read" />
      <p className="sub">
        Reading orders: page {p.page} of {p.pages}
      </p>
    </div>
  );
}

function MonthBars({ months }: { months: { month: string; revenue: number }[] }) {
  const max = Math.max(1, ...months.map((m) => m.revenue));
  const rowHeight = 22;
  const labelWidth = 70;
  const width = 560;
  const barSpace = width - labelWidth - 110;
  return (
    <svg viewBox={`0 0 ${width} ${months.length * rowHeight + 4}`} width="100%" role="img" aria-label="Revenue by month">
      {months.map((m, i) => {
        const y = i * rowHeight + 2;
        const w = Math.max(2, (m.revenue / max) * barSpace);
        return (
          <g key={m.month}>
            <text x={labelWidth - 8} y={y + 14} textAnchor="end" fontSize="12" fill="currentColor">
              {m.month}
            </text>
            <rect x={labelWidth} y={y + 3} width={w} height={rowHeight - 6} rx="3" fill="var(--sr-accent)" />
            <text x={labelWidth + w + 6} y={y + 14} fontSize="12" fill="currentColor" opacity="0.75">
              {pkr(m.revenue)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function TaskStatus() {
  const { app, result, error } = useStockroomApp("Stockroom report task status");
  const [view, setView] = useState<View | null>(null);
  const [reportId, setReportId] = useState<string | null>(null);
  const [ask, setAsk] = useState<NeedsConfirmation | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const polling = useRef(false);

  useEffect(() => {
    if (!result) return;
    if (result.isError) {
      // A stopped report still carries its view; show both.
      const { view: v } = read(result);
      if (v) setView(v);
      setProblem(resultText(result));
      return;
    }
    const got = read(result);
    if (got.view) {
      setView(got.view);
      setReportId(got.view.report_id);
    } else if (got.reportId) setReportId(got.reportId);
    else if (got.ask) setAsk(got.ask);
  }, [result]);

  // Follow the report while it is still going (or until the first view arrives).
  const going = reportId !== null && (view === null || STILL_GOING.includes(view.status));
  useEffect(() => {
    if (!app || !going || !reportId) return;
    let stopped = false;
    async function check() {
      if (polling.current || !app || !reportId) return;
      polling.current = true;
      try {
        const next = await app.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } });
        if (stopped) return;
        if (next.isError) setProblem(resultText(next));
        else {
          const { view: v } = read(next as ToolResultLike);
          if (v) setView(v);
        }
      } catch (e) {
        if (!stopped) setProblem(e instanceof Error ? e.message : String(e));
      } finally {
        polling.current = false;
      }
    }
    void check();
    const timer = setInterval(() => void check(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [app, going, reportId]);

  async function cancel() {
    if (!app || !view) return;
    setBusy(true);
    setProblem(null);
    try {
      const done = await app.callServerTool({ name: "cancel_sales_report", arguments: { report_id: view.report_id } });
      if (done.isError) setProblem(resultText(done));
      const next = await app.callServerTool({ name: "get_report_status", arguments: { report_id: view.report_id } });
      const { view: v } = read(next as ToolResultLike);
      if (v) setView(v);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (error) return <p className="error">Couldn't connect to the chat: {error}</p>;
  if (ask) {
    return (
      <section aria-label="Sales report">
        <h1>
          Sales report: {ask.from} to {ask.to}
        </h1>
        <p>
          {ask.months} months
          {ask.order_lines !== null && `, ${count(ask.order_lines)} order lines`}. That is more than a year, so it hasn't
          started: tell the assistant whether to go ahead.
        </p>
      </section>
    );
  }
  if (!view) return problem ? <p className="error">{problem}</p> : <p className="muted">Loading the report…</p>;

  const s = view.summary;
  return (
    <section aria-label="Sales report">
      <h1>
        Sales report: {view.from} to {view.to}
      </h1>
      <p className="sub">
        {LABEL[view.status]} · {view.months} months
        {view.order_lines !== null && ` · ${count(view.order_lines)} order lines`}
      </p>
      <Progress view={view} />
      {view.error && <p className="error">{view.error}</p>}
      {problem && <p className="error">{problem}</p>}
      {s && (
        <>
          <p>
            {pkr(s.revenue)} from {count(s.orders)} orders and {count(s.units)} units
            {s.best_month && `. Best month: ${s.best_month}`}.
          </p>
          {s.by_month.length > 0 && <MonthBars months={s.by_month} />}
          <details>
            <summary className="muted">Top products and customers</summary>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Top</th>
                    <th scope="col">Name</th>
                    <th scope="col" className="num">Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {s.top_products.map((p) => (
                    <tr key={`p-${p.product}`}>
                      <td>Product</td>
                      <td>{p.product}</td>
                      <td className="num">{pkr(p.revenue)}</td>
                    </tr>
                  ))}
                  {s.top_customers.map((c) => (
                    <tr key={`c-${c.customer}`}>
                      <td>Customer</td>
                      <td>{c.customer}</td>
                      <td className="num">{pkr(c.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
      <p className="muted">{view.next_step}</p>
      {CANCELLABLE.includes(view.status) && (
        <div className="row">
          <button type="button" disabled={busy || !app} onClick={() => void cancel()}>
            {busy ? "Cancelling…" : "Cancel report"}
          </button>
        </div>
      )}
    </section>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<TaskStatus />);
