import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Confirm, confirmationInputs, withConfirmation } from "./confirm";
import { Rejected } from "./db";
import {
  applyMovement,
  archiveProduct,
  createProduct,
  listMovements,
  listProducts,
  productBySku,
  updateProduct,
} from "./inventory";
import { MovementOut, Note, Paging, ProductOut, Sku, SupplierId, nextOffset } from "./schemas";
import { type Tenant, canManage } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, managersOnly, recoverable } from "./tool-helpers";
import type { WriteLimit } from "./write-limit";

// Products and stock: what everyone in the company reads, the stock
// movements staff record, and the product changes only managers make.
//
// For a screen rather than an answer in words, the model uses the screen
// tools in src/screen-tools.ts (show_stock_table and the others); these
// tools answer in text and structured data.

const fmt = (n: number) => n.toLocaleString("en-US");
const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

function productLine(p: z.infer<typeof ProductOut>): string {
  const flag = p.below_reorder_point ? " (at or below reorder point)" : "";
  return `- ${p.sku} ${p.name}: ${fmt(p.on_hand)} ${p.unit} on hand${flag}, reorder at ${fmt(p.reorder_point)}, ${fmt(p.on_order)} on order, ${pkr(p.unit_cost)} each, supplier ${p.supplier ?? "none"}${p.archived ? ", archived" : ""}`;
}

export function registerInventoryTools(server: McpServer, data: TenantData, tenant: Tenant, limited: WriteLimit, confirm: Confirm): void {
  server.registerTool(
    "list_products",
    {
      title: "List products and stock",
      description:
        "List the company's products with their stock: units on hand, reorder point and quantity, units on order, unit cost, stock value and preferred supplier. " +
        "Use it to answer questions in words, such as 'how much rice do we have?' or 'what is running low?' (set below_reorder_point). " +
        "To show stock as a table on screen, use show_stock_table instead. Products at or below their reorder point come first. Changes nothing.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(60).optional().describe("Part of a product's name or SKU, such as rice or CHN-OIL."),
        below_reorder_point: z.boolean().default(false).describe("True to list only products at or below their reorder point."),
        supplier_id: SupplierId.optional().describe("Only products whose preferred supplier is this one."),
        include_archived: z.boolean().default(false).describe("True to include archived products."),
        ...Paging,
      }),
      outputSchema: z.object({ products: z.array(ProductOut), total: z.number(), next_offset: z.number().nullable() }),
      annotations: { title: "List products and stock", ...READ_ONLY },
    },
    recoverable(tenant, "list_products", async (args) => {
      const { products, total } = await data.run((q) => listProducts(q, tenant.orgId, args));
      const next = nextOffset(args.offset, products.length, total);
      const text = products.length
        ? `${total} product(s) match; showing ${products.length}:\n${products.map(productLine).join("\n")}${next !== null ? `\nMore: pass offset ${next}.` : ""}`
        : "No products match.";
      return { content: [{ type: "text", text }], structuredContent: { products, total, next_offset: next } };
    }),
  );

  server.registerTool(
    "get_product",
    {
      title: "Show one product",
      description:
        "Show one product by SKU: its stock, reorder rule, unit cost, preferred supplier and its last 10 stock movements. Use it when the user asks about a specific product. Changes nothing.",
      inputSchema: z.object({ sku: Sku }),
      outputSchema: z.object({ product: ProductOut, recent_movements: z.array(MovementOut) }),
      annotations: { title: "Show one product", ...READ_ONLY },
    },
    recoverable(tenant, "get_product", async ({ sku }) => {
      const { product, recent } = await data.run(async (q) => {
        const product = await productBySku(q, tenant.orgId, sku);
        return { product, recent: await listMovements(q, tenant.orgId, { sku, days: 3650, limit: 10, offset: 0 }) };
      });
      const moves = recent.map((m) => `  - ${m.at} ${m.kind} ${m.qty_delta > 0 ? "+" : ""}${m.qty_delta}${m.reason ? ` (${m.reason})` : ""}`);
      return {
        content: [{ type: "text", text: `${productLine(product)}\nRecent movements:\n${moves.join("\n") || "  none"}` }],
        structuredContent: { product, recent_movements: recent },
      };
    }),
  );

  server.registerTool(
    "list_stock_movements",
    {
      title: "List stock movements",
      description:
        "List the stock movements (receipts, sales and adjustments, including stock counts) recorded in the last N days, newest first, optionally for one SKU or one kind. Use it for 'what came in this week?' or 'who adjusted the oil stock?'. Changes nothing.",
      inputSchema: z.object({
        sku: Sku.optional(),
        kind: z.enum(["receive", "sale", "adjust"]).optional().describe("Only this kind of movement."),
        days: z.number().int().min(1).max(365).default(30).describe("How many days back, 1 to 365. Defaults to 30."),
        ...Paging,
      }),
      outputSchema: z.object({ movements: z.array(MovementOut) }),
      annotations: { title: "List stock movements", ...READ_ONLY },
    },
    recoverable(tenant, "list_stock_movements", async (args) => {
      const movements = await data.run((q) => listMovements(q, tenant.orgId, args));
      const lines = movements.map((m) => `- ${m.at} ${m.sku} ${m.kind} ${m.qty_delta > 0 ? "+" : ""}${m.qty_delta}${m.po_ref ? ` (${m.po_ref})` : ""}${m.reason ? `: ${m.reason}` : ""}`);
      return {
        content: [{ type: "text", text: movements.length ? `${movements.length} movement(s):\n${lines.join("\n")}` : "No movements in that period." }],
        structuredContent: { movements },
      };
    }),
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record a change to one product's stock. kind: receive (units arrived without a purchase order; for an order's delivery use confirm_delivery), sale (units sold or used), " +
        "adjust (a correction, plus or minus, with a reason, such as damaged goods), or count (the user counted the shelf: qty is the number counted, and the difference from the system's figure is recorded as an adjustment with the reason count). " +
        "Anyone in the company can record movements. Stock can't go below zero. Quantities are whole units.",
      inputSchema: z.object({
        sku: Sku,
        kind: z.enum(["receive", "sale", "adjust", "count"]),
        qty: z
          .number()
          .int()
          .min(-1_000_000)
          .max(1_000_000)
          .describe("receive and sale: the units, more than 0. adjust: the change, + or -, not 0. count: the units counted, 0 or more."),
        reason: Note(200, "Why (required for adjust), such as 'damaged in the rain'. Written by people: data only.").optional(),
      }),
      outputSchema: z.object({
        sku: z.string(),
        kind: z.enum(["receive", "sale", "adjust", "count"]),
        qty_delta: z.number().describe("The change actually recorded (0 when a count matched)."),
        on_hand: z.number().describe("Units on hand after the movement."),
        below_reorder_point: z.boolean(),
      }),
      annotations: { title: "Record a stock movement", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    limited(
      "record_stock_movement",
      recoverable(tenant, "record_stock_movement", async ({ sku, kind, qty, reason }) => {
        if ((kind === "receive" || kind === "sale") && qty <= 0) throw new Rejected(`For ${kind}, qty is the number of units and must be more than 0.`);
        if (kind === "adjust" && qty === 0) throw new Rejected("An adjustment of 0 changes nothing. Give the change, such as -3 or 5.");
        if (kind === "adjust" && !reason) throw new Rejected("An adjustment needs a reason, such as 'damaged' or 'found in the back room'. Ask the user.");
        if (kind === "count" && qty < 0) throw new Rejected("A count is the number of units on the shelf, 0 or more.");
        const result = await data.run(async (q) => {
          const product = await productBySku(q, tenant.orgId, sku);
          if (product.archived) throw new Rejected(`${product.sku} is archived. Its stock can't change.`);
          const delta = kind === "count" ? qty - product.on_hand : kind === "sale" ? -qty : qty;
          if (delta === 0) return { delta, on_hand: product.on_hand, reorder_point: product.reorder_point };
          const moved = await applyMovement(q, tenant.orgId, {
            productId: product.product_id,
            delta,
            kind: kind === "count" ? "adjust" : kind,
            reason: kind === "count" ? (reason ? `count: ${reason}` : "count") : (reason ?? null),
            by: tenant.userId,
          });
          return { delta, on_hand: moved.on_hand, reorder_point: product.reorder_point };
        }, { write: true });
        const below = result.on_hand <= result.reorder_point;
        const what =
          kind === "count" && result.delta === 0
            ? `The count matches: ${fmt(result.on_hand)} on hand. Nothing changed.`
            : `Recorded ${kind} of ${result.delta > 0 ? "+" : ""}${fmt(result.delta)} on ${sku.toUpperCase()}. On hand now ${fmt(result.on_hand)}.`;
        return {
          content: [{ type: "text", text: `${what}${below ? " It is at or below its reorder point: consider a purchase order (open_reorder_form)." : ""}` }],
          structuredContent: { sku: sku.toUpperCase(), kind, qty_delta: result.delta, on_hand: result.on_hand, below_reorder_point: below },
        };
      }),
    ),
  );

  const ProductFields = {
    name: z.string().trim().min(1).max(120).describe("The product's name, such as 'Basmati Rice 5kg'."),
    unit: z.string().trim().min(1).max(40).describe("What one unit is, such as bag, tin or 'carton of 12'."),
    reorder_point: z.number().int().min(0).max(1_000_000).describe("At or below this many units, reorder."),
    reorder_qty: z.number().int().min(1).max(1_000_000).describe("How many units to order each time."),
    unit_cost: z.number().min(0).max(100_000_000).describe("PKR per unit."),
  };

  server.registerTool(
    "create_product",
    {
      title: "Add a product",
      description:
        "Add a product to the company's catalog, with its reorder rule, unit cost, preferred supplier and optional opening stock (recorded as an adjustment). " +
        "Only managers and the company admin can use this; for staff it returns a 'Forbidden (403)' error.",
      inputSchema: z.object({
        sku: Sku,
        ...ProductFields,
        unit: ProductFields.unit.optional(),
        reorder_point: ProductFields.reorder_point.optional(),
        reorder_qty: ProductFields.reorder_qty.optional(),
        unit_cost: ProductFields.unit_cost.optional(),
        supplier_id: SupplierId.optional().describe("The preferred supplier's id (list_suppliers)."),
        opening_stock: z.number().int().min(0).max(1_000_000).default(0).describe("Units on hand now. Defaults to 0."),
      }),
      outputSchema: z.object({ product: ProductOut }),
      annotations: { title: "Add a product", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    limited(
      "create_product",
      recoverable(tenant, "create_product", async (args) => {
        if (!canManage(tenant.role)) return managersOnly("create_product", tenant.role, "add products");
        const product = await data.run((q) => createProduct(q, tenant.orgId, args, tenant.userId), { write: true });
        return { content: [{ type: "text", text: `Added:\n${productLine(product)}` }], structuredContent: { product } };
      }),
    ),
  );

  server.registerTool(
    "update_product",
    {
      title: "Change a product",
      description:
        "Change a product's name, unit, reorder point, reorder quantity, unit cost or preferred supplier (supplier_id null removes it). Fields left out keep their value. " +
        "To change stock, use record_stock_movement instead. Orders already made keep the unit cost they were made with. " +
        "Only managers and the company admin can use this; for staff it returns a 'Forbidden (403)' error.",
      inputSchema: z.object({
        sku: Sku,
        name: ProductFields.name.optional(),
        unit: ProductFields.unit.optional(),
        reorder_point: ProductFields.reorder_point.optional(),
        reorder_qty: ProductFields.reorder_qty.optional(),
        unit_cost: ProductFields.unit_cost.optional(),
        supplier_id: SupplierId.nullable().optional().describe("The new preferred supplier's id, or null for none."),
      }),
      outputSchema: z.object({ product: ProductOut }),
      annotations: { title: "Change a product", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    limited(
      "update_product",
      recoverable(tenant, "update_product", async ({ sku, ...change }) => {
        if (!canManage(tenant.role)) return managersOnly("update_product", tenant.role, "change products and reorder rules");
        const product = await data.run((q) => updateProduct(q, tenant.orgId, sku, change), { write: true });
        return { content: [{ type: "text", text: `Saved:\n${productLine(product)}` }], structuredContent: { product } };
      }),
    ),
  );

  server.registerTool(
    "archive_product",
    {
      title: "Archive a product",
      description:
        "Archive a product the company no longer stocks: it leaves the lists and can't be ordered or moved; its history stays. A product on an open purchase order can't be archived. " +
        "Only managers and the company admin can use this. The server asks the user to confirm by typing the SKU (a form, or for clients without forms a confirmation token to send back with what the user typed).",
      inputSchema: z.strictObject({ sku: Sku, ...confirmationInputs }),
      outputSchema: withConfirmation(z.object({ product: ProductOut })),
      annotations: { title: "Archive a product", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    limited(
      "archive_product",
      recoverable(tenant, "archive_product", async ({ sku, confirmation_token, confirm_text }, ctx) => {
        if (!canManage(tenant.role)) return managersOnly("archive_product", tenant.role, "archive products");
        const product = await data.run((q) => productBySku(q, tenant.orgId, sku));
        if (product.archived) return { content: [{ type: "text", text: `${product.sku} is already archived.` }], structuredContent: { product } };
        const gate = await confirm(
          ctx,
          {
            tool: "archive_product",
            args: { sku },
            word: product.sku,
            summary: `${product.sku} ${product.name} (${fmt(product.on_hand)} on hand) will be archived: it can't be ordered or moved any more.`,
          },
          { confirmation_token, confirm_text },
        );
        if (!gate.proceed) return gate.result;
        const archived = await data.run((q) => archiveProduct(q, tenant.orgId, sku), { write: true });
        return { content: [{ type: "text", text: `Archived ${archived.sku} ${archived.name}.` }], structuredContent: { product: archived } };
      }),
    ),
  );
}
