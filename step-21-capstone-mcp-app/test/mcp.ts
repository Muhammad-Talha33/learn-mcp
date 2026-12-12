import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { expect } from "vitest";
import { userStateFor, type UserState } from "../src/user-state";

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
 * Calls a tool the way a user who says yes does. Destructive tools, and
 * purchase orders at or over the approval threshold, ask first: these test
 * clients declare no elicitation, so the first call answers status
 * "needs_confirmation" with a sealed token and the word to type, and this
 * sends the second call with both. test/security/ tests the confirmation
 * itself with callToolOnce.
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

const testEnv = env as unknown as { TEST_OWNER_DATABASE_URL: string };

/** The run's database as the owner role (test-only binding, see vitest.config.ts). */
export const ownerUrl = testEnv.TEST_OWNER_DATABASE_URL;

/** The run's database as stockroom_app, the role the Worker uses through Hyperdrive. */
export const connectorUrl = () => env.HYPERDRIVE.connectionString;

export interface SqlOptions {
  org?: string;
  as?: "owner" | "connector";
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
  const url = options.as === "connector" ? connectorUrl() : ownerUrl;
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

/** Loads a sample company's inventory, as `npm run neon:seed:*` does. */
export async function seedCompany(orgId: string, sample: "chenab" | "potohar" = "chenab"): Promise<number> {
  const rows = await sql<{ added: number }>("SELECT seed_sample_inventory($1, $2) AS added", [orgId, sample]);
  return rows[0]?.added ?? 0;
}

/**
 * Gives a company a small inventory of its own, one row in every business
 * table, all named with `marker` (for example "Zebra"), so a test can search
 * any tool's output for the marker to spot a leak. Returns the ids a
 * cross-tenant test then tries from another company.
 */
export async function plantCompany(org: string, marker: string): Promise<{ supplierId: number; sku: string; poRef: string }> {
  const lower = marker.toLowerCase();
  const code = marker.toUpperCase().replace(/[^A-Z0-9]/g, "").padEnd(6, "X").slice(0, 6);
  const sku = `${code}-1`;
  const poRef = `PO-${code}01`;
  const opts = { org };
  const [supplier] = await sql<{ supplier_id: string }>(
    `INSERT INTO suppliers (org_id, name, email, notes) VALUES ($1, $2, $3, $4) RETURNING supplier_id`,
    [org, `${marker} Wholesale`, `${lower}@example.com`, `${marker} supplier note`],
    opts,
  );
  const supplierId = Number(supplier!.supplier_id);
  await sql(
    `INSERT INTO products (org_id, sku, name, reorder_point, reorder_qty, unit_cost, preferred_supplier_id)
     VALUES ($1, $2, $3, 10, 20, 150, $4)`,
    [org, sku, `${marker} Crisps 100g`, supplierId],
    opts,
  );
  await sql(`INSERT INTO stock_levels (org_id, product_id, on_hand) SELECT $1, product_id, 5 FROM products WHERE org_id = $1 AND sku = $2`, [org, sku], opts);
  await sql(
    `INSERT INTO stock_movements (org_id, product_id, qty_delta, kind, reason, created_by)
     SELECT $1, product_id, 5, 'adjust', $3, $4 FROM products WHERE org_id = $1 AND sku = $2`,
    [org, sku, `${marker} opening stock`, `${lower}-admin`],
    opts,
  );
  await sql(
    `INSERT INTO purchase_orders (org_id, po_ref, supplier_id, status, notes, requested_by)
     VALUES ($1, $2, $3, 'pending_approval', $4, $5)`,
    [org, poRef, supplierId, `${marker} order note`, `${lower}-staff`],
    opts,
  );
  await sql(
    `INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty, unit_cost)
     SELECT $1, o.po_id, p.product_id, 400, 150 FROM purchase_orders o, products p
     WHERE o.org_id = $1 AND o.po_ref = $2 AND p.org_id = $1 AND p.sku = $3`,
    [org, poRef, sku],
    opts,
  );
  await sql(
    `INSERT INTO purchase_order_history (org_id, po_id, actor, event, note)
     SELECT $1, po_id, $3, 'created', $4 FROM purchase_orders WHERE org_id = $1 AND po_ref = $2`,
    [org, poRef, `user:${lower}-staff`, `${marker} history`],
    opts,
  );
  await sql(
    `INSERT INTO company_settings (org_id, approval_threshold, updated_by) VALUES ($1, 42420, $2)
     ON CONFLICT (org_id) DO NOTHING`,
    [org, `${lower}-admin`],
    opts,
  );
  // An audit row whose actor names the marker, so a leaked audit entry gives itself away.
  await sql(
    `INSERT INTO audit_log (org_id, actor_type, actor_id, client_id, action, outcome) VALUES ($1, 'user', $2, $3, 'update_company_settings', 'ok')`,
    [org, `${lower}-admin`, `${lower}-client`],
    opts,
  );
  return { supplierId, sku, poRef };
}
