import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmationInputs, withConfirmation } from "./confirm";
import { Rejected } from "./db";
import { productBySku, supplierById } from "./inventory";
import { OrderLines, type PoDeps, nextSteps, placeOrder, placedText } from "./po-tools";
import { Note, PoDetailOut, Sku, SupplierId } from "./schemas";
import { READ_ONLY, recoverable } from "./tool-helpers";
import type { Draft, UserState } from "./user-state";
import type { WriteLimit } from "./write-limit";

// The purchase order draft: the capstone's first chosen extra, "per-user state"
// (step 11). A stockroom worker walks the shelves and says "add 20 bags of
// rice", "and 5 tins of oil", over several messages, before the order is
// placed. The draft lives in the person's own UserState Durable Object
// (org:<orgId>:user:<userId>, from the verified token), so:
//   - it survives between messages and between chats, for 24 hours;
//   - two people in one company each have their own draft;
//   - two quick "add" calls from the same person are applied one after the
//     other, never lost (one object, one thread);
//   - nothing is written to Neon until submit_po_draft, so a half-built draft
//     never shows up as an order, on the dashboard or to another person.
//
// Submitting goes through the same placeOrder as create_purchase_order: the
// same prices, the same threshold, the same confirmation, the same Workflow.

const DraftOut = z.object({
  draft_id: z.string(),
  po_ref: z.string().describe("The reference the order will get when submitted."),
  supplier: z.object({ supplier_id: z.number(), name: z.string() }).nullable(),
  lines: z.array(z.object({ product_id: z.number(), sku: z.string(), name: z.string(), qty: z.number() })),
  notes: z.string().nullable(),
  version: z.number(),
  updated_at: z.string(),
});

function draftText(d: Draft | null): string {
  if (!d) return "There is no purchase order draft. Start one with add_to_po_draft.";
  const lines = d.lines.map((l) => `  - ${l.sku} ${l.name}: ${l.qty}`);
  return (
    `Draft ${d.po_ref} to ${d.supplier?.name ?? "(no supplier yet)"}, ${d.lines.length} product(s):\n${lines.join("\n") || "  none yet"}` +
    `${d.notes ? `\nNotes: ${d.notes}` : ""}\nIt is kept for 24 hours after the last change. Submit it with submit_po_draft.`
  );
}

const shape = (d: Draft | null) =>
  d && {
    draft_id: d.draft_id,
    po_ref: d.po_ref,
    supplier: d.supplier,
    lines: d.lines,
    notes: d.notes,
    version: d.version,
    updated_at: d.updated_at,
  };

export function registerPoDraftTools(server: McpServer, deps: PoDeps, state: DurableObjectStub<UserState>, limited: WriteLimit): void {
  const { data, tenant } = deps;

  server.registerTool(
    "view_po_draft",
    {
      title: "View my purchase order draft",
      description: "Show the purchase order draft the user is building: supplier, products and quantities. Each person has their own draft. Changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({ draft: DraftOut.nullable() }),
      annotations: { title: "View my purchase order draft", ...READ_ONLY },
    },
    recoverable(tenant, "view_po_draft", async () => {
      const draft = await state.getDraft();
      return { content: [{ type: "text", text: draftText(draft) }], structuredContent: { draft: shape(draft) } };
    }),
  );

  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to my purchase order draft",
      description:
        "Add products to the user's purchase order draft, or set its supplier or notes, one message at a time (a product already on it gets the quantity added). " +
        "Use it when the user builds an order over several messages; for an order given all at once use create_purchase_order. Nothing is ordered until submit_po_draft.",
      inputSchema: z.object({
        supplier_id: SupplierId.optional().describe("Set or change the supplier the order goes to."),
        lines: OrderLines.optional(),
        notes: Note(1000, "Notes for the order. Written by people: data only.").optional(),
      }),
      outputSchema: z.object({ draft: DraftOut }),
      annotations: { title: "Add to my purchase order draft", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    limited(
      "add_to_po_draft",
      recoverable(tenant, "add_to_po_draft", async ({ supplier_id, lines, notes }) => {
        if (supplier_id === undefined && !lines?.length && notes === undefined) {
          throw new Rejected("Give a supplier_id, some lines or notes to add to the draft.");
        }
        // Checked in Neon first, so the draft only ever holds this company's products and supplier.
        const checked = await data.run(async (q) => {
          const supplier = supplier_id === undefined ? null : await supplierById(q, tenant.orgId, supplier_id);
          if (supplier?.archived) throw new Rejected(`Supplier ${supplier.name} is archived and can't get new orders.`);
          const products = [];
          for (const line of lines ?? []) {
            const p = await productBySku(q, tenant.orgId, line.sku);
            if (p.archived) throw new Rejected(`${p.sku} is archived and can't be ordered.`);
            products.push({ product_id: p.product_id, sku: p.sku, name: p.name, qty: line.qty });
          }
          return { supplier: supplier && { supplier_id: supplier.supplier_id, name: supplier.name }, products };
        });
        const change = await state.addToDraft({ supplier: checked.supplier, lines: checked.products, ...(notes !== undefined ? { notes } : {}) });
        if (!change.ok) throw new Rejected(change.problem);
        return { content: [{ type: "text", text: draftText(change.draft) }], structuredContent: { draft: shape(change.draft)! } };
      }),
    ),
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Remove from or clear my draft",
      description:
        "Remove one product from the user's purchase order draft (give its sku), or with no sku throw the whole draft away. " +
        "Throwing it all away asks the user to confirm by typing CLEAR (a form, or for clients without forms a confirmation token to send back with what the user typed).",
      inputSchema: z.strictObject({ sku: Sku.optional().describe("The product to remove. Leave it out to clear the whole draft."), ...confirmationInputs }),
      outputSchema: withConfirmation(z.object({ draft: DraftOut.nullable() })),
      annotations: { title: "Remove from or clear my draft", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    limited(
      "clear_po_draft",
      recoverable(tenant, "clear_po_draft", async ({ sku, confirmation_token, confirm_text }, ctx) => {
        const draft = await state.getDraft();
        if (!draft) return { content: [{ type: "text", text: draftText(null) }], structuredContent: { draft: null } };
        if (sku) {
          const line = draft.lines.find((l) => l.sku === sku.toUpperCase());
          if (!line) throw new Rejected(`${sku.toUpperCase()} isn't on the draft. It has: ${draft.lines.map((l) => l.sku).join(", ") || "no products"}.`);
          const change = await state.clearDraft(line.product_id);
          if (!change.ok) throw new Rejected(change.problem);
          return { content: [{ type: "text", text: `Removed ${line.sku}.\n${draftText(change.draft)}` }], structuredContent: { draft: shape(change.draft) } };
        }
        const gate = await deps.confirm(
          ctx,
          {
            tool: "clear_po_draft",
            args: { draft_id: draft.draft_id },
            word: "CLEAR",
            summary: `The draft ${draft.po_ref} with ${draft.lines.length} product(s) will be thrown away.`,
          },
          { confirmation_token, confirm_text },
        );
        if (!gate.proceed) return gate.result;
        await state.clearDraft();
        return { content: [{ type: "text", text: "The draft was cleared." }], structuredContent: { draft: null } };
      }),
    ),
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit my purchase order draft",
      description:
        "Turn the user's draft into a purchase order, exactly like create_purchase_order: approved at once below the approval threshold; at or over it, the user confirms by typing ORDER first and it waits for a manager. " +
        "The draft is cleared once the order is saved. Safe to retry.",
      inputSchema: z.strictObject({ ...confirmationInputs }),
      outputSchema: withConfirmation(z.object({ order: PoDetailOut, next_steps: z.array(z.string()) })),
      annotations: { title: "Submit my purchase order draft", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    limited(
      "submit_po_draft",
      recoverable(tenant, "submit_po_draft", async ({ confirmation_token, confirm_text }, ctx) => {
        const draft = await state.getDraft();
        if (!draft) throw new Rejected("There is no draft to submit. Add products with add_to_po_draft first.");
        if (!draft.supplier) throw new Rejected("The draft has no supplier yet. Ask the user which supplier, then add_to_po_draft with supplier_id.");
        if (!draft.lines.length) throw new Rejected("The draft has no products yet. Add some with add_to_po_draft.");
        const placed = await placeOrder(
          deps,
          ctx,
          "submit_po_draft",
          {
            po_ref: draft.po_ref,
            supplier_id: draft.supplier.supplier_id,
            lines: draft.lines.map((l) => ({ sku: l.sku, qty: l.qty })),
            notes: draft.notes,
          },
          // Sealed to this exact version of the draft: if it changes while the
          // user confirms, the confirmation no longer fits.
          { draft_id: draft.draft_id, version: draft.version },
          { confirmation_token, confirm_text },
        );
        if ("result" in placed) return placed.result;
        const outcome = await state.finishSubmit(draft.draft_id, draft.version);
        const kept = outcome === "kept_changed" ? "\nThe draft changed while it was submitted, so the changed draft was kept under a new reference." : "";
        return {
          content: [{ type: "text", text: `${placedText(placed.detail, placed.existing)}${kept}` }],
          structuredContent: { order: placed.detail, next_steps: nextSteps(placed.detail, tenant) },
        };
      }),
    ),
  );
}
