import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inventoryKpis, listProducts, listSuppliers, stockValueBySupplier } from "./inventory";
import { detailText, nextSteps, summaryLine } from "./po-tools";
import { approvalThreshold, getPurchaseOrder, listPurchaseOrders } from "./purchase-orders";
import { KpisOut, PoDetailOut, PoRef, PoSummaryOut, ProductOut, SupplierId, SupplierOut } from "./schemas";
import { DEFAULT_SETTINGS } from "./settings";
import { ROLES, type Tenant } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, recoverable } from "./tool-helpers";
import { newPoRef } from "./user-state";
import { widgetMeta } from "./widgets";

// The four screens (MCP Apps, step 9; generative UI, step 19). The model
// reads what the user asked and picks the screen; each tool's description
// says which requests it is for, and which tool to use instead when it isn't.
// The screens are fixed (book lesson 20.10): the server fills them with this
// company's data, and the model never writes HTML or chooses the figures.
//
//   "show me the stock" / "what's running low?"        → show_stock_table
//   "reorder what's low" / "make a purchase order"       → open_reorder_form
//   "show me PO-..." / "approve the rice order"          → show_purchase_order
//   "how is the stockroom doing?" / "inventory overview" → show_inventory_dashboard
//
// A client that doesn't render MCP Apps shows each tool's text, so every
// screen still answers in words. The buttons on a screen call the ordinary
// tools through the host (callServerTool), which checks the caller's token,
// company, role, write limit and confirmations exactly as for the model.

const pkr = (n: number) => `PKR ${Math.round(n).toLocaleString("en-US")}`;

/** Who is looking, so a screen shows only the buttons that will work for them. */
// What a screen knows about who is looking: the role, to show or hide the
// manager buttons. Never an id: the server decides each action again anyway.
const Viewer = z.object({ role: z.enum(ROLES), can_manage: z.boolean() });
const viewer = (t: Tenant) => ({ role: t.role, can_manage: t.role === "admin" || t.role === "manager" });

export function registerScreenTools(server: McpServer, data: TenantData, tenant: Tenant): void {
  registerAppTool(
    server,
    "show_stock_table",
    {
      title: "Show the stock table",
      description:
        "Show the company's stock as a table on screen: each product's units on hand, reorder point, units on order, unit cost, stock value and supplier, with the ones at or below their reorder point first and highlighted. " +
        "Use it for 'show me the stock', 'what's running low?' (set below_reorder_point) or 'what do we get from Indus Foods?' (supplier_id). " +
        "To order what is low, use open_reorder_form; for one product in words, get_product. Changes nothing.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(60).optional().describe("Part of a product's name or SKU."),
        below_reorder_point: z.boolean().default(false).describe("True to show only products at or below their reorder point."),
        supplier_id: SupplierId.optional().describe("Only products from this preferred supplier."),
      }),
      outputSchema: z.object({ products: z.array(ProductOut), total: z.number(), below_reorder_point: z.number(), stock_value: z.number(), viewer: Viewer }),
      annotations: { title: "Show the stock table", ...READ_ONLY },
      _meta: widgetMeta("stockTable"),
    },
    recoverable(tenant, "show_stock_table", async (args) => {
      const { products, total } = await data.run((q) => listProducts(q, tenant.orgId, { ...args, limit: 100, offset: 0 }));
      const below = products.filter((p) => p.below_reorder_point).length;
      const value = products.reduce((sum, p) => sum + p.stock_value, 0);
      const lines = products.slice(0, 25).map((p) => `- ${p.sku} ${p.name}: ${p.on_hand} on hand${p.below_reorder_point ? " (LOW)" : ""}, ${p.on_order} on order`);
      return {
        content: [
          {
            type: "text",
            text: `${total} product(s), ${below} at or below reorder point, stock value ${pkr(value)}${total > 100 ? " (the table shows the first 100)" : ""}.\n${lines.join("\n")}`,
          },
        ],
        structuredContent: { products, total, below_reorder_point: below, stock_value: value, viewer: viewer(tenant) },
      };
    }),
  );

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Show a reorder form on screen: the products at or below their reorder point with suggested quantities (each product's reorder quantity), grouped by preferred supplier, for the user to adjust and submit as a purchase order. " +
        "Use it for 'reorder what's running low', 'make a purchase order' or 'order more rice from Indus Foods' (supplier_id). The form submits through create_purchase_order, so the approval threshold and confirmation apply. " +
        "For an order the user dictates over several messages, use add_to_po_draft instead. Changes nothing by itself.",
      inputSchema: z.object({ supplier_id: SupplierId.optional().describe("Start the form on this supplier.") }),
      outputSchema: z.object({
        po_ref: z.string().describe("A fresh reference the form submits with, so a double click can't create two orders."),
        approval_threshold: z.number(),
        suppliers: z.array(SupplierOut),
        suggestions: z.array(ProductOut.extend({ suggested_qty: z.number() })),
        products: z.array(ProductOut),
        supplier_id: z.number().nullable(),
        viewer: Viewer,
      }),
      annotations: { title: "Open the reorder form", ...READ_ONLY },
      _meta: widgetMeta("reorderForm"),
    },
    recoverable(tenant, "open_reorder_form", async ({ supplier_id }) => {
      const form = await data.run(async (q) => {
        const suppliers = (await listSuppliers(q, tenant.orgId, { limit: 100, offset: 0 })).suppliers;
        const products = (await listProducts(q, tenant.orgId, { limit: 100, offset: 0 })).products;
        const threshold = await approvalThreshold(q, tenant.orgId, DEFAULT_SETTINGS.approval_threshold);
        return { suppliers, products, threshold };
      });
      // Suggest the reorder quantity for low products not already on order.
      const suggestions = form.products
        .filter((p) => p.below_reorder_point && p.on_hand + p.on_order <= p.reorder_point)
        .filter((p) => supplier_id === undefined || p.supplier_id === supplier_id)
        .map((p) => ({ ...p, suggested_qty: p.reorder_qty }));
      const chosen = supplier_id ?? suggestions[0]?.supplier_id ?? null;
      const text = suggestions.length
        ? `Reorder suggestions (approval needed at ${pkr(form.threshold)} or more):\n${suggestions.map((p) => `- ${p.sku} ${p.name}: order ${p.suggested_qty} from ${p.supplier ?? "no supplier"} (${p.on_hand} on hand, ${p.on_order} on order)`).join("\n")}`
        : "Nothing is below its reorder point without an order already on the way. The form is open for any other order.";
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          po_ref: newPoRef(),
          approval_threshold: form.threshold,
          suppliers: form.suppliers,
          suggestions,
          products: form.products,
          supplier_id: chosen,
          viewer: viewer(tenant),
        },
      };
    }),
  );

  registerAppTool(
    server,
    "show_purchase_order",
    {
      title: "Show a purchase order",
      description:
        "Show one purchase order as a card on screen: supplier and contact, lines, total, status, expected date, days late and its history, with buttons for what the user may do next (approve, reject, mark sent, confirm delivery). " +
        "Use it for 'show me PO-...', 'the rice order' (find its reference with list_purchase_orders first) or when the user wants to approve or receive an order. Changes nothing by itself.",
      inputSchema: z.object({ po_ref: PoRef }),
      outputSchema: z.object({ order: PoDetailOut, next_steps: z.array(z.string()), viewer: Viewer }),
      annotations: { title: "Show a purchase order", ...READ_ONLY },
      _meta: widgetMeta("purchaseOrder"),
    },
    recoverable(tenant, "show_purchase_order", async ({ po_ref }) => {
      const order = await data.run((q) => getPurchaseOrder(q, tenant.orgId, po_ref));
      return {
        content: [{ type: "text", text: detailText(order) }],
        structuredContent: { order, next_steps: nextSteps(order, tenant), viewer: viewer(tenant) },
      };
    }),
  );

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Show the inventory dashboard on screen: KPI cards (stock value, products at or below reorder point, open purchase order value, orders waiting for approval, overdue deliveries, stock turns), " +
        "a chart of stock value by supplier, the products to reorder and the orders that need attention. " +
        "Use it for 'how is the stockroom doing?', 'inventory overview' or a weekly review. For the stock list use show_stock_table; for one order, show_purchase_order. Money is PKR. Changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        kpis: KpisOut,
        by_supplier: z.array(z.object({ supplier: z.string(), value: z.number() })),
        to_reorder: z.array(ProductOut),
        needs_attention: z.array(PoSummaryOut),
        viewer: Viewer,
      }),
      annotations: { title: "Show the inventory dashboard", ...READ_ONLY },
      _meta: widgetMeta("inventoryDashboard"),
    },
    recoverable(tenant, "show_inventory_dashboard", async () => {
      // One transaction, so every figure on the screen is from the same moment.
      const board = await data.run(async (q) => {
        const kpis = await inventoryKpis(q, tenant.orgId);
        const bySupplier = await stockValueBySupplier(q, tenant.orgId);
        const toReorder = (await listProducts(q, tenant.orgId, { below_reorder_point: true, limit: 10, offset: 0 })).products;
        const attention = [
          ...(await listPurchaseOrders(q, tenant.orgId, { status: "overdue", limit: 10, offset: 0 })).orders,
          ...(await listPurchaseOrders(q, tenant.orgId, { status: "pending_approval", limit: 10, offset: 0 })).orders,
        ].slice(0, 10);
        return { kpis, bySupplier, toReorder, attention };
      });
      const k = board.kpis;
      const text = [
        `Stock value ${pkr(k.stock_value)} across ${k.products} product(s); ${k.below_reorder_point} at or below reorder point.`,
        `Open purchase orders: ${k.open_pos} worth ${pkr(k.open_po_value)}; ${k.pending_approval} waiting for approval; ${k.overdue_deliveries} overdue.`,
        `Stock turns (last 30 days, annualised): ${k.stock_turns ?? "n/a"}.`,
        board.attention.length ? `Needs attention:\n${board.attention.map(summaryLine).join("\n")}` : "No orders need attention.",
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { kpis: k, by_supplier: board.bySupplier, to_reorder: board.toReorder, needs_attention: board.attention, viewer: viewer(tenant) },
      };
    }),
  );
}
