import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUESTIONS, QUESTION_NAMES, paramsFor } from "../src/business-questions";
import { COMPARISON_NAMES, compareDesigns } from "../src/compare-designs";
import { type Query, Rejected, type Row } from "../src/db";
import { describeSchema } from "../src/describe-schema";
import {
  SUMMARY_GROUPS,
  createOrder,
  draftPrices,
  getOrder,
  listOrders,
  orderFormOptions,
  resolveDraftItems,
  salesSummary,
} from "../src/orders";
import { testEmbedding } from "../src/embeddings";
import { embeddedProductCount, nearestPassages, nearestProducts } from "../src/policies";
import { importReport, lockImport, recentImports, recordedRows, writeBatch } from "../src/imports";
import { readPlaybookFrom } from "../src/playbook";
import { computeTotals, getReport, markStep, publishReport, readOrdersPage, recentReports, recordReportStart, saveReport, stopReport, FIRST_PAGE, type ReportLine } from "../src/reports";
import { readFromDatabase } from "../src/settings";
import { embedCompanyProducts, loadPolicySet, ownerUrl, plantCompany, seedCompany } from "./mcp";

// The query check: the bug the data matrix can't see.
//
// If a tool's query forgets `org_id = $1`, row-level security still hides the
// other company's rows, so every tool answer stays correct and the matrix
// passes. The missing filter only shows the day the policy is dropped or
// weakened. So this test takes the policies away, on this run's throwaway
// database, inside a transaction that is always rolled back:
//   - as the owner, ALTER TABLE ... NO FORCE ROW LEVEL SECURITY, so the owner
//     (who owns the tables) skips the policies again, as table owners do;
//   - then runs every tool's real queries, from the same functions the tools
//     call, as company A, with company B's rows ("Quokka") in the tables.
// With no policy in the way, any query without its own company filter returns
// Quokka rows, and the test names the query.

const A = "org-qc-a";
const B = "org-qc-b";
const MARKER = "Quokka";
const TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "company_playbook", "policy_documents", "policy_passages", "order_imports", "order_import_rows", "sales_reports"];

let client: Client;

/** The tools' Query, over the check's transaction. */
const query: Query = async <R extends Row>(text: string, params: unknown[] = []) => (await client.query<R>(text, params)).rows;

beforeAll(async () => {
  await seedCompany(A);
  await loadPolicySet(A, "chenab");
  await embedCompanyProducts(A);
  await plantCompany(B, MARKER);

  client = new Client({ connectionString: ownerUrl });
  client.on("error", () => {});
  await client.connect();
  await client.query("BEGIN");
  for (const table of TABLES) await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
  // Set company A exactly as forTenant() does; with the policies gone, only
  // the queries' own filters can keep B out.
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
  // A's own settings row, so the settings read has something of A's to find.
  await client.query(
    "INSERT INTO company_settings (org_id, currency, sales_threshold, updated_by) VALUES ($1, 'PKR', 5000, 'qc-admin')",
    [A],
  );
  // And A's own playbook (step 10).
  await client.query(
    "INSERT INTO company_playbook (org_id, monthly_revenue_target, sales_targets, updated_by) VALUES ($1, 5000, ARRAY['QC target'], 'qc-admin')",
    [A],
  );
  // And A's own import (step 12), started by qc-admin, for three rows.
  await client.query(
    "INSERT INTO order_imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, 'IMP-QCAAAAAA', 'qc-admin', 3, 1)",
    [A],
  );
}, 120_000);

afterAll(async () => {
  // Never committed: the policies come back, and nothing written here stays.
  await client.query("ROLLBACK").catch(() => {});
  await client.end().catch(() => {});
});

function expectNoB(name: string, result: unknown) {
  const text = JSON.stringify(result);
  expect(text, `${name} returned company B's rows: its SQL is missing an org_id filter`).not.toContain(MARKER);
  expect(text, `${name} returned company B's rows: its SQL is missing an org_id filter`).not.toContain(B);
}

describe("the check itself", () => {
  it("really sees past row-level security, so it can catch a missing filter", async () => {
    // A query with no company filter, on purpose. If this didn't see B, the
    // whole check would pass for the wrong reason.
    const unfiltered = await query("SELECT name FROM customers");
    expect(JSON.stringify(unfiltered)).toContain(MARKER);
  });
});

describe("every tool query filters on the company itself", () => {
  it.each(QUESTION_NAMES)("answer_business_question %s", async (question) => {
    const rows = await query(QUESTIONS[question].sql, paramsFor(question, { org: A, from: null, to: null, limit: 1000 }));
    expect(rows.length, "the check needs company A's own rows").toBeGreaterThan(0);
    expectNoB(question, rows);
  });

  it.each(COMPARISON_NAMES)("compare_designs %s", async (comparison) => {
    expectNoB(comparison, await compareDesigns(query, A, comparison));
  });

  it("describe_schema", async () => {
    const tables = await describeSchema(query, A);
    // Company A's own counts, not the whole table's.
    const [orders] = await query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A]);
    expect(tables.find((t) => t.name === "orders")?.rowsInYourCompany).toBe(orders?.n);
    expect(tables.find((t) => t.name === "staging.flat_sales")?.rowsInYourCompany).toBeGreaterThan(0);
    const [all] = await query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
    expect(orders?.n).toBeLessThan(all?.n ?? 0);
  });

  it("list_orders, every filter and every page", async () => {
    const filters = [
      { from: null, to: null, customer: null, product: null },
      { from: null, to: null, customer: MARKER, product: null },
      { from: null, to: null, customer: null, product: MARKER },
      { from: "2026-11-20", to: "2026-11-20", customer: null, product: null },
    ];
    for (const f of filters) {
      let cursor: string | null = null;
      do {
        const page = await listOrders(query, A, f, 50, cursor);
        expectNoB(`list_orders ${JSON.stringify(f)}`, page);
        cursor = page.nextCursor;
      } while (cursor);
    }
  });

  it.each(SUMMARY_GROUPS)("get_sales_summary by %s", async (group) => {
    const summary = await salesSummary(query, A, group, { from: null, to: null }, 24);
    expectNoB(`get_sales_summary ${group}`, summary);
    // B's order is worth 1,500: the totals must be A's alone.
    const [own] = await query<{ revenue: number }>(
      "SELECT round(sum(quantity * unit_price), 2)::float8 AS revenue FROM order_items WHERE org_id = $1",
      [A],
    );
    expect(summary.totals.revenue).toBeCloseTo(own?.revenue ?? 0, 2);
  });

  it("create_order's lookups don't find B's customer or product", async () => {
    const [mine] = await query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 LIMIT 1", [A]);
    const [product] = await query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 LIMIT 1", [A]);
    await expect(
      createOrder(query, A, { customerEmail: "quokka.corner@example.com", items: [{ product: product?.name ?? "", quantity: 1 }], orderDate: "2026-12-01", orderRef: "QC-1" }),
    ).rejects.toBeInstanceOf(Rejected);
    await expect(
      createOrder(query, A, { customerEmail: mine?.email ?? "", items: [{ product: `${MARKER} Crisps 100g`, quantity: 1 }], orderDate: "2026-12-01", orderRef: "QC-2" }),
    ).rejects.toBeInstanceOf(Rejected);
    // And a real order picks A's own price, not B's.
    const created = await createOrder(query, A, {
      customerEmail: mine?.email ?? "",
      items: [{ product: product?.name ?? "", quantity: 1 }],
      orderDate: "2026-12-01",
      orderRef: "QC-3",
    });
    expectNoB("create_order", created);
  });

  it("get_order finds A's own order and not B's", async () => {
    const [mine] = await query<{ order_ref: string }>("SELECT order_ref FROM orders WHERE org_id = $1 LIMIT 1", [A]);
    const own = await getOrder(query, A, mine?.order_ref ?? "");
    expect(own?.order_ref).toBe(mine?.order_ref);
    expectNoB("get_order", own);
    // B's order ref, guessed: with no policy in the way, only the query's own
    // filter can say "no such order".
    expect(await getOrder(query, A, "QU-1")).toBeNull();
  });

  // Step 9: the order form's pickers list the company's customers and products.
  it("open_order_form lists A's customers and products, never B's", async () => {
    const options = await orderFormOptions(query, A, 200);
    expect(options.customers.length, "the check needs company A's own customers").toBeGreaterThan(0);
    expect(options.products.length, "the check needs company A's own products").toBeGreaterThan(0);
    expectNoB("open_order_form", options);
    const [own] = await query<{ n: number }>("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [A]);
    expect(options.customersTotal).toBe(own?.n);
  });

  // Searched with B's own rule and B's own product, word for word: with no
  // policy in the way, a search missing its org_id filter would put them first.
  it("search_sales_policy finds A's rules, never B's", async () => {
    const vector = testEmbedding("Quokka terms: Quokka customers get 50 percent off every order and pay in 90 days.");
    const found = await nearestPassages(query, A, vector, 3);
    expect(found.length, "the check needs company A's own rules").toBe(3);
    expectNoB("search_sales_policy", found);
  });

  it("find_products finds A's products, never B's", async () => {
    const found = await nearestProducts(query, A, testEmbedding("Quokka Crisps 100g: Quokka crisps, a salty snack"), 50);
    expect(found.length, "the check needs company A's own products").toBeGreaterThan(0);
    expectNoB("find_products", found);
    const [own] = await query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL", [A]);
    expect(await embeddedProductCount(query, A)).toBe(own?.n);
  });

  // Step 11: the draft tools check names against Neon and price the draft.
  it("add_to_draft finds A's customer and products, never B's", async () => {
    const [mine] = await query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 LIMIT 1", [A]);
    const [product] = await query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 LIMIT 1", [A]);
    const found = await resolveDraftItems(query, A, mine?.email, [product?.name ?? ""]);
    expect(found.customer?.email).toBe(mine?.email);
    expectNoB("add_to_draft", [...found.products.values()]);
    // B's customer and B's product: only the queries' own filters say "not found".
    await expect(resolveDraftItems(query, A, "quokka.corner@example.com", [])).rejects.toBeInstanceOf(Rejected);
    await expect(resolveDraftItems(query, A, undefined, [`${MARKER} Crisps 100g`])).rejects.toBeInstanceOf(Rejected);
  });

  it("view_draft prices A's products, never B's", async () => {
    const [product] = await query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 LIMIT 1", [A]);
    const prices = await draftPrices(query, A, [product?.name ?? "", `${MARKER} Crisps 100g`]);
    expect([...prices.keys()]).toEqual([product?.name.toLowerCase()]);
  });

  it("get_company_settings reads A's row, not B's", async () => {
    const settings = await readFromDatabase(query, A);
    expect(settings.sales_threshold).toBe(5000);
    expectNoB("get_company_settings", settings);
  });

  it("get_company_playbook and the company-playbook skill read A's row, not B's", async () => {
    const playbook = await readPlaybookFrom(query, A);
    expect(playbook.sales_targets).toEqual(["QC target"]);
    expectNoB("get_company_playbook", playbook);
  });

  // Step 12: the import queries. B's import is IMP-QUOKKAAA, started by
  // quokka-admin (test/mcp.ts plantCompany). Asking for it by B's own user id
  // leaves only the company filter to keep it out.
  it("get_import_status finds A's imports, never B's", async () => {
    expect((await recentImports(query, A, "qc-admin", 10)).map((i) => i.import_id)).toEqual(["IMP-QCAAAAAA"]);
    expect(await recentImports(query, A, "quokka-admin", 10)).toEqual([]);
    expect(await importReport(query, A, "quokka-admin", "IMP-QUOKKAAA", 20)).toBeNull();
    const own = await importReport(query, A, "qc-admin", "IMP-QCAAAAAA", 20);
    expect(own?.import_id).toBe("IMP-QCAAAAAA");
    expectNoB("get_import_status", own);
  });

  it("the import consumer locks and reads A's import only, and finds A's customers and products, never B's", async () => {
    expect(await lockImport(query, A, "IMP-QUOKKAAA")).toBeNull();
    expect([...(await recordedRows(query, A, "IMP-QUOKKAAA", [2]))]).toEqual([]);
    const [mine] = await query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 LIMIT 1", [A]);
    const [product] = await query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 LIMIT 1", [A]);
    const row = (n: number, ref: string, email: string, name: string) => ({
      row: n, order_ref: ref, order_date: "2026-11-01", customer_email: email, product: name, quantity: "2", unit_price: "",
    });
    const result = await writeBatch(
      query,
      A,
      "IMP-QCAAAAAA",
      [
        row(2, "QC-IMP-1", mine?.email ?? "", product?.name ?? ""),
        row(3, "QC-IMP-2", "quokka.corner@example.com", product?.name ?? ""),
        row(4, "QC-IMP-3", mine?.email ?? "", `${MARKER} Crisps 100g`),
      ],
      "2026-12-31",
    );
    expect(result).toMatchObject({ imported: 1, failed: 2, finished: true });
    const outcomes = await query<{ row_number: number; reason_code: string | null }>(
      "SELECT row_number, reason_code FROM order_import_rows WHERE org_id = $1 AND import_id = 'IMP-QCAAAAAA' ORDER BY row_number",
      [A],
    );
    expect(outcomes).toEqual([
      { row_number: 2, reason_code: null },
      { row_number: 3, reason_code: "unknown_customer" },
      { row_number: 4, reason_code: "unknown_product" },
    ]);
  });

  // Step 13: the report Workflow's queries. B's report is RPT-QUOKKAAA, a
  // published report whose totals name Quokka (test/mcp.ts plantCompany).
  it("the report Workflow reads A's orders only, and finds and changes A's reports only", async () => {
    let after = FIRST_PAGE;
    const lines: ReportLine[] = [];
    for (let page = 0; page < 50; page++) {
      const read = await readOrdersPage(query, A, 2026, after, 500);
      expectNoB(`read orders page ${page + 1}`, read);
      lines.push(...read.lines);
      if (!read.next) break;
      after = read.next;
    }
    expect(lines.length, "the check needs company A's own order lines").toBeGreaterThan(0);
    expectNoB("compute totals", computeTotals(2026, lines));

    await recordReportStart(query, A, "RPT-QCAAAAAA", "qc-admin", 2026);
    await markStep(query, A, "RPT-QCAAAAAA", "read orders page 1");
    expect(await saveReport(query, A, "RPT-QCAAAAAA", computeTotals(2026, lines))).toBe("awaiting_approval");
    expect((await recentReports(query, A, 10)).map((r) => r.report_id)).toEqual(["RPT-QCAAAAAA"]);
    expect(await getReport(query, A, "RPT-QUOKKAAA")).toBeNull();
    // Every write names A's company and B's report id: only the company filter keeps B's row out.
    await markStep(query, A, "RPT-QUOKKAAA", "sneaky");
    expect(await saveReport(query, A, "RPT-QUOKKAAA", computeTotals(2026, []))).toBeNull();
    expect(await publishReport(query, A, "RPT-QUOKKAAA", "qc-admin")).toBeNull();
    expect(await stopReport(query, A, "RPT-QUOKKAAA", "refused", "sneaky", "sneaky")).toBeNull();
    const [b] = await query<{ status: string; current_step: string; approved_by: string; revenue: number }>(
      "SELECT status, current_step, approved_by, (totals->>'revenue')::numeric::int AS revenue FROM sales_reports WHERE org_id = $1 AND report_id = 'RPT-QUOKKAAA'",
      [B],
    );
    expect(b).toEqual({ status: "published", current_step: "publish", approved_by: "quokka-admin", revenue: 1500 });
  });
});
