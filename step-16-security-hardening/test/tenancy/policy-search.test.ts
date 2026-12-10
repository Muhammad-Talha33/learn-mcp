import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, embedCompanyProducts, loadPolicySet, orgOf, policySets, seedCompany, sql } from "../mcp";
import { connectAs } from "../oauth";

// Search by meaning across companies (step 8): one company's search never
// returns another company's passage or product, in the same shared database
// (kept apart only by row-level security) or across the tenant router.
//
//   Imran  shared tier,     Chenab's policies  (reps may give 15 percent)
//   Javed  shared tier,     Potohar's policies (10 percent, nothing to new customers)
//   Kiran  enterprise tier, Potohar's policies in DEDICATED_DB_1
// Chenab's and Potohar's rules are worded differently throughout, so a
// passage's text says whose rule it is.


type Passage = { document_id: string; line: number; content: string };
type Search = { abstained: boolean; passages: Passage[] };

let imran = "";
let javed = "";
let kiran = "";
let imranOrg = "";
let javedOrg = "";
let kiranOrg = "";

const rulesOf = (set: "chenab" | "potohar") =>
  new Set(policySets[set].flatMap((file) => file.text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))));
const chenabRules = rulesOf("chenab");
const potoharRules = rulesOf("potohar");

/** Every question in the eval set, asked by everyone. */
const QUESTIONS = [
  "Can I give a brand new customer 15% off their first order?",
  "Who has to sign off if I want to give a shop 20 percent off?",
  "A shop wants to send back a block of cheese we delivered. Is that allowed?",
  "How long does a customer have to pay an invoice?",
  "What happens to a customer whose bill is two months late?",
  "Can I knock something off the price of cooking oil?",
  "How quickly does a customer get their money back after returning goods?",
  "What is the most a customer can owe us on credit?",
  "Do we charge late fees on overdue invoices?",
];

async function search(token: string, question: string): Promise<Search> {
  const result = await callTool(token, "search_sales_policy", { question });
  expect(result.isError ?? false, result.content[0]?.text).toBe(false);
  return result.structuredContent as Search;
}

beforeAll(async () => {
  imran = await connectAs("imran.search@example.com");
  imranOrg = await orgOf(imran);
  javed = await connectAs("javed.search@example.com");
  javedOrg = await orgOf(javed);
  kiran = await connectAs("kiran.search@example.com");
  kiranOrg = await orgOf(kiran);

  // Kiran's company moves to its own database, as npm run tenant:tier does.
  await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?1, 'enterprise', 'DEDICATED_DB_1')`)
    .bind(kiranOrg)
    .run();

  await loadPolicySet(imranOrg, "chenab");
  await loadPolicySet(javedOrg, "potohar");
  await loadPolicySet(kiranOrg, "potohar", "DEDICATED_DB_1");
  await seedCompany(imranOrg);
  await embedCompanyProducts(imranOrg);
}, 120_000);

describe("search_sales_policy across companies", () => {
  it("never returns another company's passage, for any question, in the shared database", async () => {
    for (const question of QUESTIONS) {
      for (const p of (await search(imran, question)).passages) expect(chenabRules.has(p.content), `Imran got: ${p.content}`).toBe(true);
      for (const p of (await search(javed, question)).passages) expect(potoharRules.has(p.content), `Javed got: ${p.content}`).toBe(true);
    }
  });

  it("gives each company its own rule for the same question", async () => {
    const question = "Can I give a brand new customer 15% off their first order?";
    const chenab = await search(imran, question);
    const potohar = await search(javed, question);
    expect(chenab.passages[0]).toMatchObject({ document_id: "discounts", line: 4 });
    expect(chenab.passages[0]?.content).toContain("at most 10 percent");
    expect(potohar.passages[0]).toMatchObject({ document_id: "discounts", line: 3 });
    expect(potohar.passages[0]?.content).toContain("no discount");
  });

  it("serves the enterprise company from its own database, and only its own rules", async () => {
    for (const question of QUESTIONS) {
      for (const p of (await search(kiran, question)).passages) expect(potoharRules.has(p.content), `Kiran got: ${p.content}`).toBe(true);
    }
    // Kiran's rules are in DEDICATED_DB_1 and nowhere in the shared database.
    const shared = await sql("SELECT 1 FROM policy_passages WHERE org_id = $1", [kiranOrg], { org: kiranOrg });
    expect(shared).toEqual([]);
    const own = await sql<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [kiranOrg], {
      org: kiranOrg,
      db: "DEDICATED_DB_1",
    });
    expect(own[0]?.n).toBe(15);
  });

  it("finds nothing for a company with no policies, rather than someone else's", async () => {
    const empty = await connectAs("lubna.search@example.com");
    const result = await search(empty, "Can I give a brand new customer 15% off their first order?");
    expect(result).toMatchObject({ abstained: true, passages: [] });
  });

  it("a company's new document is invisible to every other company", async () => {
    const rule = "1. Imran's customers may pay with mobile wallet transfers only.";
    const added = await callTool(imran, "add_policy_document", { document_id: "payments", title: "Payment methods", text: rule });
    expect(added.isError ?? false, added.content[0]?.text).toBe(false);
    const own = await search(imran, "Can customers pay with mobile wallet transfers?");
    expect(own.passages.map((p) => p.content)).toContain(rule);
    for (const token of [javed, kiran]) {
      const other = await search(token, "Can customers pay with mobile wallet transfers?");
      expect(other.passages.map((p) => p.content)).not.toContain(rule);
    }
  });
});

describe("find_products across companies", () => {
  it("never returns another company's products, and says so when the company has none embedded", async () => {
    const mine = await callTool(imran, "find_products", { need: "cheddar cheese kept refrigerated", limit: 10 });
    const ids = (mine.structuredContent as { products: { product_id: number }[] }).products.map((p) => p.product_id);
    expect(ids.length).toBeGreaterThan(0);
    const owned = await sql<{ product_id: string }>("SELECT product_id::text FROM products WHERE org_id = $1", [imranOrg], { org: imranOrg });
    for (const id of ids) expect(owned.map((r) => Number(r.product_id))).toContain(id);
    // Javed has no products at all: he gets "not set up", never Imran's cheese.
    const other = await callTool(javed, "find_products", { need: "cheddar cheese kept refrigerated" });
    expect(other.structuredContent).toMatchObject({ abstained: true, products: [] });
  });
});
