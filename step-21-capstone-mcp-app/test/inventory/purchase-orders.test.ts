import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ToolResult, callTool, callToolOnce, orgOf, resetWriteLimit, rpc, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";

// Purchase orders end to end through /mcp with real tokens, in one seeded
// company (the Chenab sample: threshold PKR 50,000, rice at PKR 1,850 a bag):
//   - below the threshold an order is approved at once; at or over it the
//     user confirms (type ORDER) and a manager approves;
//   - a manager can't approve their own order; the admin may (self-approved);
//   - a delivery adds stock once, however often it is confirmed;
//   - the PO draft (Durable Object) builds an order over several calls;
//   - the approval Workflow expires an order nobody approves, as a service.

type Order = {
  po_ref: string;
  status: string;
  total: number;
  approved_by: string | null;
  self_approved: boolean;
  closed_reason: string | null;
  notes: string | null;
  expected_at: string | null;
};
type Confirmation = { status: string; confirm_text_required?: string; token?: string };

let admin = "";
let manager = "";
let manager2 = "";
let staff = "";
let org = "";
let indus = 0; // Indus Foods Wholesale, the preferred supplier of rice, atta and tea.

const orderOf = (r: ToolResult) => r.structuredContent?.order as Order;
const confirmationOf = (r: ToolResult) => r.structuredContent?.confirmation as Confirmation | undefined;
const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");
const userIdOf = async (token: string) => ((await callTool(token, "whoami")).structuredContent as { userId: string }).userId;

async function onHand(sku: string): Promise<number> {
  const [row] = await sql<{ on_hand: number }>(
    "SELECT s.on_hand FROM stock_levels s JOIN products p USING (org_id, product_id) WHERE p.org_id = $1 AND p.sku = $2",
    [org, sku],
    { org },
  );
  return Number(row?.on_hand ?? 0);
}

async function orderCount(): Promise<number> {
  const [row] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [org], { org });
  return row?.n ?? 0;
}

/** Polls the order's status in Neon until it is one of `statuses`. */
async function waitForStatus(poRef: string, statuses: string[], timeoutMs = 60_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const [row] = await sql<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_ref = $2", [org, poRef], { org });
    if (row && statuses.includes(row.status)) return row.status;
    if (Date.now() > end) throw new Error(`${poRef} is still ${row?.status ?? "missing"}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

beforeAll(async () => {
  admin = await connectAs("po.admin@example.com");
  org = await orgOf(admin);
  await seedCompany(org, "chenab");
  manager = await connectAsMemberOf(org, "po.manager@example.com", "manager");
  manager2 = await connectAsMemberOf(org, "po.manager2@example.com", "manager");
  staff = await connectAsMemberOf(org, "po.staff@example.com", "staff");
  const [s] = await sql<{ supplier_id: string }>("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND name = 'Indus Foods Wholesale'", [org], { org });
  indus = Number(s?.supplier_id);
}, 240_000);

beforeEach(async () => {
  for (const token of [admin, manager, manager2, staff]) await resetWriteLimit(token);
});

describe("the threshold decides who must agree", () => {
  it("approves an order below the threshold at once, without asking", async () => {
    const r = await callToolOnce(staff, "create_purchase_order", { supplier_id: indus, lines: [{ sku: "CHN-TEA-950G", qty: 2 }] });
    expect(r.isError ?? false, text(r)).toBe(false);
    expect(confirmationOf(r)).toBeUndefined();
    expect(orderOf(r)).toMatchObject({ status: "approved", approved_by: "auto", total: 3300 });
  });

  it("asks the user to type ORDER at the threshold, and saves nothing until they do", async () => {
    const before = await orderCount();
    const args = { supplier_id: indus, lines: [{ sku: "CHN-RICE-5KG", qty: 30 }] }; // 30 × 1,850 = 55,500
    const first = await callToolOnce(staff, "create_purchase_order", args);
    expect(confirmationOf(first)).toMatchObject({ status: "needs_confirmation", confirm_text_required: "ORDER" });
    expect(text(first)).toContain("55,500");
    expect(await orderCount()).toBe(before);

    const wrong = await callToolOnce(staff, "create_purchase_order", { ...args, confirmation_token: confirmationOf(first)?.token, confirm_text: "yes" });
    expect(wrong.isError).toBe(true);
    expect(await orderCount()).toBe(before);

    const done = await callToolOnce(staff, "create_purchase_order", { ...args, confirmation_token: confirmationOf(first)?.token, confirm_text: "order" });
    expect(done.isError ?? false, text(done)).toBe(false);
    expect(orderOf(done)).toMatchObject({ status: "pending_approval", approved_by: null, total: 55500 });
  });

  it("asks with a form when the client supports elicitation", async () => {
    const reply = await rpc(
      staff,
      "tools/call",
      { name: "create_purchase_order", arguments: { supplier_id: indus, lines: [{ sku: "CHN-RICE-5KG", qty: 40 }] } },
      "create_purchase_order",
      {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "vitest-forms", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
      },
    );
    const result = reply.result as { resultType: string; inputRequests: Record<string, { params: { message: string } }> };
    expect(result.resultType).toBe("input_required");
    expect(result.inputRequests.confirm?.params.message).toContain("ORDER");
  });

  it("follows the company's own threshold once the admin changes it", async () => {
    const refused = await callTool(manager, "update_company_settings", { approval_threshold: 1000 });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Forbidden");

    expect((await callTool(admin, "update_company_settings", { approval_threshold: 1000 })).isError ?? false).toBe(false);
    try {
      const r = await callToolOnce(staff, "create_purchase_order", { supplier_id: indus, lines: [{ sku: "CHN-TEA-950G", qty: 1 }] }); // 1,650
      expect(confirmationOf(r)?.status).toBe("needs_confirmation");
    } finally {
      await callTool(admin, "update_company_settings", { approval_threshold: 50000 });
    }
  });

  it("returns the saved order on a retry with the same po_ref, and never creates it twice", async () => {
    const args = { po_ref: "PO-RETRY001", supplier_id: indus, lines: [{ sku: "CHN-TEA-950G", qty: 1 }] };
    const first = await callTool(staff, "create_purchase_order", args);
    const before = await orderCount();
    const again = await callTool(staff, "create_purchase_order", args);
    expect(again.isError ?? false).toBe(false);
    expect(orderOf(again).po_ref).toBe(orderOf(first).po_ref);
    expect(text(again)).toContain("already saved");
    expect(await orderCount()).toBe(before);
    // Someone else can't take over that reference.
    const taken = await callTool(manager, "create_purchase_order", args);
    expect(taken.isError).toBe(true);
    expect(text(taken)).toContain("already used by another order");
  });
});

describe("approval rules", () => {
  /** An order over the threshold, made and confirmed by `who`. */
  async function bigOrder(who: string): Promise<string> {
    const r = await callTool(who, "create_purchase_order", { supplier_id: indus, lines: [{ sku: "CHN-ATTA-10KG", qty: 40 }] }); // 58,000
    expect(r.isError ?? false, text(r)).toBe(false);
    expect(orderOf(r).status).toBe("pending_approval");
    return orderOf(r).po_ref;
  }

  it("refuses staff, with a reason they can pass on", async () => {
    const ref = await bigOrder(staff);
    const r = await callTool(staff, "approve_purchase_order", { po_ref: ref });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('your role in this company is "staff"');
    expect(await waitForStatus(ref, ["pending_approval"])).toBe("pending_approval");
  });

  it("refuses a manager approving their own order, and lets another manager approve it", async () => {
    const ref = await bigOrder(manager);
    const own = await callTool(manager, "approve_purchase_order", { po_ref: ref });
    expect(own.isError).toBe(true);
    expect(text(own)).toContain("another manager or the company admin must approve it");

    const other = await callTool(manager2, "approve_purchase_order", { po_ref: ref });
    expect(other.isError ?? false, text(other)).toBe(false);
    expect(orderOf(other)).toMatchObject({ status: "approved", approved_by: await userIdOf(manager2), self_approved: false });
  });

  it("lets the admin approve their own order, recorded as self-approved", async () => {
    const ref = await bigOrder(admin);
    const r = await callTool(admin, "approve_purchase_order", { po_ref: ref });
    expect(r.isError ?? false, text(r)).toBe(false);
    expect(orderOf(r).self_approved).toBe(true);
    const [history] = await sql<{ event: string }>(
      "SELECT h.event FROM purchase_order_history h JOIN purchase_orders o USING (org_id, po_id) WHERE o.org_id = $1 AND o.po_ref = $2 ORDER BY h.at DESC LIMIT 1",
      [org, ref],
      { org },
    );
    expect(history?.event).toBe("self_approved");
  });

  it("rejects with a reason, and a rejected order can't be approved", async () => {
    const ref = await bigOrder(staff);
    const r = await callTool(manager, "reject_purchase_order", { po_ref: ref, reason: "Order from the cheaper supplier" });
    expect(orderOf(r)).toMatchObject({ status: "rejected", closed_reason: "Order from the cheaper supplier" });
    const late = await callTool(manager2, "approve_purchase_order", { po_ref: ref });
    expect(late.isError).toBe(true);
    expect(text(late)).toContain("is rejected");
  });

  it("cancels only after the user types the order's reference", async () => {
    const ref = await bigOrder(staff);
    const first = await callToolOnce(staff, "cancel_purchase_order", { po_ref: ref, reason: "Duplicate" });
    expect(confirmationOf(first)).toMatchObject({ status: "needs_confirmation", confirm_text_required: ref });
    expect(await waitForStatus(ref, ["pending_approval"])).toBe("pending_approval");
    const done = await callToolOnce(staff, "cancel_purchase_order", { po_ref: ref, reason: "Duplicate", confirmation_token: confirmationOf(first)?.token, confirm_text: ref });
    expect(orderOf(done).status).toBe("cancelled");
  });
});

describe("a delivery adds stock exactly once", () => {
  it("sent, then received twice: the stock goes up once, and movements still add up to stock", async () => {
    const before = await onHand("CHN-TEA-950G");
    const created = await callTool(staff, "create_purchase_order", { supplier_id: indus, lines: [{ sku: "CHN-TEA-950G", qty: 6 }] });
    const ref = orderOf(created).po_ref;

    const early = await callTool(staff, "confirm_delivery", { po_ref: ref });
    expect(early.isError).toBe(true); // not sent yet

    const sent = await callTool(manager, "mark_purchase_order_sent", { po_ref: ref });
    expect(orderOf(sent).status).toBe("sent");
    expect(orderOf(sent).expected_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    expect(orderOf(await callTool(staff, "confirm_delivery", { po_ref: ref })).status).toBe("received");
    const again = await callTool(staff, "confirm_delivery", { po_ref: ref });
    expect(again.isError ?? false).toBe(false);
    expect(text(again)).toContain("already received");
    expect(await onHand("CHN-TEA-950G")).toBe(before + 6);

    // The ledger and the balance agree for every product in the company.
    const off = await sql<{ sku: string }>(
      `SELECT p.sku FROM products p JOIN stock_levels s USING (org_id, product_id)
       LEFT JOIN (SELECT org_id, product_id, sum(qty_delta)::int AS total FROM stock_movements GROUP BY org_id, product_id) m USING (org_id, product_id)
       WHERE p.org_id = $1 AND s.on_hand <> coalesce(m.total, 0)`,
      [org],
      { org },
    );
    expect(off).toEqual([]);
  });

  it("refuses a sale that would take stock below zero, and records nothing", async () => {
    const before = await onHand("CHN-GHEE-1KG");
    const r = await callTool(staff, "record_stock_movement", { sku: "CHN-GHEE-1KG", kind: "sale", qty: before + 1 });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("below zero");
    expect(await onHand("CHN-GHEE-1KG")).toBe(before);
  });
});

describe("the PO draft (Durable Object) through /mcp", () => {
  it("builds an order over several calls, submits it once, then is empty", async () => {
    expect((await callTool(staff, "view_po_draft")).structuredContent?.draft).toBeNull();
    await callTool(staff, "add_to_po_draft", { supplier_id: indus });
    await callTool(staff, "add_to_po_draft", { lines: [{ sku: "CHN-DAL-1KG", qty: 5 }] });
    const added = await callTool(staff, "add_to_po_draft", { lines: [{ sku: "chn-dal-1kg", qty: 3 }], notes: "Deliver on Tuesday" });
    const draft = added.structuredContent?.draft as { lines: { sku: string; qty: number }[]; po_ref: string };
    expect(draft.lines).toEqual([expect.objectContaining({ sku: "CHN-DAL-1KG", qty: 8 })]);

    const submitted = await callTool(staff, "submit_po_draft");
    expect(submitted.isError ?? false, text(submitted)).toBe(false);
    expect(orderOf(submitted)).toMatchObject({ po_ref: draft.po_ref, status: "approved", total: 8 * 330, notes: "Deliver on Tuesday" });
    expect((await callTool(staff, "view_po_draft")).structuredContent?.draft).toBeNull();
    const again = await callTool(staff, "submit_po_draft");
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("no draft");
  });

  it("keeps one draft per person: a colleague's draft is not mine", async () => {
    await callTool(staff, "add_to_po_draft", { supplier_id: indus, lines: [{ sku: "CHN-RICE-5KG", qty: 1 }] });
    expect((await callTool(manager, "view_po_draft")).structuredContent?.draft).toBeNull();
    await callTool(staff, "clear_po_draft");
    expect((await callTool(staff, "view_po_draft")).structuredContent?.draft).toBeNull();
  });
});

describe("the approval Workflow", () => {
  it("expires an order nobody approves, as its own service identity", async () => {
    const introspector = await introspectWorkflow(env.PO_APPROVALS);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for approval" });
      });
      const created = await callTool(staff, "create_purchase_order", { supplier_id: indus, lines: [{ sku: "CHN-RICE-5KG", qty: 50 }] });
      const ref = orderOf(created).po_ref;
      expect(await waitForStatus(ref, ["cancelled", "approved"])).toBe("cancelled");
      const detail = orderOf(await callTool(staff, "get_purchase_order", { po_ref: ref }));
      expect(detail.closed_reason).toContain("not approved within 7 days");
      const audit = await sql<{ actor_type: string; actor_id: string }>(
        "SELECT actor_type, actor_id FROM audit_log WHERE org_id = $1 AND action = 'purchase_order.expire'",
        [org],
        { org },
      );
      expect(audit).toContainEqual({ actor_type: "service", actor_id: "po-workflow" });
      // A late approval finds it closed.
      const late = await callTool(manager, "approve_purchase_order", { po_ref: ref });
      expect(late.isError).toBe(true);
    } finally {
      await introspector.dispose();
    }
  });

  it("follows an approved order to its delivery, and ends there", async () => {
    const introspector = await introspectWorkflow(env.PO_APPROVALS);
    try {
      const created = await callTool(staff, "create_purchase_order", { supplier_id: indus, lines: [{ sku: "CHN-RICE-5KG", qty: 2 }] });
      const ref = orderOf(created).po_ref;
      await callTool(manager, "mark_purchase_order_sent", { po_ref: ref });
      await callTool(staff, "confirm_delivery", { po_ref: ref });
      const [instance] = await introspector.get();
      expect(instance).toBeDefined();
      await instance!.waitForStatus("complete");
      expect(await waitForStatus(ref, ["received"])).toBe("received");
    } finally {
      await introspector.dispose();
    }
  });
});
