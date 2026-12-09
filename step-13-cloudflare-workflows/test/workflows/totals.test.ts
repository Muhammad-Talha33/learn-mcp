import { describe, expect, it } from "vitest";
import { viewOf } from "../../src/report-tools";
import { lostRight } from "../../src/report-workflow";
import { type ReportLine, type ReportRow, ReportParamsSchema, computeTotals, newReportId } from "../../src/reports";

// The pure parts of the report Workflow: no database, no Workflow engine.

const line = (o: string, m: number, p: string, c: string, q: number, v: number): ReportLine => ({ o, m, p, c, q, v });

describe("computeTotals", () => {
  const lines = [
    line("A-1", 1, "Tea", "Shop One", 2, 10_050),
    line("A-1", 1, "Rice", "Shop One", 1, 20_000),
    line("A-2", 3, "Tea", "Shop Two", 4, 20_100),
    line("A-3", 12, "Salt", "Shop Two", 1, 999),
  ];

  it("totals by month, product and customer, in rupees, counting each order once", () => {
    const t = computeTotals(2026, lines);
    expect(t).toMatchObject({ year: 2026, revenue: 511.49, orders: 3, units: 8, products: 3, customers: 2 });
    expect(t.by_month).toHaveLength(12);
    expect(t.by_month[0]).toEqual({ month: "2026-01", revenue: 300.5, orders: 1 });
    expect(t.by_month[1]).toEqual({ month: "2026-02", revenue: 0, orders: 0 });
    expect(t.by_month[11]).toEqual({ month: "2026-12", revenue: 9.99, orders: 1 });
    expect(t.by_product.map((p) => p.product)).toEqual(["Tea", "Rice", "Salt"]);
    expect(t.by_customer).toEqual([
      { customer: "Shop One", revenue: 300.5, orders: 1 },
      { customer: "Shop Two", revenue: 210.99, orders: 2 },
    ]);
  });

  it("gives exactly the same report every time, whatever order the lines arrive in (a retry or a replay)", () => {
    expect(computeTotals(2026, [...lines].reverse())).toEqual(computeTotals(2026, lines));
    // Ties are broken by name, so the order is fixed too.
    const tie = computeTotals(2026, [line("B-1", 5, "Zinc", "Z", 1, 100), line("B-2", 5, "Alum", "A", 1, 100)]);
    expect(tie.by_product.map((p) => p.product)).toEqual(["Alum", "Zinc"]);
  });

  it("keeps only the top 10 products and customers, but counts them all", () => {
    const many = Array.from({ length: 15 }, (_, i) => line(`C-${i}`, 6, `P${String(i).padStart(2, "0")}`, `C${i}`, 1, (i + 1) * 100));
    const t = computeTotals(2026, many);
    expect(t.by_product).toHaveLength(10);
    expect(t.products).toBe(15);
    expect(t.by_product[0]?.product).toBe("P14");
  });
});

describe("the run's params and ids", () => {
  it("accept only the envelope and a year, nothing else", () => {
    const envelope = { orgId: "org-1", userId: "user-1", requestId: "req-1" };
    expect(ReportParamsSchema.safeParse({ v: 1, envelope, year: 2026 }).success).toBe(true);
    expect(ReportParamsSchema.safeParse({ v: 1, envelope, year: 2026, orgId: "org-2" }).success).toBe(false);
    expect(ReportParamsSchema.safeParse({ v: 1, envelope: { ...envelope, orgId: "" }, year: 2026 }).success).toBe(false);
    expect(ReportParamsSchema.safeParse({ v: 2, envelope, year: 2026 }).success).toBe(false);
  });

  it("makes report ids that are valid Workflow instance ids and hard to guess", () => {
    const ids = new Set(Array.from({ length: 200 }, newReportId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^RPT-[A-Z0-9]{8}$/);
  });
});

describe("lostRight", () => {
  const route = { orgId: "org-1", tier: "shared" as const, database: null };
  it("lets a member start and an admin approve, and says why anyone else is refused", () => {
    expect(lostRight({ route, role: "member" }, "starter")).toBeNull();
    expect(lostRight({ route, role: null }, "starter")).toContain("no longer a member");
    expect(lostRight({ route, role: "admin" }, "approver")).toBeNull();
    expect(lostRight({ route, role: "member" }, "approver")).toContain('their role is now "member"');
    expect(lostRight({ route, role: null }, "approver")).toContain("no longer a member");
  });
});

describe("viewOf", () => {
  const row: ReportRow = {
    report_id: "RPT-AAAAAAAA",
    year: 2026,
    started_by: "user-1",
    status: "running",
    current_step: "read orders page 2",
    stop_reason: null,
    totals: null,
    approved_by: null,
    started_at: "2026-12-09T10:00:00Z",
    finished_at: null,
  };

  it("shows a run whose instance failed as failed, with what to do next", () => {
    const view = viewOf(row, "The report failed after several tries (a server problem).");
    expect(view).toMatchObject({ status: "failed", current_step: "read orders page 2", summary: null });
    expect(view.error).toContain("failed after several tries");
    expect(view.next_step).toContain("start_sales_report");
  });

  it("summarises a saved report briefly: the best month and the top three only", () => {
    const totals = computeTotals(
      2026,
      Array.from({ length: 6 }, (_, i) => line(`D-${i}`, i + 1, `P${i}`, `C${i}`, 1, (i + 1) * 1000)),
    );
    const view = viewOf({ ...row, status: "awaiting_approval", current_step: "wait for approval", totals }, null);
    expect(view.summary?.best_month).toBe("2026-06");
    expect(view.summary?.top_products).toHaveLength(3);
    expect(view.summary?.top_customers).toHaveLength(3);
    expect(view.next_step).toContain("approve_report");
  });
});
