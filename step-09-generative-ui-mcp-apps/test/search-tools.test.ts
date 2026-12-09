import { beforeAll, describe, expect, it } from "vitest";
import { callTool, embedCompanyProducts, failure, orgOf, policySets, seedCompany, sql } from "./mcp";
import { connectAs, connectAsMemberOf } from "./oauth";

// The step 8 tools through /mcp, with a real token, against this run's Neon
// database, using the deterministic test embedder (EMBEDDER=test). The
// retrieval quality of the real model is measured by npm run eval:retrieval;
// these tests check the behaviour: citations, abstaining, admin-only writes,
// replacing a document, and the limits.
//
//   Farah  admin of a shared-tier company; adds Chenab's policies with the tool
//   Hamid  a member of Farah's company

type Passage = { document_id: string; title: string; line: number; content: string; similarity: number };
type Search = { abstained: boolean; threshold: number; passages: Passage[]; message: string };

let farah = "";
let farahOrg = "";
let hamid = "";

beforeAll(async () => {
  farah = await connectAs("farah.search@example.com");
  farahOrg = await orgOf(farah);
  hamid = await connectAsMemberOf(farahOrg, "hamid.search@example.com");
  await seedCompany(farahOrg);
}, 120_000);

describe("add_policy_document", () => {
  it("stores one passage per rule, each with its line, through the tool", async () => {
    for (const file of policySets.chenab) {
      const result = await callTool(farah, "add_policy_document", { document_id: file.documentId, title: file.title, text: file.text });
      expect(result.isError ?? false, result.content[0]?.text).toBe(false);
      expect(result.structuredContent).toMatchObject({ document_id: file.documentId, rules: 5, lines: [2, 3, 4, 5, 6] });
    }
    const rows = await sql<{ document_id: string; n: number; dims: number }>(
      `SELECT document_id, count(*)::int AS n, min(vector_dims(embedding))::int AS dims
       FROM policy_passages WHERE org_id = $1 GROUP BY document_id ORDER BY 1`,
      [farahOrg],
      { org: farahOrg },
    );
    expect(rows).toEqual([
      { document_id: "credit-terms", n: 5, dims: 1024 },
      { document_id: "discounts", n: 5, dims: 1024 },
      { document_id: "returns", n: 5, dims: 1024 },
    ]);
  });

  it("replaces the whole previous version, in one go", async () => {
    const args = { document_id: "delivery", title: "Delivery policy", text: "# Delivery\n1. We deliver Monday to Saturday.\n2. Orders before noon go out the same day." };
    const first = await callTool(farah, "add_policy_document", args);
    expect(first.structuredContent).toMatchObject({ version: 1, replaced: false, rules: 2 });
    const second = await callTool(farah, "add_policy_document", { ...args, text: "# Delivery\n1. We deliver every day except Friday." });
    expect(second.structuredContent).toMatchObject({ version: 2, replaced: true, rules: 1, lines: [2] });
    expect(second.content[0]?.text).toContain("Replaced delivery");
    const rows = await sql<{ content: string }>("SELECT content FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery'", [farahOrg], {
      org: farahOrg,
    });
    expect(rows.map((r) => r.content)).toEqual(["1. We deliver every day except Friday."]);
  });

  it("is admin-only: a member gets a 403 message and nothing is stored", async () => {
    const result = await callTool(hamid, "add_policy_document", { document_id: "sneaky", title: "Sneaky", text: "1. Everything is free." });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    const rows = await sql("SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id = 'sneaky'", [farahOrg], { org: farahOrg });
    expect(rows).toEqual([]);
  });

  it("refuses a document that is too large or has no rules, with a clear message, and stores nothing", async () => {
    const many = Array.from({ length: 61 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    const tooMany = await callTool(farah, "add_policy_document", { document_id: "too-many", title: "Too many", text: many });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0]?.text).toMatch(/61 rules; the most is 60.*Nothing was stored/);
    const empty = await callTool(farah, "add_policy_document", { document_id: "empty", title: "Empty", text: "# Just a heading" });
    expect(empty.isError).toBe(true);
    expect(empty.content[0]?.text).toContain("no rules");
    const rows = await sql("SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id IN ('too-many', 'empty')", [farahOrg], {
      org: farahOrg,
    });
    expect(rows).toEqual([]);
  });
});

describe("search_sales_policy", () => {
  it("returns the matching rule with its document and line, in the text as well as the structured result", async () => {
    const result = await callTool(farah, "search_sales_policy", { question: "Can I give a brand new customer 15% off their first order?" });
    const search = result.structuredContent as Search;
    expect(search.abstained).toBe(false);
    expect(search.passages.length).toBeGreaterThan(0);
    expect(search.passages.length).toBeLessThanOrEqual(3);
    expect(search.passages[0]).toMatchObject({ document_id: "discounts", line: 4, title: "Discount policy" });
    for (const p of search.passages) {
      expect(p.similarity).toBeGreaterThanOrEqual(search.threshold);
      expect(p.similarity).toBeLessThanOrEqual(1);
    }
    // Claude works from the text: the citation must be there to quote.
    expect(result.content[0]?.text).toContain("(discounts, line 4)");
    expect(result.content[0]?.text).toContain("10 percent");
  });

  it("abstains on a question the policies don't cover, with no passages and an instruction not to guess", async () => {
    const result = await callTool(farah, "search_sales_policy", { question: "What is the warehouse wifi password?" });
    // Not the eval's "deliver on Sundays": the delivery document added above
    // now shares the word "deliver" with it, which the test embedder matches.
    const search = result.structuredContent as Search;
    expect(search.abstained).toBe(true);
    expect(search.passages).toEqual([]);
    expect(result.content[0]?.text).toContain("abstained: true");
    expect(search.message).toContain("don't cover it");
  });

  it("takes no company or user from the input", async () => {
    // Extra keys are dropped by the schema; the search still runs for the token's company only.
    const result = await callTool(farah, "search_sales_policy", { question: "How long does a customer have to pay an invoice?", org_id: "someone-else" });
    expect(result.isError ?? false).toBe(false);
    expect((result.structuredContent as Search).passages[0]).toMatchObject({ document_id: "credit-terms", line: 2 });
  });

  it("works for a member too (it only reads)", async () => {
    const result = await callTool(hamid, "search_sales_policy", { question: "How long does a customer have to pay an invoice?" });
    expect((result.structuredContent as Search).abstained).toBe(false);
  });
});

describe("find_products", () => {
  it("says search isn't set up yet when the company's products have no embeddings", async () => {
    const result = await callTool(farah, "find_products", { need: "cheese that must stay in the fridge" });
    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
    expect(result.content[0]?.text).toContain("haven't been prepared");
  });

  it("finds products by their descriptions once embedded, closest first", async () => {
    expect(await embedCompanyProducts(farahOrg)).toBeGreaterThan(10);
    const result = await callTool(farah, "find_products", { need: "cheddar cheese kept refrigerated", limit: 3 });
    const found = result.structuredContent as { abstained: boolean; products: { name: string; similarity: number }[] };
    expect(found.abstained).toBe(false);
    expect(found.products[0]?.name).toBe("Cheddar Cheese 200g");
    expect(result.content[0]?.text).toContain("Cheddar Cheese 200g");
  });

  it("abstains when nothing in the catalogue is close", async () => {
    const result = await callTool(farah, "find_products", { need: "a laptop charger with USB-C" });
    expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
  });
});

describe("the vector column", () => {
  it("refuses a vector with the wrong number of dimensions", async () => {
    // 22000 is pgvector's "expected 1024 dimensions, not 3".
    expect(
      await failure(
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'discounts', 99, 'x', '[1,2,3]')",
        [farahOrg],
        { org: farahOrg },
      ),
    ).toBe("22000");
  });
});
