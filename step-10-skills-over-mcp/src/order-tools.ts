import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Rejected } from "./db";
import type { Tenant } from "./tenant";
import type { TenantData } from "./tenant-router";
import { SUMMARY_GROUPS, createOrder, getOrder, listOrders, orderFormOptions, salesSummary } from "./orders";
import { READ_ONLY, Rows, asText, cells, recoverable, toolError } from "./tool-helpers";
import { widgetMeta } from "./widgets";

// The production data tools added in step 6:
//   - list_orders: filtered, paged with a cursor, with a summary of everything
//     that matches, so the model never gets thousands of rows at once;
//   - get_sales_summary: totals by month, product or customer, small enough
//     for the model's context;
//   - create_order: the first tool that writes. Strictly validated, and the
//     order and its lines are saved in one transaction or not at all.
//   - get_order (step 7): one order by its reference, so "show me order X" for
//     another company's order gets the same "not found" as one that doesn't exist.
// All of them run through data.run() (the tenant router, then forTenant()), so
// the company comes from the token, the query goes to that company's database,
// and row-level security applies. The SQL lives in src/orders.ts.
//
// Step 9 gives three of them a screen (MCP Apps, src/widgets.ts), registered
// with registerAppTool so the tool's _meta names its ui:// resource:
//   - list_orders        → the orders table
//   - get_sales_summary  → the sales chart
//   - open_order_form    → the order form, which records the order by calling
//                          create_order back through the host.
// Each still returns its full answer as text and structured content, so a
// client that shows no screens loses nothing. A widget gets only what the tool
// returns, and no result carries a company or user id: a widget has nothing it
// could send to point a call at another company, and the server would ignore
// it anyway, because the company comes from the token on every call.

const OrderSchema = z.object({
  order_ref: z.string().describe("The order's reference, unique in the company."),
  order_date: z.string().describe("YYYY-MM-DD."),
  customer: z.string(),
  customer_email: z.string().describe("Use this to identify the customer in create_order."),
  city: z.string().describe("The city the customer is in now."),
  lines: z.number().describe("Products on the order."),
  units: z.number().describe("Total quantity across the lines."),
  total: z.number().describe("Order value in PKR before tax: quantity times the price each line was sold at."),
});

const Period = {
  from: z.iso.date().optional().describe("First day, YYYY-MM-DD, inclusive. Leave out for no start."),
  to: z.iso.date().optional().describe("Last day, YYYY-MM-DD, inclusive. Leave out for no end."),
};

function periodError(from?: string, to?: string) {
  return from && to && from > to
    ? toolError(`The period starts (${from}) after it ends (${to}). Swap the dates or fix one of them, then try again.`)
    : null;
}

/** The most customers and products the order form lists: enough for a small distributor, small enough for a tool result. */
const FORM_LIMIT = 200;

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** A short, readable order reference for orders the model creates without one. */
function newOrderRef(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `MCP-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

export function registerOrderTools(server: McpServer, data: TenantData, tenant: Tenant): void {
  const org = tenant.orgId;

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show the signed-in company's orders as an interactive table (in clients that show screens; others get the same orders as text). Use it when the user wants to see, browse or look up orders, such as 'show me last month's orders' or 'orders from Karachi Foods'. " +
        "Lists orders newest first, one page at a time, with filters. Each order shows its reference, date, customer (name, email, city), number of lines, units and total in PKR. " +
        "Every call also returns `matching`: how many orders match the filters in total and their combined revenue, so you can answer 'how many' or 'how much' without paging through everything. " +
        "Filters: from and to (inclusive, YYYY-MM-DD), customer (part of a customer's name or email), product (part of a product name: orders containing it). " +
        "To see more, call again with the same filters and the returned next_cursor; next_cursor is null on the last page. Prefer narrowing the filters or reading `matching` over paging through many pages. For totals, trends or a chart use get_sales_summary; to record a new order use open_order_form. Changes nothing.",
      inputSchema: z.object({
        ...Period,
        customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name or email, any case."),
        product: z.string().trim().min(1).max(100).optional().describe("Part of a product name, any case."),
        page_size: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Defaults to 20."),
        cursor: z.string().max(1000).optional().describe("next_cursor from the previous page of the same search. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(OrderSchema),
        next_cursor: z.string().nullable().describe("Pass back as cursor for the next page; null when there are no more."),
        matching: z.object({
          orders: z.number().describe("Orders matching the filters, across all pages."),
          revenue: z.number().describe("Their combined value in PKR, before tax."),
        }),
        currency: z.literal("PKR"),
      }),
      annotations: { title: "List orders", ...READ_ONLY },
      _meta: widgetMeta("ordersTable"),
    },
    recoverable(tenant, "list_orders", async ({ from, to, customer, product, page_size, cursor }) => {
      const bad = periodError(from, to);
      if (bad) return bad;
      const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };
      const page = await data.run((query) => listOrders(query, org, filters, page_size, cursor ?? null));
      const shown = page.orders.length;
      const text = shown
        ? [
            `${page.matching.orders} matching orders worth ${pkr(page.matching.revenue)} in total. This page: ${shown}, newest first.`,
            ...page.orders.map(
              (o) => `- ${o.order_ref}, ${o.order_date}, ${o.customer} (${o.customer_email}, ${o.city}): ${o.lines} lines, ${pkr(o.total)}`,
            ),
            // The cursor goes in the text too: some clients show the model only the text.
            page.nextCursor
              ? `More orders match: call list_orders again with the same filters and cursor: "${page.nextCursor}"`
              : "This is the last page.",
          ].join("\n")
        : "No orders match these filters.";
      return {
        content: [{ type: "text", text }],
        structuredContent: { orders: page.orders, next_cursor: page.nextCursor, matching: page.matching, currency: "PKR" as const },
      };
    }),
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Show the signed-in company's sales as a bar chart (in clients that show screens; others get the same figures as text). Use it when the user asks how sales are going, for a trend, a comparison or a chart, such as 'chart our sales by month' or 'who are our biggest customers'. " +
        "Summarizes sales for a period: totals (orders, units, revenue) plus a breakdown grouped by month (oldest first), product or customer (highest revenue first). " +
        "Use it for 'how did we do this quarter?', 'best-selling products' or 'biggest customers'. Leave from and to out for all time; the server doesn't know today's date, so work out dates like 'last month' yourself. " +
        "groups_total says how many groups exist, so you know when the breakdown is cut short by limit. Money is in PKR, before tax. For individual orders use list_orders. For a full monthly review against the company's targets, follow the monthly-sales-review skill if your client has loaded it; it says which calls to make. Changes nothing.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS).describe("How to break the totals down."),
        ...Period,
        limit: z.number().int().min(1).max(24).default(12).describe("Most groups to return, 1 to 24. Defaults to 12."),
      }),
      outputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        currency: z.literal("PKR"),
        totals: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }),
        rows: Rows,
        groups_total: z.number().describe("How many groups exist in the period; more than rows.length means the list was cut at limit."),
      }),
      annotations: { title: "Summarize sales", ...READ_ONLY },
      _meta: widgetMeta("salesChart"),
    },
    recoverable(tenant, "get_sales_summary", async ({ group_by, from, to, limit }) => {
      const bad = periodError(from, to);
      if (bad) return bad;
      const period = { from: from ?? null, to: to ?? null };
      const summary = await data.run((query) => salesSummary(query, org, group_by, period, limit));
      const rows = cells(summary.rows);
      const when = from || to ? `${from ?? "start"} to ${to ?? "latest"}` : "all time";
      const text = [
        `Sales, ${when}: ${summary.totals.orders} orders, ${summary.totals.units} units, ${pkr(summary.totals.revenue)}.`,
        rows.length ? `By ${group_by} (${rows.length} of ${summary.groupsTotal}):\n${asText(rows)}` : "No sales in this period.",
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          group_by,
          period,
          currency: "PKR" as const,
          totals: summary.totals,
          rows,
          groups_total: summary.groupsTotal,
        },
      };
    }),
  );

  server.registerTool(
    "get_order",
    {
      title: "Show one order",
      description:
        "Show one of the signed-in company's orders by its reference (such as KHI-1042 or MCP-7KQ2M9XA): date, customer, every line with quantity and the price it was sold at, and the total in PKR. " +
        "Use it when the user names a specific order. It only finds the signed-in company's own orders: any other reference, including one that belongs to another company, is 'not found'. To search or browse orders use list_orders. Changes nothing.",
      inputSchema: z.object({
        order_ref: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .describe("The order's reference exactly as list_orders shows it. References are case-sensitive."),
      }),
      outputSchema: z.object({
        order_ref: z.string(),
        order_date: z.string(),
        customer: z.string(),
        customer_email: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
        total: z.number().describe("PKR, before tax."),
        currency: z.literal("PKR"),
      }),
      annotations: { title: "Show one order", ...READ_ONLY },
    },
    recoverable(tenant, "get_order", async ({ order_ref }) => {
      const order = await data.run((query) => getOrder(query, org, order_ref));
      if (!order) {
        // Word for word the same for another company's order and for none at
        // all, so the answer can't be used to learn what other companies have.
        return toolError(
          `No order ${order_ref} in your company. Check the reference with list_orders (references are case-sensitive). This connection can only see your own company's orders.`,
        );
      }
      const text = [
        `Order ${order.order_ref}, ${order.order_date}, for ${order.customer} (${order.customer_email}):`,
        ...order.lines.map((l) => `- ${l.quantity} × ${l.product} at ${pkr(l.unit_price)} = ${pkr(l.line_total)}`),
        `Total ${pkr(order.total)} before tax.`,
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { ...order, currency: "PKR" as const } };
    }),
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Open an order form for the signed-in company, where the user picks a customer and products, sets quantities and submits a new order themselves (in clients that show screens). " +
        "Use it when the user wants to create, enter, place or record an order but hasn't given every detail, or asks for a form, such as 'I want to enter a new order'. " +
        "Returns the company's customers (name, email, city) and products (name, category, list price in PKR) for the form; in clients that show no screens, use them to ask the user for the details and then call create_order. " +
        "Opening the form changes nothing: the order is saved only when the user submits it, through create_order.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
        products: z.array(z.object({ name: z.string(), category: z.string(), list_price: z.number().describe("PKR, before tax.") })),
        customers_total: z.number().describe("Customers in the company; more than customers.length means the list was cut."),
        products_total: z.number().describe("Products in the company; more than products.length means the list was cut."),
        currency: z.literal("PKR"),
      }),
      annotations: { title: "Open the order form", ...READ_ONLY },
      _meta: widgetMeta("orderForm"),
    },
    recoverable(tenant, "open_order_form", async () => {
      const options = await data.run((query) => orderFormOptions(query, org, FORM_LIMIT));
      const shown = (names: string[], total: number) =>
        names.length < total ? `${names.join("; ")}; and ${total - names.length} more` : names.join("; ");
      const text = [
        `Order form for ${options.customersTotal} customers and ${options.productsTotal} products. The order is saved only when the user submits it.`,
        `Customers: ${shown(options.customers.slice(0, 20).map((c) => `${c.name} <${c.email}>`), options.customersTotal) || "none yet"}`,
        `Products: ${shown(options.products.slice(0, 20).map((p) => `${p.name} (${pkr(p.list_price)})`), options.productsTotal) || "none yet"}`,
        "If no form is shown, ask the user which customer, products and quantities they want, confirm, then call create_order.",
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          customers: options.customers,
          products: options.products,
          customers_total: options.customersTotal,
          products_total: options.productsTotal,
          currency: "PKR" as const,
        },
      };
    }),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for the signed-in company: one existing customer and one or more existing products with quantities. " +
        "Each line is charged at the product's current list price, which is saved on the line so later price changes never alter it. " +
        "The order and all its lines are saved together, or nothing is saved. Identify the customer by email and products by their exact names; if one isn't found, nothing is created and the error says which. " +
        "Pass order_ref if the user gave one; a reused order_ref is refused, which makes retrying a failed call safe. Leave order_date out for today (UTC). " +
        "Confirm the customer, products and quantities with the user before calling. This adds a real order to their sales figures. " +
        "If the user wants to fill the order in themselves, call open_order_form instead: its form calls this tool when they submit.",
      // strict(): any argument not listed here, such as a company or user id
      // that a widget or the model tried to add, is refused, not ignored. The
      // company always comes from the token (step 7); this makes the rule
      // visible at the edge too.
      inputSchema: z.strictObject({
        customer_email: z.email().max(254).describe("The customer's email, as list_orders shows it."),
        items: z
          .array(
            z.strictObject({
              product: z.string().trim().min(1).max(120).describe("The product's exact name, any case."),
              quantity: z.number().int().min(1).max(10_000).describe("Whole units, 1 to 10,000."),
            }),
          )
          .min(1)
          .max(25)
          .describe("The products on the order, each listed once (1 to 25 lines)."),
        order_date: z.iso.date().optional().describe("YYYY-MM-DD, not in the future. Leave out for today (UTC)."),
        order_ref: z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/, "letters, digits and hyphens, up to 40, starting with a letter or digit")
          .optional()
          .describe("Your reference for the order, unique in the company. Leave out to have one made, such as MCP-7KQ2M9XA."),
      }),
      outputSchema: z.object({
        order_ref: z.string(),
        order_date: z.string(),
        customer: z.string(),
        customer_email: z.string(),
        lines: z.array(
          z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() }),
        ),
        total: z.number().describe("PKR, before tax."),
        currency: z.literal("PKR"),
      }),
      annotations: {
        title: "Create an order",
        readOnlyHint: false,
        // It adds a row; it never changes or deletes an existing one.
        destructiveHint: false,
        // Calling twice without order_ref makes two orders.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    recoverable(tenant, "create_order", async ({ customer_email, items, order_date, order_ref }) => {
      const names = items.map((item) => item.product.toLowerCase());
      const repeated = names.filter((name, i) => names.indexOf(name) !== i);
      if (repeated.length) {
        return toolError(
          `Each product may appear once; "${items[names.indexOf(repeated[0] ?? "")]?.product}" is listed more than once. Add the quantities together into one line and try again.`,
        );
      }
      const today = new Date().toISOString().slice(0, 10);
      if (order_date && order_date > today) {
        return toolError(`The order date ${order_date} is in the future (today is ${today} UTC). Use today or an earlier date.`);
      }

      const order = await data.run(
        (query) =>
          createOrder(query, org, {
            customerEmail: customer_email,
            items,
            orderDate: order_date ?? today,
            orderRef: order_ref ?? newOrderRef(),
          }),
        { write: true },
      ).catch((error: unknown) => {
        // A unique, foreign-key or check violation means the input didn't fit
        // after all; say so without echoing the database's message.
        const code = (error as { code?: unknown })?.code;
        if (typeof code === "string" && code.startsWith("23")) {
          throw new Rejected("The order didn't fit your company's data, so nothing was saved. Check the customer, products and quantities, then try again.");
        }
        throw error;
      });

      const text = [
        `Created order ${order.order_ref} on ${order.order_date} for ${order.customer}:`,
        ...order.lines.map((l) => `- ${l.quantity} × ${l.product} at ${pkr(l.unit_price)} = ${pkr(l.line_total)}`),
        `Total ${pkr(order.total)} before tax.`,
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { ...order, currency: "PKR" as const } };
    }),
  );
}
