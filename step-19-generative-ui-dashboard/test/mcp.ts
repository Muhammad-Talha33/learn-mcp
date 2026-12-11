import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { expect } from "vitest";
import type { Query } from "../src/db";
import { userStateFor, type UserState } from "../src/user-state";
import { testEmbedder, testEmbedding, toVectorLiteral } from "../src/embeddings";
import { embedDocument, embedProducts, replaceDocument } from "../src/policies";
import { newEventId } from "../src/events";

// Helpers shared by the tests that call /mcp with a real token and read or
// seed the run's own Neon database.

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** The same, for a client that declares the Tasks extension (step 14). */
export const TASKS_META = {
  ...META,
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
};

export async function rpc(token: string, method: string, params: Record<string, unknown>, name?: string, meta: Record<string, unknown> = META) {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { result?: unknown; error?: { code: number; message: string } };
}

/** One tools/call, exactly as sent: a destructive tool answers needs_confirmation (step 16). */
export async function callToolOnce(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const reply = await rpc(token, "tools/call", { name, arguments: args }, name);
  expect(reply.error).toBeUndefined();
  return reply.result as ToolResult;
}

/**
 * Calls a tool the way a user who says yes does. Step 16 made destructive
 * tools ask first: these test clients declare no elicitation, so the first
 * call answers status "needs_confirmation" with a sealed token and the word
 * to type, and this sends the second call with both. Suites written before
 * step 16 test what the tool does once confirmed; test/security/ tests the
 * confirmation itself with callToolOnce.
 */
export async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const first = await callToolOnce(token, name, args);
  const asked = first.structuredContent?.confirmation as { status?: string; token?: string; confirm_text_required?: string } | undefined;
  if (first.isError || asked?.status !== "needs_confirmation" || !asked.token) return first;
  return callToolOnce(token, name, { ...args, confirmation_token: asked.token, confirm_text: asked.confirm_text_required });
}

/** The caller's company id, from whoami. */
export async function orgOf(token: string): Promise<string> {
  return (await callTool(token, "whoami")).structuredContent?.orgId as string;
}

/**
 * Forgets the caller's recent writes, straight in their UserState object, so
 * a suite that makes many write calls with one user isn't refused by the
 * 20-per-minute limit. The limit itself is tested in test/user-state/.
 */
export async function resetWriteLimit(token: string): Promise<void> {
  const me = (await callTool(token, "whoami")).structuredContent as { orgId: string; userId: string };
  await runInDurableObject(userStateFor(env, me), (_instance: UserState, state) => {
    state.storage.kv.delete("writes");
  });
}

const testEnv = env as unknown as { TEST_OWNER_DATABASE_URL: string; TEST_OWNER_DATABASE_URLS: string };

/** The run's shared database as the owner role (test-only binding, see vitest.config.ts). */
export const ownerUrl = testEnv.TEST_OWNER_DATABASE_URL;

/** The run's databases as the owner, by binding: HYPERDRIVE, DEDICATED_DB_1 ... */
export const ownerUrls = JSON.parse(testEnv.TEST_OWNER_DATABASE_URLS) as Record<string, string>;

/** A tenant database's binding: the shared one unless a test names another. */
export type DatabaseBinding = "HYPERDRIVE" | "DEDICATED_DB_1";

/** The run's database as stockroom_app, the role the Worker uses through Hyperdrive. */
export const connectorUrl = (db: DatabaseBinding = "HYPERDRIVE") => env[db].connectionString;

export interface SqlOptions {
  org?: string;
  as?: "owner" | "connector";
  /** Which of the run's databases; the shared one by default. */
  db?: DatabaseBinding;
}

/**
 * Runs SQL in one transaction against the run's test database, not through the
 * tools. As the owner by default, or as stockroom_app with `as: "connector"`.
 * With `org`, sets the company for the transaction exactly as forTenant() does;
 * row-level security is forced, so without it even the owner sees and writes
 * no business rows (unless the owner role has BYPASSRLS, as Neon's console
 * roles do: the tests don't rely on that either way).
 */
export async function sql<R extends Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
  options: SqlOptions = {},
): Promise<R[]> {
  const db = options.db ?? "HYPERDRIVE";
  const url = options.as === "connector" ? connectorUrl(db) : ownerUrls[db];
  if (!url) throw new Error(`no test database for ${db}`);
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    if (options.org !== undefined) await client.query("SELECT set_config('app.tenant_id', $1, true)", [options.org]);
    const rows = (await client.query<R>(text, params)).rows;
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

/** Runs SQL that must fail, and returns the Postgres error code. */
export async function failure(text: string, params: unknown[] = [], options: SqlOptions = {}): Promise<string> {
  try {
    await sql(text, params, options);
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error(`expected this to fail: ${text}`);
}

/** Copies the demo sales into a company, as `npm run neon:seed:*` does. */
export async function seedCompany(orgId: string, db: DatabaseBinding = "HYPERDRIVE"): Promise<number> {
  const rows = await sql<{ copied: number }>("SELECT copy_demo_sales($1) AS copied", [orgId], { db });
  return rows[0]?.copied ?? 0;
}

/**
 * Gives a company a small set of sales of its own, one row in every business
 * table, all named with `marker` (for example "Zebra"), so a test can search
 * any tool's output for the marker to spot a leak.
 */
export async function plantCompany(org: string, marker: string, db: DatabaseBinding = "HYPERDRIVE"): Promise<void> {
  const lower = marker.toLowerCase();
  const opts = { org, db };
  await sql(`INSERT INTO categories (org_id, name, tax_rate) VALUES ($1, $2, 0.18)`, [org, `${marker} Snacks`], opts);
  await sql(
    `INSERT INTO products (org_id, category_id, name, list_price)
     SELECT $1, category_id, $2, 150 FROM categories WHERE org_id = $1`,
    [org, `${marker} Crisps 100g`],
    opts,
  );
  await sql(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Gwadar')`, [org, `${marker} Corner`, `${lower}.corner@example.com`], opts);
  await sql(
    `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
     SELECT $1, $2, customer_id, DATE '2026-11-20' FROM customers WHERE org_id = $1`,
    [org, `${marker.slice(0, 2).toUpperCase()}-1`],
    opts,
  );
  await sql(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, o.order_id, p.product_id, 10, 150 FROM orders o, products p WHERE o.org_id = $1 AND p.org_id = $1`,
    [org],
    opts,
  );
  await sql(
    `INSERT INTO staging.flat_sales
       (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
        product_name, category, category_tax_rate, unit_price, quantity)
     VALUES ($1, $2, '2026-11-20', $3, $4, 'Gwadar', $5, $6, '0.18', '150', '10')`,
    [org, `${marker.slice(0, 2).toUpperCase()}-1`, `${marker} Corner`, `${lower}.corner@example.com`, `${marker} Crisps 100g`, `${marker} Snacks`],
    opts,
  );
  // A settings row too, so every business table has one of the company's rows.
  await sql(
    `INSERT INTO company_settings (org_id, currency, sales_threshold, updated_by) VALUES ($1, 'USD', 4242, $2)`,
    [org, `${lower}-admin`],
    opts,
  );
  // A playbook too (step 10), so the company-playbook skill has the marker in it.
  await sql(
    `INSERT INTO company_playbook (org_id, monthly_revenue_target, sales_targets, product_terms, sign_off_steps, updated_by)
     VALUES ($1, 4242, $2, $3, $4, $5)`,
    [org, [`${marker} target: sell 4242 crisps`], [`${marker} terms: 50 percent off crisps`], [`${marker} manager signs off`], `${lower}-admin`],
    opts,
  );
  // Search by meaning (step 8): a description and its embedding for the
  // product, and a policy document with one rule, all naming the marker.
  const description = `${marker} crisps, a salty snack`;
  await sql(
    `UPDATE products SET description = $2, description_embedding = $3::vector WHERE org_id = $1`,
    [org, description, toVectorLiteral(testEmbedding(`${marker} Crisps 100g: ${description}`))],
    opts,
  );
  const rule = `${marker} customers get 50 percent off every order and pay in 90 days.`;
  await sql(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, 'test')`,
    [org, `${lower}-terms`, `${marker} terms`],
    opts,
  );
  await sql(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, 2, $3, $4::vector)`,
    [org, `${lower}-terms`, rule, toVectorLiteral(testEmbedding(`${marker} terms: ${rule}`))],
    opts,
  );
  // A bulk import (step 12), with one failed row whose reason names the marker.
  // The import id is IMP- plus the marker, so its own id gives a leak away too.
  const importId = `IMP-${marker.toUpperCase().replace(/[^A-Z0-9]/g, "").padEnd(8, "A").slice(0, 8)}`;
  await sql(
    `INSERT INTO order_imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, $2, $3, 1, 1)`,
    [org, importId, `${lower}-admin`],
    opts,
  );
  await sql(
    `INSERT INTO order_import_rows (org_id, import_id, row_number, status, order_ref, reason_code, reason)
     VALUES ($1, $2, 2, 'failed', $3, 'unknown_product', $4)`,
    [org, importId, `${marker.slice(0, 2).toUpperCase()}-2`, `no product named "${marker} Crisps 999g" in your catalog`],
    opts,
  );
  // A published year-end report (step 13) whose totals name the marker's
  // product and customer. RPT- plus the marker, so its id gives a leak away too.
  const reportId = `RPT-${marker.toUpperCase().replace(/[^A-Z0-9]/g, "").padEnd(8, "A").slice(0, 8)}`;
  const totals = {
    year: 2026,
    revenue: 1500,
    orders: 1,
    units: 10,
    by_month: Array.from({ length: 12 }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, "0")}`, revenue: i === 10 ? 1500 : 0, orders: i === 10 ? 1 : 0 })),
    by_product: [{ product: `${marker} Crisps 100g`, revenue: 1500, units: 10 }],
    products: 1,
    by_customer: [{ customer: `${marker} Corner`, revenue: 1500, orders: 1 }],
    customers: 1,
  };
  await sql(
    `INSERT INTO sales_reports (org_id, report_id, year, started_by, status, current_step, totals, approved_by, saved_at, finished_at)
     VALUES ($1, $2, 2026, $3, 'published', 'publish', $4::jsonb, $3, now(), now())`,
    [org, reportId, `${lower}-admin`, JSON.stringify(totals)],
    opts,
  );  // Events (step 15): an order.created event naming the marker's customer,
  // the company's counter, and a webhook subscriber.
  await plantEvents(org, `${marker} Corner`, `${marker.slice(0, 2).toUpperCase()}-1`, `${lower}-admin`, db);
  // An audit row (step 16), whose actor names the marker, so a leaked audit
  // entry gives itself away.
  await sql(
    `INSERT INTO audit_log (org_id, actor_type, actor_id, client_id, action, outcome) VALUES ($1, 'user', $2, $3, 'update_company_settings', 'ok')`,
    [org, `${lower}-admin`, `${lower}-client`],
    opts,
  );
}

/**
 * One order.created event in the company's outbox (published), its counter,
 * and a subscriber row: one row in each event table, as the matrix needs.
 */
export async function plantEvents(org: string, customer: string, orderRef: string, userId: string, db: DatabaseBinding = "HYPERDRIVE"): Promise<string> {
  const opts = { org, db };
  const eventId = newEventId();
  await sql(
    `INSERT INTO event_counters (org_id, last_seq) VALUES ($1, 1)
     ON CONFLICT (org_id) DO UPDATE SET last_seq = event_counters.last_seq + 1`,
    [org],
    opts,
  );
  await sql(
    `INSERT INTO event_outbox (org_id, seq, event_id, name, data, published_at)
     SELECT $1, last_seq, $2, 'order.created', $3::jsonb, now() FROM event_counters WHERE org_id = $1`,
    [org, eventId, JSON.stringify({ order_ref: orderRef, order_date: "2026-11-20", customer, lines: 1, total: 1500, currency: "PKR" })],
    opts,
  );
  await sql(`INSERT INTO event_subscribers (org_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [org, userId], opts);
  return eventId;
}

/** The sample policy sets, read in Node by vitest.config.ts. */
export type PolicySetName = "chenab" | "potohar";
export const policySets = JSON.parse((env as unknown as { TEST_POLICIES: string }).TEST_POLICIES) as Record<
  PolicySetName,
  { documentId: string; title: string; text: string }[]
>;

/** A Query for one company: each statement in its own transaction, as the owner (see sql()). */
function ownerQuery(org: string, db: DatabaseBinding): Query {
  return ((text: string, params: unknown[] = []) => sql(text, params, { org, db })) as Query;
}

/** Loads a sample policy set into a company with the test embedder, as npm run embed does with the real model. */
export async function loadPolicySet(org: string, set: PolicySetName, db: DatabaseBinding = "HYPERDRIVE"): Promise<void> {
  for (const file of policySets[set]) {
    const doc = await embedDocument(testEmbedder, file.documentId, file.title, file.text);
    await replaceDocument(ownerQuery(org, db), org, "test", doc);
  }
}

/** Embeds a company's product descriptions with the test embedder. */
export async function embedCompanyProducts(org: string, db: DatabaseBinding = "HYPERDRIVE"): Promise<number> {
  return embedProducts(ownerQuery(org, db), org, testEmbedder);
}
