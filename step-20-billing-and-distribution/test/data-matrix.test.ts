import { beforeAll, describe, expect, it } from "vitest";
import { callTool, embedCompanyProducts, failure, loadPolicySet, orgOf, plantCompany, plantEvents, rpc, seedCompany, sql } from "./mcp";
import { connectAs } from "./oauth";

// The data matrix (book lesson 19.12): act as one company against every table
// and every tool, and find nothing of another company's. Two companies:
//   A ("Aleem"): the demo sales;
//   B ("Zebra"): one row in every table, each named "Zebra...", so any leak of
//                B's data shows up as the word Zebra in A's results.
// The table half runs as stockroom_app, the role the Worker uses through
// Hyperdrive, so it tests the real policies and grants, not the tools.
// test/query-check.test.ts covers the one bug this matrix can't see.

const TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "company_playbook", "policy_documents", "policy_passages", "order_imports", "order_import_rows", "sales_reports", "event_counters", "event_outbox", "event_subscribers", "audit_log"] as const;
const WRITABLE = ["categories", "customers", "products", "orders", "order_items", "company_settings", "company_playbook", "policy_documents", "policy_passages", "order_imports", "order_import_rows", "sales_reports", "event_counters", "event_outbox", "event_subscribers", "audit_log"] as const;
const MARKER = "Zebra";
const RLS_VIOLATION = "42501"; // also "permission denied", the same SQLSTATE

let tokenA = "";
let tokenB = "";
let orgA = "";
let orgB = "";
/** One of B's rows from each table, for the write attempts. */
let b: { category_id: string; customer_id: string; product_id: string; order_id: string } = {
  category_id: "",
  customer_id: "",
  product_id: "",
  order_id: "",
};

const asA = { org: "", as: "connector" as const };

beforeAll(async () => {
  tokenA = await connectAs("aleem@example.com");
  orgA = await orgOf(tokenA);
  tokenB = await connectAs("zebra@example.com");
  orgB = await orgOf(tokenB);
  asA.org = orgA;
  await seedCompany(orgA);
  // A changes one setting through the tool, so A has a settings row of its own.
  const changed = await callTool(tokenA, "update_company_settings", { sales_threshold: 250000 });
  if (changed.isError) throw new Error(`update_company_settings: ${changed.content[0]?.text}`);
  // And a playbook of its own (step 10), through the admin tool.
  const playbook = await callTool(tokenA, "update_company_playbook", { monthly_revenue_target: 900000, sign_off_steps: ["Aleem's manager signs off"] });
  if (playbook.isError) throw new Error(`update_company_playbook: ${playbook.content[0]?.text}`);
  // A's policies and product embeddings, so every search has A's rows to find.
  await loadPolicySet(orgA, "chenab");
  await embedCompanyProducts(orgA);
  // An import of A's own (step 12), recorded as the consumer would record it,
  // so get_import_status and the import tables have A's rows to find.
  const userA = (await callTool(tokenA, "whoami")).structuredContent?.userId as string;
  await sql("INSERT INTO order_imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, 'IMP-AAAAAAAA', $2, 1, 1)", [orgA, userA], { org: orgA });
  await sql(
    "INSERT INTO order_import_rows (org_id, import_id, row_number, status, order_ref, reason_code, reason) VALUES ($1, 'IMP-AAAAAAAA', 2, 'failed', 'AL-9', 'unknown_customer', 'no customer with that email')",
    [orgA],
    { org: orgA },
  );
  // A report of A's own (step 13), saved and waiting for approval, as the
  // Workflow's save step leaves it, so get_report_status has A's run to find.
  await sql(
    `INSERT INTO sales_reports (org_id, report_id, year, started_by, status, current_step, totals, saved_at)
     VALUES ($1, 'RPT-AAAAAAAA', 2026, $2, 'awaiting_approval', 'wait for approval', $3::jsonb, now())`,
    [orgA, userA, JSON.stringify({ year: 2026, revenue: 1, orders: 1, units: 1, by_month: [{ month: "2026-01", revenue: 1, orders: 1 }], by_product: [{ product: "Aleem Tea", revenue: 1, units: 1 }], products: 1, by_customer: [{ customer: "Aleem Store", revenue: 1, orders: 1 }], customers: 1 })],
    { org: orgA },
  );
  // An event of A's own (step 15), so the event tables and list_recent_events have A's rows to find.
  await plantEvents(orgA, "Aleem Store", "AL-1", userA);
  await plantCompany(orgB, MARKER);
  const [ids] = await sql<typeof b>(
    `SELECT c.category_id::text, cu.customer_id::text, p.product_id::text, o.order_id::text
     FROM categories c, customers cu, products p, orders o
     WHERE c.org_id = $1 AND cu.org_id = $1 AND p.org_id = $1 AND o.org_id = $1`,
    [orgB],
    { org: orgB },
  );
  if (!ids) throw new Error("company B not planted");
  b = ids;
}, 120_000);

describe("the connector role", () => {
  it("has no BYPASSRLS and no other power beyond its grants", async () => {
    const [role] = await sql<Record<string, boolean>>(
      `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
       FROM pg_roles WHERE rolname = 'stockroom_app'`,
    );
    expect(role).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolcanlogin: true,
    });
    // Nor does it inherit them: it is a member of no role at all, so it can't
    // be in neon_superuser.
    const memberOf = await sql(
      `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
       WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = 'stockroom_app')`,
    );
    expect(memberOf).toEqual([]);
  });

  it("is who the Worker connects as", async () => {
    const [me] = await sql<{ current_user: string }>("SELECT current_user", [], { as: "connector" });
    expect(me?.current_user).toBe("stockroom_app");
  });

  it("can't change the schema", async () => {
    expect(await failure("CREATE TABLE public.sneaky (id int)", [], { as: "connector" })).toBe("42501");
    expect(await failure("CREATE TABLE staging.sneaky (id int)", [], { as: "connector" })).toBe("42501");
    expect(await failure("ALTER TABLE orders ADD COLUMN sneaky int", [], { as: "connector" })).toBe("42501");
    expect(await failure("ALTER TABLE orders DISABLE ROW LEVEL SECURITY", [], { as: "connector" })).toBe("42501");
    expect(await failure("DROP POLICY tenant_isolation ON orders", [], { as: "connector" })).toBe("42501");
  });

  it("can't read the migrations table or run the seed function", async () => {
    expect(await failure("SELECT * FROM schema_migrations", [], { as: "connector" })).toBe("42501");
    expect(await failure("SELECT copy_demo_sales('org-sneaky')", [], { as: "connector" })).toBe("42501");
  });
});

describe("what row-level security doesn't cover (lesson 19.10)", () => {
  it("lets neither role TRUNCATE a business table", async () => {
    const rows = await sql<{ table: string; connector: boolean; owner: boolean }>(
      `SELECT t AS table,
              has_table_privilege('stockroom_app', t, 'TRUNCATE') AS connector,
              has_table_privilege(current_user, t, 'TRUNCATE') AS owner
       FROM unnest($1::text[]) AS t`,
      [TABLES],
    );
    for (const row of rows) expect(row, row.table).toEqual({ table: row.table, connector: false, owner: false });
    expect(await failure("TRUNCATE orders CASCADE", [], { as: "connector" })).toBe("42501");
  });

  it("has no SECURITY DEFINER function the connector can run", async () => {
    const definers = await sql(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'staging') AND p.prosecdef
         AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
    );
    expect(definers).toEqual([]);
  });

  it("has no view the connector can read unless it is security_invoker, and no materialized view", async () => {
    const views = await sql(
      `SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')
         AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
         AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY(c.reloptions), false))`,
    );
    expect(views).toEqual([]);
  });
});

describe("the policies on every table", () => {
  it("are enabled and forced, with a WITH CHECK as strict as USING", async () => {
    const rows = await sql<{ table: string; enabled: boolean; forced: boolean; policies: number; weak: number }>(
      `SELECT n.nspname || '.' || c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname) AS policies,
              (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname
                 AND (p.with_check IS NULL OR p.with_check <> p.qual OR p.qual NOT LIKE '%app.tenant_id%'
                      OR p.permissive <> 'PERMISSIVE' OR p.cmd <> 'ALL')) AS weak
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE (n.nspname, c.relname) IN (('public','categories'),('public','customers'),('public','products'),
                                        ('public','orders'),('public','order_items'),('staging','flat_sales'),
                                        ('public','company_settings'),('public','company_playbook'),('public','policy_documents'),('public','policy_passages'),
                                        ('public','order_imports'),('public','order_import_rows'),('public','sales_reports'),
                                        ('public','event_counters'),('public','event_outbox'),('public','event_subscribers'),
                                        ('public','audit_log'))
       ORDER BY 1`,
    );
    expect(rows.length).toBe(TABLES.length);
    for (const row of rows) expect(row, row.table).toEqual({ table: row.table, enabled: true, forced: true, policies: 1, weak: 0 });
  });

  it("cover every table that has an org_id, including ones added later", async () => {
    const unprotected = await sql(
      `SELECT c.table_schema, c.table_name FROM information_schema.columns c
       JOIN pg_class k ON k.relname = c.table_name
       JOIN pg_namespace n ON n.oid = k.relnamespace AND n.nspname = c.table_schema
       WHERE c.column_name = 'org_id' AND c.table_schema IN ('public', 'staging')
         AND NOT (k.relrowsecurity AND k.relforcerowsecurity)`,
    );
    expect(unprotected).toEqual([]);
  });
});

describe.each(TABLES)("%s, as company A through stockroom_app", (table) => {
  it("shows A's own rows and none of B's", async () => {
    const orgs = await sql<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM ${table} GROUP BY org_id`, [], asA);
    expect(orgs.map((r) => r.org_id)).toEqual([orgA]);
    expect(orgs[0]?.n).toBeGreaterThan(0);
    const named = await sql(`SELECT 1 FROM ${table} WHERE org_id = $1`, [orgB], asA);
    expect(named).toEqual([]);
  });

  it("shows nothing at all when no company is set (fails closed)", async () => {
    const [none] = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`, [], { as: "connector" });
    expect(none?.n).toBe(0);
    const [empty] = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`, [], { as: "connector", org: "" });
    expect(empty?.n).toBe(0);
  });

  it("can't change or delete B's rows", async () => {
    if (table === "staging.flat_sales") {
      // The connector may only read the spreadsheet.
      expect(await failure(`DELETE FROM ${table} WHERE org_id = $1`, [orgB], asA)).toBe("42501");
      return;
    }
    if (table === "order_import_rows" || table === "audit_log") {
      // A row's outcome, and an audit entry (step 16), are recorded once: the connector can neither change nor delete them.
      expect(await failure(`DELETE FROM ${table} WHERE org_id = $1`, [orgB], asA)).toBe("42501");
      expect(await failure(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [orgB], asA)).toBe("42501");
      return;
    }
    if (table === "company_settings" || table === "company_playbook" || table === "order_imports" || table === "sales_reports" || table === "event_counters") {
      // Settings, playbooks, imports, reports and event counters are changed, never deleted: the connector has no DELETE at all.
      expect(await failure(`DELETE FROM ${table} WHERE org_id = $1`, [orgB], asA)).toBe("42501");
      const updated = await sql(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1 RETURNING 1`, [orgB], asA);
      expect(updated).toEqual([]);
      return;
    }
    const updated = await sql(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1 RETURNING 1`, [orgB], asA);
    expect(updated).toEqual([]);
    const deleted = await sql(`DELETE FROM ${table} WHERE org_id = $1 RETURNING 1`, [orgB], asA);
    expect(deleted).toEqual([]);
  });
});

describe.each(WRITABLE)("writing B's rows into %s as company A", (table) => {
  // Every insert names B's company and points only at B's rows, so nothing
  // but the policy's WITH CHECK can refuse it.
  const inserts: Record<(typeof WRITABLE)[number], [string, () => unknown[]]> = {
    categories: ["INSERT INTO categories (org_id, name, tax_rate) VALUES ($1, 'Sneaky', 0.1)", () => [orgB]],
    customers: [
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Sneaky', 'sneaky@example.com', 'Quetta')",
      () => [orgB],
    ],
    products: ["INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, 'Sneaky', 1)", () => [orgB, b.category_id]],
    orders: [
      "INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'SNEAKY-1', $2, DATE '2026-12-01')",
      () => [orgB, b.customer_id],
    ],
    order_items: [
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 99, 1)",
      () => [orgB, b.order_id, b.product_id],
    ],
    // PostgreSQL checks the policy before the primary key, so this is refused
    // by WITH CHECK even though B already has a row.
    company_settings: [
      "INSERT INTO company_settings (org_id, currency, updated_by) VALUES ($1, 'EUR', 'sneaky')",
      () => [orgB],
    ],
    company_playbook: [
      "INSERT INTO company_playbook (org_id, sales_targets, updated_by) VALUES ($1, ARRAY['Sneaky'], 'sneaky')",
      () => [orgB],
    ],
    policy_documents: ["INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'sneaky', 'Sneaky', 'sneaky')", () => [orgB]],
    // Into B's own document, with a valid 1,024-number vector, so only the policy can refuse it.
    policy_passages: [
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'zebra-terms', 99, 'Sneaky', array_fill(0.1::real, ARRAY[1024])::vector)",
      () => [orgB],
    ],
    // Imports (step 12): a new import for B, and an outcome inside B's own import.
    order_imports: [
      "INSERT INTO order_imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, 'IMP-SNEAKYAA', 'sneaky', 1, 1)",
      () => [orgB],
    ],
    order_import_rows: [
      "INSERT INTO order_import_rows (org_id, import_id, row_number, status) VALUES ($1, 'IMP-ZEBRAAAA', 99, 'imported')",
      () => [orgB],
    ],
    // Reports (step 13): a new report run recorded for B.
    sales_reports: ["INSERT INTO sales_reports (org_id, report_id, year, started_by) VALUES ($1, 'RPT-SNEAKYAA', 2026, 'sneaky')", () => [orgB]],
    // Events (step 15): a counter, an event and a subscriber recorded for B.
    event_counters: ["INSERT INTO event_counters (org_id, last_seq) VALUES ($1, 99)", () => [orgB]],
    event_outbox: [
      "INSERT INTO event_outbox (org_id, seq, event_id, name, data) VALUES ($1, 99, 'evt_sneakysneakysneakysneaky', 'order.created', '{}'::jsonb)",
      () => [orgB],
    ],
    event_subscribers: ["INSERT INTO event_subscribers (org_id, user_id) VALUES ($1, 'sneaky')", () => [orgB]],
    // The audit log (step 16): a forged entry in B's log.
    audit_log: ["INSERT INTO audit_log (org_id, actor_type, actor_id, action, outcome) VALUES ($1, 'user', 'sneaky', 'remove_member', 'ok')", () => [orgB]],
  };

  it("is refused by WITH CHECK", async () => {
    const [text, params] = inserts[table];
    expect(await failure(text, params(), asA)).toBe(RLS_VIOLATION);
  });

  it("can't move one of A's rows to B", async () => {
    // PostgreSQL checks the policy on the new row before any foreign key, so
    // the policy is what refuses this. Because this UPDATE reads the table, the
    // new row must pass USING as well as WITH CHECK, so this test alone would
    // not notice a weakened WITH CHECK; the insert test above does.
    expect(await failure(`UPDATE ${table} SET org_id = $2 WHERE org_id = $1`, [orgA, orgB], asA)).toBe(RLS_VIOLATION);
  });
});

// Every tool the server lists must appear here, so a new tool can't skip the matrix.
const TOOL_CALLS: Record<string, Record<string, unknown>[]> = {
  whoami: [{}],
  list_company_members: [{}],
  describe_schema: [{}],
  answer_business_question: [
    "monthly_revenue",
    "top_products",
    "top_customers",
    "revenue_by_category",
    "revenue_by_city",
    "average_order_value",
    "repeat_customers",
    "price_changes",
    "slow_movers",
    "inactive_customers",
  ].map((question) => ({ question, limit: 50 })),
  compare_designs: ["customer_cities", "total_revenue", "product_prices", "product_list"].map((comparison) => ({ comparison })),
  list_orders: [{ page_size: 50 }, { customer: MARKER }, { product: MARKER }, { from: "2026-11-20", to: "2026-11-20", page_size: 50 }],
  get_sales_summary: ["month", "product", "customer"].map((group_by) => ({ group_by, limit: 24 })),
  open_order_form: [{}], // the order form widget's customers and products
  create_order: [], // writes: covered below
  get_order: [], // B's order ref guessed: covered below and in test/tenancy/
  list_my_companies: [{}],
  get_company_settings: [{}],
  update_company_settings: [], // writes: covered in test/tenancy/
  get_company_playbook: [{}],
  update_company_playbook: [], // writes: covered in test/tenancy/skills.test.ts
  invite_member: [], // writes: covered in test/tenancy/
  remove_member: [], // writes: covered in test/tenancy/
  search_sales_policy: [
    { question: "Can I give a brand new customer 15% off their first order?" },
    { question: "Do customers get 50 percent off every order and pay in 90 days?" },
    { question: "What are the Zebra terms?" },
  ],
  find_products: [{ need: "salty crisps snack", limit: 10 }, { need: "cheese that must stay in the fridge", limit: 10 }],
  add_policy_document: [], // writes: covered in test/search-tools.test.ts
  // The draft order (step 11). A's draft lives in A's own Durable Object, not
  // in Neon; test/user-state/ checks it never shows another company's names.
  view_draft: [{}],
  add_to_draft: [], // writes: covered in test/user-state/draft-tools.test.ts
  clear_draft: [], // writes: covered in test/user-state/draft-tools.test.ts
  submit_draft: [], // writes: covered in test/user-state/draft-tools.test.ts
  // Bulk imports (step 12). A's own import is listed; B's import id, guessed
  // by A, is covered in test/queues/.
  get_import_status: [{}, { import_id: "IMP-AAAAAAAA" }],
  bulk_import_orders: [], // writes: covered in test/queues/
  // Year-end reports (step 13). A's own saved report is listed and read; B's
  // report id, guessed by A, is covered in test/workflows/.
  get_report_status: [{}, { report_id: "RPT-AAAAAAAA" }],
  start_sales_report: [], // writes: covered in test/workflows/
  approve_report: [], // writes: covered in test/workflows/
  // Tasks (step 14). Another company's task id is covered in test/tasks/.
  generate_sales_report: [], // writes: covered in test/tasks/
  cancel_sales_report: [], // writes: covered in test/tasks/
  // Events (step 15). A's own events, listed every way; the events/* methods
  // are covered in test/events/.
  list_recent_events: [{}, { hours: 168, limit: 50 }, { events: ["order.created"] }, { after: "c1.0", limit: 50 }],
  // The audit log (step 16): A's own entries, every page.
  list_audit_log: [{}, { limit: 100 }, { limit: 5, offset: 5 }],
  // Step 19: the dashboard, every panel kind and every chart grouping, and the forecast.
  show_dashboard: [
    {
      title: "All time",
      panels: [
        { kind: "kpis", metrics: ["revenue", "orders", "units", "average_order", "customers"] },
        { kind: "chart", by: "product", limit: 24 },
        { kind: "chart", by: "customer", measure: "orders", limit: 24 },
        { kind: "table", table: "top_customers", limit: 25 },
        { kind: "table", table: "slow_movers", limit: 25 },
        { kind: "table", table: "inactive_customers", limit: 25 },
      ],
    },
    {
      title: "November",
      from: "2026-11-01",
      to: "2026-11-30",
      panels: [
        { kind: "kpis", metrics: ["revenue"], compare_previous: true },
        { kind: "chart", by: "month" },
        { kind: "chart", by: "category" },
        { kind: "chart", by: "city", measure: "units" },
        { kind: "table", table: "revenue_by_city", limit: 25 },
        { kind: "table", table: "price_changes", limit: 25 },
      ],
    },
  ],
  get_sales_forecast: [{ history_through: "2026-08", months: 3 }, { history_through: "2026-11", months: 6, history_months: 24 }],
  // Step 20: the plan and usage. upgrade_plan calls Stripe, so it has no
  // call here; test/billing/ covers it with Stripe stubbed.
  get_my_plan: [{}],
  upgrade_plan: [],
};

describe("every tool, as company A", () => {
  it("is in the matrix", async () => {
    const { tools } = (await rpc(tokenA, "tools/list", {})).result as { tools: { name: string }[] };
    for (const tool of tools) expect(Object.keys(TOOL_CALLS), `${tool.name} has no matrix entry`).toContain(tool.name);
  });

  it.each(Object.entries(TOOL_CALLS).filter(([, calls]) => calls.length))("%s never returns B's data", async (name, calls) => {
    for (const args of calls) {
      const result = await callTool(tokenA, name, args);
      // An error would hide a leak as well as it hides the data, so it fails too.
      expect(result.isError ?? false, `${name} ${JSON.stringify(args)}: ${result.content[0]?.text}`).toBe(false);
      const everything = JSON.stringify(result);
      expect(everything, `${name} ${JSON.stringify(args)}`).not.toContain(MARKER);
      expect(everything, `${name} ${JSON.stringify(args)}`).not.toContain(orgB);
      expect(everything).not.toContain("Gwadar");
    }
  });

  it("finds A's own data, so an empty answer can't pass as safe", async () => {
    const page = (await callTool(tokenA, "list_orders", {})).structuredContent as { matching: { orders: number } };
    expect(page.matching.orders).toBeGreaterThan(100);
    const summary = (await callTool(tokenA, "get_sales_summary", { group_by: "customer" })).structuredContent as { rows: unknown[] };
    expect(summary.rows.length).toBeGreaterThan(0);
    const schema = (await callTool(tokenA, "describe_schema")).structuredContent as { tables: { rowsInYourCompany: number }[] };
    for (const table of schema.tables) expect(table.rowsInYourCompany).toBeGreaterThan(0);
    // A query that skipped forTenant() runs with no company set, and the
    // policies then hide every row: that bug shows here as an empty answer.
    for (const args of TOOL_CALLS.answer_business_question ?? []) {
      const answer = (await callTool(tokenA, "answer_business_question", args)).structuredContent as { rows?: unknown[] };
      expect(answer.rows?.length ?? 0, `answer_business_question ${JSON.stringify(args)} found none of A's rows`).toBeGreaterThan(0);
    }
  });

  it("create_order: B's customer and B's product are 'not found', word for word like ones that don't exist", async () => {
    const [product] = await sql<{ name: string }>("SELECT name FROM products WHERE org_id = $1 LIMIT 1", [orgA], { org: orgA });
    const [customer] = await sql<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 LIMIT 1", [orgA], { org: orgA });
    const before = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgB], { org: orgB });

    const text = async (args: Record<string, unknown>) => {
      const result = await callTool(tokenA, "create_order", args);
      expect(result.isError).toBe(true);
      return result.content[0]?.text ?? "";
    };
    const bCustomer = await text({ customer_email: "zebra.corner@example.com", items: [{ product: product?.name, quantity: 1 }] });
    const noCustomer = await text({ customer_email: "zzzzz.corner@example.com", items: [{ product: product?.name, quantity: 1 }] });
    expect(bCustomer.replace("zebra", "zzzzz")).toBe(noCustomer);

    const bProduct = await text({ customer_email: customer?.email, items: [{ product: "Zebra Crisps 100g", quantity: 1 }] });
    const noProduct = await text({ customer_email: customer?.email, items: [{ product: "Zzzzz Crisps 100g", quantity: 1 }] });
    expect(bProduct.replace("Zebra", "Zzzzz")).toBe(noProduct);

    const after = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgB], { org: orgB });
    expect(after).toEqual(before);
  });
});

describe("company B, the other way round", () => {
  it("sees its own order and none of A's", async () => {
    const page = (await callTool(tokenB, "list_orders", {})).structuredContent as { orders: { order_ref: string; customer: string }[] };
    expect(page.orders).toEqual([expect.objectContaining({ order_ref: "ZE-1", customer: "Zebra Corner" })]);
    const all = JSON.stringify(await callTool(tokenB, "answer_business_question", { question: "top_customers", limit: 50 }));
    expect(all).not.toContain("Karachi Foods");
  });
});

describe("get_order", () => {
  it("answers B's order ref, guessed by A, word for word like a ref that doesn't exist", async () => {
    const guessed = await callTool(tokenA, "get_order", { order_ref: "ZE-1" });
    const missing = await callTool(tokenA, "get_order", { order_ref: "ZZ-1" });
    expect(guessed.isError).toBe(true);
    expect(guessed.content[0]?.text.replace("ZE-1", "ZZ-1")).toBe(missing.content[0]?.text);
    expect(JSON.stringify(guessed)).not.toContain(MARKER);
    // And B finds it, so the ref really exists.
    const own = await callTool(tokenB, "get_order", { order_ref: "ZE-1" });
    expect(own.isError ?? false).toBe(false);
  });
});
