import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Confirm, confirmationInputs, withConfirmation } from "./confirm";
import { type CreatedOrder, OrderRefTaken, createOrder, draftPrices, getOrder, rejectConstraintErrors, resolveDraftItems } from "./orders";
import { type Tenant, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, recoverable, toolError } from "./tool-helpers";
import { DRAFT_LIMITS, DRAFT_TTL_MS, type Draft, type UserState } from "./user-state";
import type { WriteLimit } from "./write-limit";

// The draft order tools (step 11). A rep builds an order over several
// messages ("start an order for Lahore Mart", "add 10 Shan Biryani Masala",
// "actually make it 15", "submit it"), and the draft lives in the rep's own
// UserState Durable Object between them:
//   - add_to_draft: sets the customer and adds products; names are checked
//     against Neon as they are added, so typos surface while the user is there;
//   - view_draft:   the draft with today's list prices (read from Neon);
//   - clear_draft:  removes one product, or the whole draft;
//   - submit_draft: saves the draft as a real order with the same createOrder
//     transaction as create_order, then clears the draft.
// None of them takes a company or a user: the object is the caller's own,
// named from the token in src/user-state.ts. The three that change something
// go through the write rate limit (src/write-limit.ts).

const pkr = (n: number) => `PKR ${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

const Item = z.strictObject({
  product: z.string().trim().min(1).max(120).describe("The product's exact name, any case."),
  quantity: z.number().int().min(1).max(DRAFT_LIMITS.quantity).describe(`Whole units to add, 1 to ${DRAFT_LIMITS.quantity.toLocaleString("en-US")}.`),
});

const DraftView = z.object({
  has_draft: z.boolean(),
  order_ref: z.string().nullable().describe("The reference the order will be saved under."),
  customer: z.string().nullable(),
  customer_email: z.string().nullable(),
  lines: z.array(
    z.object({
      product: z.string(),
      quantity: z.number(),
      list_price: z.number().nullable().describe("Today's list price in PKR; null if the product is no longer in the catalog."),
      line_total: z.number().nullable(),
    }),
  ),
  estimated_total: z.number().describe("PKR before tax, at today's list prices. The price is fixed only when the draft is submitted."),
  currency: z.literal("PKR"),
  updated_at: z.string().nullable(),
  expires_at: z.string().nullable().describe("When the draft is cleared if nobody changes it (24 hours after its last change)."),
});
type DraftView = z.infer<typeof DraftView>;

const SubmitResult = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  customer_email: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number().describe("PKR, before tax."),
  currency: z.literal("PKR"),
  already_submitted: z.boolean().describe("True if this draft's order had already been saved by an earlier call, so nothing new was created."),
  draft: z.enum(["cleared", "kept_changed", "gone"]).describe("cleared: the draft is gone. kept_changed: the draft was changed while saving and was kept under a new order_ref."),
});

async function viewOf(data: TenantData, org: string, draft: Draft | null): Promise<DraftView> {
  if (!draft) {
    return {
      has_draft: false,
      order_ref: null,
      customer: null,
      customer_email: null,
      lines: [],
      estimated_total: 0,
      currency: "PKR",
      updated_at: null,
      expires_at: null,
    };
  }
  const prices = await data.run((query) => draftPrices(query, org, draft.lines.map((l) => l.product)));
  const lines = draft.lines.map((l) => {
    const price = prices.get(l.product.toLowerCase());
    return {
      product: l.product,
      quantity: l.quantity,
      list_price: price ?? null,
      line_total: price === undefined ? null : Math.round(price * l.quantity * 100) / 100,
    };
  });
  return {
    has_draft: true,
    order_ref: draft.order_ref,
    customer: draft.customer?.name ?? null,
    customer_email: draft.customer?.email ?? null,
    lines,
    estimated_total: Math.round(lines.reduce((sum, l) => sum + (l.line_total ?? 0), 0) * 100) / 100,
    currency: "PKR",
    updated_at: draft.updated_at,
    expires_at: new Date(Date.parse(draft.updated_at) + DRAFT_TTL_MS).toISOString(),
  };
}

function describeDraft(view: DraftView): string {
  if (!view.has_draft) return "No draft order. Start one with add_to_draft.";
  const missing: string[] = [];
  if (!view.customer) missing.push("a customer (add_to_draft with customer_email)");
  if (!view.lines.length) missing.push("at least one product");
  return [
    `Draft order ${view.order_ref} for ${view.customer ? `${view.customer} (${view.customer_email})` : "no customer yet"}:`,
    ...view.lines.map((l) =>
      l.list_price === null
        ? `- ${l.quantity} × ${l.product}: no longer in the catalog; remove it with clear_draft`
        : `- ${l.quantity} × ${l.product} at ${pkr(l.list_price)} = ${pkr(l.line_total ?? 0)}`,
    ),
    `Estimated total ${pkr(view.estimated_total)} before tax, at today's list prices.`,
    missing.length ? `Before it can be submitted it needs ${missing.join(" and ")}.` : "Ready to submit with submit_draft once the user confirms.",
    `Cleared automatically if unchanged until ${view.expires_at}.`,
  ].join("\n");
}

function viewResult(view: DraftView, lead?: string): CallToolResult {
  const text = lead ? `${lead}\n${describeDraft(view)}` : describeDraft(view);
  return { content: [{ type: "text", text }], structuredContent: view };
}

export function registerDraftTools(
  server: McpServer,
  data: TenantData,
  tenant: Tenant,
  state: DurableObjectStub<UserState>,
  limited: WriteLimit,
  announceEvents: () => Promise<void>,
  confirm: Confirm,
): void {
  const org = tenant.orgId;

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Build an order over several messages: set the draft's customer and add products to the signed-in user's draft order, which is kept between messages (cleared after 24 hours without changes). " +
        "Give customer_email to set or change the customer, items to add products, or both. A product already on the draft gets the new quantity added to it; to lower a quantity, remove the line with clear_draft and add it again. " +
        `Names are checked against the company's customers and catalog now; if one isn't found, nothing changes and the error says which. Up to ${DRAFT_LIMITS.lines} products. ` +
        "Nothing is ordered until submit_draft. Use this when the user builds an order step by step; use create_order when they give the whole order at once.",
      inputSchema: z
        .strictObject({
          customer_email: z.email().max(254).optional().describe("The customer's email, as list_orders shows it. Sets or replaces the draft's customer."),
          items: z.array(Item).min(1).max(DRAFT_LIMITS.lines).optional().describe("Products to add to the draft."),
        })
        .refine((v) => v.customer_email !== undefined || v.items !== undefined, { message: "Give customer_email, items, or both." }),
      outputSchema: DraftView,
      annotations: {
        title: "Add to the draft order",
        readOnlyHint: false,
        // It only adds to the user's own draft; nothing saved is changed.
        destructiveHint: false,
        // Adding the same products twice doubles their quantities.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    limited(
      "add_to_draft",
      recoverable(tenant, "add_to_draft", async ({ customer_email, items }) => {
        const lines = items ?? [];
        const found = await data.run((query) => resolveDraftItems(query, org, customer_email, lines.map((i) => i.product)));
        const change = await state.addToDraft({
          customer: found.customer,
          lines: lines.map((i) => ({ product: found.products.get(i.product.toLowerCase()) ?? i.product, quantity: i.quantity })),
        });
        if (!change.ok) return toolError(change.problem);
        return viewResult(await viewOf(data, org, change.draft), "Draft updated.");
      }),
    ),
  );

  server.registerTool(
    "view_draft",
    {
      title: "Show the draft order",
      description:
        "Show the signed-in user's draft order: its customer, products, quantities and an estimated total at today's list prices (PKR, before tax), and what it still needs before submit_draft. " +
        "Use it before submitting, to confirm the order with the user, or when they ask what's in their order. Changes nothing.",
      inputSchema: z.object({}),
      outputSchema: DraftView,
      annotations: { title: "Show the draft order", ...READ_ONLY },
    },
    recoverable(tenant, "view_draft", async () => viewResult(await viewOf(data, org, await state.getDraft()))),
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Remove one product from the signed-in user's draft order (give product), or throw the whole draft away (leave product out). " +
        "Throwing the whole draft away can't be undone, so the server asks the user to confirm by typing CLEAR (a form, or for clients without forms a confirmation token to send back with what the user typed). Removing one product needs no confirmation. Saved orders are never touched.",
      inputSchema: z.strictObject({
        product: z.string().trim().min(1).max(120).optional().describe("The product to remove, as view_draft names it. Leave out to clear the whole draft."),
        ...confirmationInputs,
      }),
      outputSchema: withConfirmation(DraftView),
      annotations: {
        title: "Clear the draft order",
        readOnlyHint: false,
        // It deletes draft lines, which can't be brought back.
        destructiveHint: true,
        // Clearing an already cleared draft changes nothing more.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited(
      "clear_draft",
      recoverable(tenant, "clear_draft", async ({ product, confirmation_token, confirm_text }, ctx) => {
        if (product === undefined) {
          // Step 16: throwing the whole draft away is the irreversible case.
          // An empty draft has nothing to lose, so it needs no confirmation.
          const draft = await state.getDraft();
          if (draft && draft.lines.length > 0) {
            const gate = await confirm(
              ctx,
              {
                tool: "clear_draft",
                args: {},
                word: "CLEAR",
                summary: `Your whole draft order (${draft.lines.length} product line${draft.lines.length === 1 ? "" : "s"}${draft.customer ? ` for ${draft.customer.name}` : ""}) will be thrown away.`,
              },
              { confirmation_token, confirm_text },
            );
            if (!gate.proceed) return gate.result;
          }
        }
        const change = await state.clearDraft(product);
        if (!change.ok) return toolError(change.problem);
        const lead = product === undefined ? "The draft order was cleared." : `Removed ${product} from the draft.`;
        return viewResult(await viewOf(data, org, change.draft), lead);
      }),
    ),
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Save the signed-in user's draft order as a real order, charged at each product's list price now, exactly as create_order does (the order and all its lines are saved together, or nothing is), then clear the draft. " +
        "Show the draft with view_draft and get the user's confirmation first: this adds a real order to their sales figures. " +
        "Safe to retry: the draft keeps one order_ref, so if a submit was saved but its answer was lost, calling again returns the saved order with already_submitted true instead of creating a second one.",
      inputSchema: z.strictObject({}),
      outputSchema: SubmitResult,
      annotations: {
        title: "Submit the draft order",
        readOnlyHint: false,
        // It adds an order; it never changes or deletes an existing one.
        destructiveHint: false,
        // A retry finds the order already saved under the draft's order_ref.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited(
      "submit_draft",
      recoverable(tenant, "submit_draft", async () => {
        const draft = await state.getDraft();
        if (!draft) return toolError("There is no draft order to submit. Build one with add_to_draft first, or use create_order for a whole order at once.");
        if (!draft.customer) return toolError("The draft has no customer yet, so nothing was submitted. Add one with add_to_draft (customer_email), then submit again.");
        if (!draft.lines.length) return toolError("The draft has no products yet, so nothing was submitted. Add some with add_to_draft, then submit again.");

        const customer = draft.customer;
        const today = new Date().toISOString().slice(0, 10);
        // One write transaction: if this draft's order_ref is already saved,
        // this is a retry and the saved order is returned; otherwise the order
        // is created with the same SQL as create_order.
        const save = () =>
          data.run(
            async (query): Promise<{ order: CreatedOrder; already: boolean }> => {
              const existing = await getOrder(query, org, draft.order_ref);
              if (existing) return { order: existing, already: true };
              const order = await createOrder(query, org, {
                customerEmail: customer.email,
                items: draft.lines,
                orderDate: today,
                orderRef: draft.order_ref,
              });
              return { order, already: false };
            },
            { write: true },
          );
        let saved: { order: CreatedOrder; already: boolean };
        try {
          saved = await save().catch(rejectConstraintErrors);
        } catch (error) {
          // Two submits of the same draft at once: the other one saved it
          // first, so this one returns that order instead of failing.
          if (!(error instanceof OrderRefTaken)) throw error;
          const order = await data.run((query) => getOrder(query, org, draft.order_ref));
          if (!order) throw error;
          saved = { order, already: true };
        }

        // A new order committed its events with it: nudge the publisher (step 15).
        if (!saved.already) await announceEvents();
        // Only now, with the order safely in Neon, is the draft cleared.
        const outcome = await state.finishSubmit(draft.draft_id, draft.version);
        console.log(JSON.stringify({ ...logFields(tenant), event: "draft_submitted", already: saved.already, draft: outcome }));

        const { order } = saved;
        const text = [
          saved.already
            ? `Order ${order.order_ref} had already been saved from this draft, so no second order was created:`
            : `Created order ${order.order_ref} on ${order.order_date} for ${order.customer}:`,
          ...order.lines.map((l) => `- ${l.quantity} × ${l.product} at ${pkr(l.unit_price)} = ${pkr(l.line_total)}`),
          `Total ${pkr(order.total)} before tax.`,
          outcome === "kept_changed"
            ? "The draft was changed while it was being saved, so the changed draft was kept under a new reference: show it with view_draft. Submitting it creates a second order."
            : "The draft is cleared.",
        ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { ...order, currency: "PKR" as const, already_submitted: saved.already, draft: outcome },
        };
      }),
    ),
  );
}
