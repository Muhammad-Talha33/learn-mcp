import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { type Confirm, confirmationInputs, withConfirmation } from "./confirm";
import { z } from "zod";
import { type Embedder, EmbeddingError } from "./embeddings";
import {
  DocumentProblem,
  LIMITS,
  embedDocument,
  embeddedProductCount,
  nearestProducts,
  replaceDocument,
  searchPolicies,
} from "./policies";
import { type Tenant, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, type ToolReturn, forbidden, recoverable, toolError } from "./tool-helpers";
import type { WriteLimit } from "./write-limit";

// Search by meaning (step 8): the company's own sales policies and product
// descriptions, compared by meaning with pgvector inside its own database.
//
//   - The company comes from the verified token (tenant.orgId), never from
//     input, and every query runs through data.run(): the tenant router, then
//     forTenant() with row-level security forced. A dedicated-tier company's
//     search runs in its own database, with no change here.
//   - Every passage comes back with its document and line, so the model can
//     cite it and a person can check it.
//   - Below the threshold the search abstains: no passages, and a message
//     telling the model to say the policies don't cover it, instead of
//     stretching the closest wrong rule into an answer.
//   - Anything the model must quote or reuse is in the text, not only in
//     structuredContent (step 7's lesson: Claude works from the text).

/** Turns an embedding failure into a clear, recoverable message (and logs only its class). */
function embedding<Args>(tenant: Tenant, tool: string, handler: (args: Args, ctx: ServerContext) => Promise<ToolReturn>) {
  return recoverable(tenant, tool, async (args: Args, ctx: ServerContext) => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      if (!(error instanceof EmbeddingError)) throw error;
      console.error(JSON.stringify({ ...logFields(tenant), tool, error: "EmbeddingError" }));
      return toolError(
        "The embeddings model didn't give a usable answer just now. This is a server problem, not a problem with the input. Try once more; if it fails again, tell the user search is unavailable right now.",
      );
    }
  });
}

const similarity = (n: number) => Math.round(n * 1000) / 1000;

export function registerSearchTools(server: McpServer, data: TenantData, tenant: Tenant, embedder: Embedder, limited: WriteLimit, confirm: Confirm): void {
  const org = tenant.orgId;

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the company's sales policies",
      description:
        "Search the signed-in company's own sales policies (discounts, returns, credit terms and any document its admins added) by meaning, for questions such as 'can I give a new customer 15% off?' or 'what happens if a shop returns an opened box?'. Pass the user's question in their own words. " +
        "Returns up to three rules, each with its document, line and similarity. Answer only from the rules returned, and cite each one you use as (document, line N). " +
        "If it returns abstained: true, the policies don't cover the question: say so plainly and don't guess or use general knowledge. Each company has its own rules, so never assume another company's. Changes nothing.",
      inputSchema: z.object({
        question: z.string().trim().min(3).max(500).describe("The user's question, in their own words."),
      }),
      outputSchema: z.object({
        abstained: z.boolean().describe("True when no rule was close enough: the policies don't cover the question."),
        threshold: z.number().describe("The lowest similarity accepted."),
        passages: z.array(
          z.object({
            document_id: z.string(),
            title: z.string(),
            line: z.number().int().describe("The line of the document the rule is on: cite it."),
            content: z.string().describe("The rule, word for word."),
            similarity: z.number().describe("1 is the same meaning, 0 unrelated."),
          }),
        ),
        message: z.string(),
      }),
      annotations: { title: "Search the company's sales policies", ...READ_ONLY },
    },
    embedding(tenant, "search_sales_policy", async ({ question }) => {
      const result = await searchPolicies((work) => data.run(work), org, embedder, question);
      const passages = result.passages.map((p) => ({ ...p, similarity: similarity(p.similarity) }));
      const message = result.abstained
        ? "No rule in this company's sales policies is close enough to this question. Tell the user the policies don't cover it, and suggest they ask their manager or an admin to add a rule. Don't guess an answer."
        : "Answer only from these rules, and cite each one you use as (document, line N).";
      const text = result.abstained
        ? `abstained: true. ${message}`
        : `${passages
            .map((p) => `- (${p.document_id}, line ${p.line}) [${p.title}, similarity ${p.similarity}]: ${p.content}`)
            .join("\n")}\n${message}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { abstained: result.abstained, threshold: result.threshold, passages, message },
      };
    }),
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find the signed-in company's products from a description of what the customer needs, matched by meaning against each product's description: for example 'something that has to stay in the fridge', 'a cheap staple for dal' or 'a cleaner for greasy pans'. " +
        "Returns up to `limit` products with name, category, list price (PKR), description and similarity, closest first. Mention only products it returns, and say why each fits from its description. If none comes back, say the catalogue has nothing close; don't suggest products it didn't return. For sales figures use answer_business_question. Changes nothing.",
      inputSchema: z.object({
        need: z.string().trim().min(3).max(300).describe("What the customer is looking for, in their own words."),
        limit: z.number().int().min(1).max(10).default(5).describe("Most products to return, 1 to 10. Defaults to 5."),
      }),
      outputSchema: z.object({
        abstained: z.boolean().describe("True when no product was close enough."),
        threshold: z.number(),
        products: z.array(
          z.object({
            product_id: z.number().int(),
            name: z.string(),
            category: z.string(),
            list_price: z.number(),
            description: z.string(),
            similarity: z.number(),
          }),
        ),
        message: z.string(),
      }),
      annotations: { title: "Find products by meaning", ...READ_ONLY },
    },
    embedding(tenant, "find_products", async ({ need, limit }) => {
      const [vector] = await embedder.embed([need]);
      const { nearest, embedded } = await data.run(async (query) => ({
        nearest: await nearestProducts(query, org, vector as number[], limit),
        embedded: await embeddedProductCount(query, org),
      }));
      const threshold = embedder.thresholds.product;
      const products = nearest.filter((p) => p.similarity >= threshold).map((p) => ({ ...p, similarity: similarity(p.similarity) }));
      const message = !embedded
        ? "This company's product descriptions haven't been prepared for search yet. Tell the user product search isn't set up for their company, and that an admin can ask their Stockroom contact to run it."
        : products.length
          ? "Mention only these products, and say why each fits from its description."
          : "No product in this company's catalogue is close enough. Tell the user so; don't suggest other products.";
      const text = products.length
        ? `${products.map((p) => `- ${p.name} (${p.category}, PKR ${p.list_price}, similarity ${p.similarity}): ${p.description}`).join("\n")}\n${message}`
        : `abstained: true. ${message}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: { abstained: products.length === 0, threshold, products, message },
      };
    }),
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Store one of the signed-in company's sales policy documents so search_sales_policy can find its rules. Put one rule on each line; lines starting with # are headings and are skipped. Each rule is cited by its line number, so keep the numbering the user's document has. " +
        `Sending a document_id that already exists replaces that whole document (its old rules are removed), so the server asks the user to confirm a replacement by typing the document_id (a form, or for clients without forms a confirmation token to send back with what the user typed). Limits: ${LIMITS.characters} characters, ${LIMITS.passages} rules, ${LIMITS.passageCharacters} characters per rule. ` +
        "Only company admins can use this; for anyone else it returns a 'Forbidden (403)' error and stores nothing.",
      inputSchema: z.object({
        document_id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes, such as 'delivery' or 'credit-terms'")
          .describe("A short id for the document, such as 'delivery' or 'returns'. Reusing an id replaces that document."),
        title: z.string().trim().min(1).max(200).describe("The document's title, such as 'Delivery policy'."),
        text: z.string().min(1).max(LIMITS.characters).describe("The document: one rule per line."),
        ...confirmationInputs,
      }),
      outputSchema: withConfirmation(z.object({
        document_id: z.string(),
        title: z.string(),
        version: z.number().int().describe("1 for a new document; one more each time it is replaced."),
        replaced: z.boolean(),
        rules: z.number().int().describe("How many rules were stored."),
        lines: z.array(z.number().int()).describe("The line number of each stored rule."),
      })),
      annotations: {
        title: "Add or replace a policy document",
        readOnlyHint: false,
        // Replacing a document removes its previous rules for good.
        destructiveHint: true,
        // The same document sent twice leaves the same rules (the version still counts up).
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited("add_policy_document", embedding(tenant, "add_policy_document", async ({ document_id, title, text, confirmation_token, confirm_text }, ctx) => {
      if (tenant.role !== "admin") return forbidden("add_policy_document", tenant.role, "add or replace policy documents");
      // Step 16: replacing an existing document removes its old rules for good,
      // so that case is confirmed. A new document needs no confirmation.
      const existing = await data.run((query) =>
        query<{ version: number }>("SELECT version FROM policy_documents WHERE org_id = $1 AND document_id = $2", [org, document_id]),
      );
      if (existing.length > 0) {
        const gate = await confirm(
          ctx,
          {
            tool: "add_policy_document",
            args: { document_id, title, text },
            word: document_id,
            summary: `The policy document ${document_id} (version ${existing[0]?.version ?? 1}) will be replaced: all its current rules are removed and the new text stored instead.`,
          },
          { confirmation_token, confirm_text },
        );
        if (!gate.proceed) return gate.result;
      }
      let doc;
      try {
        doc = await embedDocument(embedder, document_id, title, text);
      } catch (error) {
        if (error instanceof DocumentProblem) return toolError(`${error.message} Nothing was stored.`);
        throw error;
      }
      const version = await data.run((query) => replaceDocument(query, org, tenant.userId, doc), { write: true });
      const lines = doc.passages.map((p) => p.line);
      const structured = { document_id, title, version, replaced: version > 1, rules: lines.length, lines };
      return {
        content: [
          {
            type: "text",
            text: `${version > 1 ? `Replaced ${document_id} (now version ${version})` : `Added ${document_id}`}: ${lines.length} rules stored, on lines ${lines.join(", ")}. search_sales_policy finds them from now on.`,
          },
        ],
        structuredContent: structured,
      };
    })),
  );
}
