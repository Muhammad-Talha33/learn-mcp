import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ToolResult, callTool, callToolOnce, failure, orgOf, plantCompany, resetWriteLimit, rpc, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";

// Tenant isolation for Stockroom Inventory. Two companies, each with a small
// planted inventory named after a marker (test/mcp.ts plantCompany):
//   Zebra  - its admin and a manager
//   Yak    - its admin
// Every id one company holds (a supplier id, a SKU, a PO reference) is tried
// from the other, through every tool that takes one. Each must answer "not
// found", exactly as for an id that doesn't exist, and change nothing. Then
// every read tool's whole answer is searched for the other company's marker.

type Planted = { supplierId: number; sku: string; poRef: string };

let zebra = "";
let zebraManager = "";
let yak = "";
let zebraOrg = "";
let yakOrg = "";
let zebraIds: Planted;
let yakIds: Planted;

const text = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

/** Every row a company has, counted, so a test can show nothing changed. */
async function fingerprint(org: string): Promise<string> {
  const rows = await sql<Record<string, unknown>>(
    `SELECT
       (SELECT count(*) FROM suppliers WHERE org_id = $1) AS suppliers,
       (SELECT string_agg(name || coalesce(notes, '') || coalesce(lead_time_days::text, ''), '|' ORDER BY supplier_id) FROM suppliers WHERE org_id = $1) AS supplier_rows,
       (SELECT string_agg(sku || name || reorder_point || coalesce(archived_at::text, ''), '|' ORDER BY product_id) FROM products WHERE org_id = $1) AS products,
       (SELECT string_agg(on_hand::text, '|' ORDER BY product_id) FROM stock_levels WHERE org_id = $1) AS stock,
       (SELECT count(*) FROM stock_movements WHERE org_id = $1) AS movements,
       (SELECT string_agg(po_ref || status, '|' ORDER BY po_id) FROM purchase_orders WHERE org_id = $1) AS orders,
       (SELECT count(*) FROM purchase_order_history WHERE org_id = $1) AS history`,
    [org],
    { org },
  );
  return JSON.stringify(rows[0]);
}

beforeAll(async () => {
  zebra = await connectAs("zebra.admin@example.com");
  zebraOrg = await orgOf(zebra);
  zebraManager = await connectAsMemberOf(zebraOrg, "zebra.manager@example.com", "manager");
  yak = await connectAs("yak.admin@example.com");
  yakOrg = await orgOf(yak);
  zebraIds = await plantCompany(zebraOrg, "Zebra");
  yakIds = await plantCompany(yakOrg, "Yak");
}, 180_000);

beforeEach(async () => {
  for (const token of [zebra, zebraManager, yak]) await resetWriteLimit(token);
});

describe("another company's ids are 'not found'", () => {
  // Each call names one of Yak's rows; Zebra's admin (who can do everything
  // in Zebra) makes it. The same call with a made-up id gives the same kind of answer.
  const calls = (ids: Planted): [string, Record<string, unknown>][] => [
    ["get_supplier", { supplier_id: ids.supplierId }],
    ["update_supplier", { supplier_id: ids.supplierId, notes: "taken over" }],
    ["list_purchase_orders", { supplier_id: ids.supplierId }],
    ["get_product", { sku: ids.sku }],
    ["update_product", { sku: ids.sku, reorder_point: 1 }],
    ["archive_product", { sku: ids.sku }],
    ["record_stock_movement", { sku: ids.sku, kind: "count", qty: 0 }],
    ["list_stock_movements", { sku: ids.sku }],
    ["get_purchase_order", { po_ref: ids.poRef }],
    ["get_purchase_order_status", { po_ref: ids.poRef }],
    ["show_purchase_order", { po_ref: ids.poRef }],
    ["approve_purchase_order", { po_ref: ids.poRef }],
    ["reject_purchase_order", { po_ref: ids.poRef, reason: "taken over" }],
    ["mark_purchase_order_sent", { po_ref: ids.poRef }],
    ["confirm_delivery", { po_ref: ids.poRef }],
    ["cancel_purchase_order", { po_ref: ids.poRef, reason: "taken over" }],
    ["create_purchase_order", { supplier_id: ids.supplierId, lines: [{ sku: "ZEBRAX-1", qty: 1 }] }],
    ["create_purchase_order", { supplier_id: zebraIds.supplierId, lines: [{ sku: ids.sku, qty: 1 }] }],
    ["add_to_po_draft", { supplier_id: ids.supplierId }],
    ["add_to_po_draft", { lines: [{ sku: ids.sku, qty: 1 }] }],
    ["open_reorder_form", { supplier_id: ids.supplierId }],
    ["show_stock_table", { supplier_id: ids.supplierId }],
  ];

  it("refuses every one of them, says not found, and leaves Yak's data unchanged", async () => {
    const before = await fingerprint(yakOrg);
    for (const [name, args] of calls(yakIds)) {
      const r = await callToolOnce(zebra, name, args);
      const shown = JSON.stringify(r);
      if (["list_purchase_orders", "list_stock_movements", "show_stock_table", "open_reorder_form"].includes(name)) {
        // A filter on someone else's id simply matches nothing in your company.
        expect(r.isError ?? false, `${name}: ${text(r)}`).toBe(false);
      } else {
        expect(r.isError, `${name}: ${text(r)}`).toBe(true);
        expect(text(r), name).toMatch(/not found|No product with SKU/);
      }
      expect(shown, name).not.toContain("Yak");
      expect(shown, name).not.toContain(yakOrg);
      await resetWriteLimit(zebra);
    }
    expect(await fingerprint(yakOrg)).toBe(before);
  });

  it("answers another company's id exactly as one that doesn't exist", async () => {
    const theirs = await callTool(zebra, "get_supplier", { supplier_id: yakIds.supplierId });
    const none = await callTool(zebra, "get_supplier", { supplier_id: 999_999_999 });
    expect(text(theirs).replace(String(yakIds.supplierId), "N")).toBe(text(none).replace("999999999", "N"));

    const theirOrder = await callTool(zebra, "get_purchase_order", { po_ref: yakIds.poRef });
    const noOrder = await callTool(zebra, "get_purchase_order", { po_ref: "PO-NOSUCH00" });
    expect(text(theirOrder).replace(yakIds.poRef, "X")).toBe(text(noOrder).replace("PO-NOSUCH00", "X"));
  });

  it("works the other way round too, and for a manager", async () => {
    for (const [token, ids] of [
      [yak, zebraIds],
      [zebraManager, yakIds],
    ] as const) {
      for (const [name, args] of [
        ["get_supplier", { supplier_id: ids.supplierId }],
        ["get_product", { sku: ids.sku }],
        ["approve_purchase_order", { po_ref: ids.poRef }],
      ] as const) {
        const r = await callTool(token, name, args);
        expect(r.isError, name).toBe(true);
      }
    }
  });
});

describe("no read shows another company's rows", () => {
  const READS: [string, Record<string, unknown>][] = [
    ["whoami", {}],
    ["list_company_members", {}],
    ["get_company_settings", {}],
    ["list_audit_log", { limit: 100 }],
    ["list_products", {}],
    ["list_suppliers", {}],
    ["list_stock_movements", { days: 365 }],
    ["list_purchase_orders", {}],
    ["view_po_draft", {}],
    ["show_stock_table", {}],
    ["open_reorder_form", {}],
    ["show_inventory_dashboard", {}],
  ];

  it.each(READS)("%s for Zebra never names Yak, and the other way round", async (name, args) => {
    const forZebra = JSON.stringify(await callTool(zebra, name, args));
    const forYak = JSON.stringify(await callTool(yak, name, args));
    expect(forZebra).not.toMatch(/yak/i);
    expect(forZebra).not.toContain(yakOrg);
    expect(forYak).not.toMatch(/zebra/i);
    expect(forYak).not.toContain(zebraOrg);
  });

  it("shows each company its own planted rows (the search above would find a leak)", async () => {
    expect(JSON.stringify(await callTool(zebra, "list_suppliers"))).toContain("Zebra Wholesale");
    expect(JSON.stringify(await callTool(zebra, "list_purchase_orders"))).toContain(zebraIds.poRef);
    expect((await callTool(zebra, "get_company_settings")).structuredContent).toMatchObject({ approval_threshold: 42420 });
  });

  it("lists every tool without one that takes a company or user", async () => {
    const { tools } = (await rpc(zebra, "tools/list", {})).result as { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] };
    for (const tool of tools) {
      for (const key of Object.keys(tool.inputSchema.properties ?? {})) expect(key, tool.name).not.toMatch(/^(org|organization|tenant|company|user)(_?id)?$/i);
    }
  });
});

describe("the database itself refuses a crossing", () => {
  it("hides Yak's rows from a transaction set to Zebra, even with a direct query", async () => {
    for (const table of ["suppliers", "products", "stock_levels", "stock_movements", "purchase_orders", "purchase_order_lines", "purchase_order_history", "company_settings", "audit_log"]) {
      const rows = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [yakOrg], { org: zebraOrg, as: "connector" });
      expect(rows[0]?.n, table).toBe(0);
    }
  });

  it("refuses to write a row into Yak while set to Zebra", async () => {
    const code = await failure(
      "INSERT INTO suppliers (org_id, name) VALUES ($1, 'Smuggled')",
      [yakOrg],
      { org: zebraOrg, as: "connector" },
    );
    expect(code).toBe("42501");
  });
});
