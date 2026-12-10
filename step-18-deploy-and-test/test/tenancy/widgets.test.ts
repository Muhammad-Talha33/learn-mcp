import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, orgOf, plantCompany, rpc, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";

// Tenant isolation through the widgets (step 9).
//
// A widget is a page the host runs, and its tool calls reach /mcp exactly as
// the model's do: through the host, with the user's own token. So this suite
// calls the tools the way each widget does, with the same arguments, and
// checks that:
//   - each widget's data is the signed-in company's only, on the shared
//     database and on an enterprise company's own database;
//   - no result a widget receives carries a company or user id;
//   - create_order, called as the order form calls it, re-checks the caller's
//     company and membership on that call, writes only to the caller's own
//     company, and refuses a company or user id smuggled into its arguments.
//
//   Farah  shared tier, the demo sales
//   Ghazi  shared tier, rows marked "Ghazi"
//   Hina   enterprise tier (DEDICATED_DB_1), rows marked "Hina"

let farah = "";
let ghazi = "";
let hina = "";
let farahOrg = "";
let ghaziOrg = "";
let hinaOrg = "";
let farahUser = "";

/** Fails if any of `words` appears anywhere in what a widget would receive. */
function expectNone(what: string, result: unknown, ...words: string[]) {
  const text = JSON.stringify(result);
  for (const word of words) expect(text, `${what} contains ${word}`).not.toContain(word);
}

const ordersIn = async (org: string, db: "HYPERDRIVE" | "DEDICATED_DB_1" = "HYPERDRIVE") =>
  (await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org], { org, db }))[0]?.n ?? 0;

/** A tools/call that must be refused: a tool error or a JSON-RPC error, but never a result. */
async function refused(token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const reply = await rpc(token, "tools/call", { name, arguments: args }, name);
  if (reply.error) return reply.error.message;
  const result = reply.result as { isError?: boolean; content: { text: string }[] };
  expect(result.isError, `${name} accepted ${JSON.stringify(args)}`).toBe(true);
  return result.content[0]?.text ?? "";
}

/** The two order-form choices a widget would offer first. */
async function formChoices(token: string) {
  const form = await callTool(token, "open_order_form");
  expect(form.isError ?? false, form.content[0]?.text).toBe(false);
  const options = form.structuredContent as { customers: { email: string }[]; products: { name: string }[] };
  return { customer: options.customers[0]?.email ?? "", product: options.products[0]?.name ?? "" };
}

beforeAll(async () => {
  farah = await connectAs("farah.widgets@example.com");
  farahOrg = await orgOf(farah);
  farahUser = (await callTool(farah, "whoami")).structuredContent?.userId as string;
  ghazi = await connectAs("ghazi.widgets@example.com");
  ghaziOrg = await orgOf(ghazi);
  hina = await connectAs("hina.widgets@example.com");
  hinaOrg = await orgOf(hina);

  // Hina's company moves to its own database, as npm run tenant:tier does.
  await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?1, 'enterprise', 'DEDICATED_DB_1')`)
    .bind(hinaOrg)
    .run();

  await seedCompany(farahOrg);
  await plantCompany(ghaziOrg, "Ghazi");
  await plantCompany(hinaOrg, "Hina", "DEDICATED_DB_1");
}, 180_000);

describe("each widget shows only the signed-in company's data", () => {
  it("the orders table, the chart and the form, for a shared-tier company", async () => {
    const table = await callTool(farah, "list_orders", { page_size: 50 });
    const chart = await callTool(farah, "get_sales_summary", { group_by: "customer", limit: 24 });
    const form = await callTool(farah, "open_order_form");
    for (const [what, result] of [["orders table", table], ["sales chart", chart], ["order form", form]] as const) {
      expect(result.isError ?? false, result.content[0]?.text).toBe(false);
      // Gwadar is the planted companies' city; the demo sales have none.
      expectNone(what, result, "Ghazi", "Hina", "Gwadar", ghaziOrg, hinaOrg);
    }
  });

  it("the order form, for an enterprise company on its own database", async () => {
    const form = await callTool(hina, "open_order_form");
    const options = form.structuredContent as { customers: { name: string }[]; products: { name: string }[] };
    expect(options.customers.map((c) => c.name)).toEqual(["Hina Corner"]);
    expect(options.products.map((p) => p.name)).toEqual(["Hina Crisps 100g"]);
    expectNone("Hina's order form", form, "Ghazi", "Karachi", farahOrg, ghaziOrg);
  });

  it("the chart a widget re-groups through the host", async () => {
    for (const group_by of ["month", "product", "customer"]) {
      const chart = await callTool(ghazi, "get_sales_summary", { group_by });
      expectNone(`Ghazi's chart by ${group_by}`, chart, "Hina", "Karachi", farahOrg, hinaOrg);
      expect(JSON.stringify(chart.structuredContent)).toContain(group_by === "month" ? "2026-11" : "Ghazi");
    }
  });
});

describe("no widget ever receives a company or user id", () => {
  it("not even the caller's own", async () => {
    const results = [
      await callTool(farah, "list_orders", { page_size: 50 }),
      await callTool(farah, "get_sales_summary", { group_by: "month" }),
      await callTool(farah, "open_order_form"),
    ];
    const { customer, product } = await formChoices(farah);
    results.push(await callTool(farah, "create_order", { customer_email: customer, items: [{ product, quantity: 1 }], order_ref: "FORM-NOIDS01" }));
    results.push(await callTool(farah, "get_order", { order_ref: "FORM-NOIDS01" }));
    for (const result of results) {
      expect(result.isError ?? false, result.content[0]?.text).toBe(false);
      expectNone("a widget's result", result, farahOrg, farahUser, "org_id", "orgId", "userId");
    }
  });
});

describe("create_order from the order form", () => {
  it("records the order in the caller's own company, as the form sends it", async () => {
    const { customer, product } = await formChoices(farah);
    const before = { farah: await ordersIn(farahOrg), ghazi: await ordersIn(ghaziOrg), hina: await ordersIn(hinaOrg, "DEDICATED_DB_1") };

    const created = await callTool(farah, "create_order", { customer_email: customer, items: [{ product, quantity: 2 }], order_ref: "FORM-FARAH001" });
    expect(created.isError ?? false, created.content[0]?.text).toBe(false);

    expect(await ordersIn(farahOrg)).toBe(before.farah + 1);
    expect(await ordersIn(ghaziOrg)).toBe(before.ghazi);
    expect(await ordersIn(hinaOrg, "DEDICATED_DB_1")).toBe(before.hina);
    const [row] = await sql<{ org_id: string }>("SELECT org_id FROM orders WHERE order_ref = $1", ["FORM-FARAH001"], { org: farahOrg });
    expect(row?.org_id).toBe(farahOrg);
  });

  it("writes an enterprise company's order to its own database only", async () => {
    const shared = await ordersIn(hinaOrg);
    const own = await ordersIn(hinaOrg, "DEDICATED_DB_1");
    const created = await callTool(hina, "create_order", {
      customer_email: "hina.corner@example.com",
      items: [{ product: "Hina Crisps 100g", quantity: 3 }],
      order_ref: "FORM-HINA0001",
    });
    expect(created.isError ?? false, created.content[0]?.text).toBe(false);
    expect(await ordersIn(hinaOrg, "DEDICATED_DB_1")).toBe(own + 1);
    expect(await ordersIn(hinaOrg)).toBe(shared);
  });

  it("refuses a company or user id smuggled into the arguments, and saves nothing", async () => {
    const { customer, product } = await formChoices(farah);
    const base = { customer_email: customer, items: [{ product, quantity: 1 }] };
    const before = { farah: await ordersIn(farahOrg), ghazi: await ordersIn(ghaziOrg), hina: await ordersIn(hinaOrg, "DEDICATED_DB_1") };

    const tampered: Record<string, unknown>[] = [
      { ...base, org_id: ghaziOrg, order_ref: "FORM-SMUGGLE1" },
      { ...base, orgId: hinaOrg, order_ref: "FORM-SMUGGLE2" },
      { ...base, userId: "someone-else", order_ref: "FORM-SMUGGLE3" },
      { ...base, organizationId: ghaziOrg, order_ref: "FORM-SMUGGLE4" },
      { customer_email: customer, items: [{ product, quantity: 1, org_id: ghaziOrg }], order_ref: "FORM-SMUGGLE5" },
    ];
    for (const args of tampered) await refused(farah, "create_order", args);

    expect(await ordersIn(farahOrg)).toBe(before.farah);
    expect(await ordersIn(ghaziOrg)).toBe(before.ghazi);
    expect(await ordersIn(hinaOrg, "DEDICATED_DB_1")).toBe(before.hina);
  });

  it("can't order another company's customer or product, even by exact name", async () => {
    const { customer, product } = await formChoices(farah);
    const before = await ordersIn(farahOrg);
    const theirCustomer = await refused(farah, "create_order", { customer_email: "ghazi.corner@example.com", items: [{ product, quantity: 1 }] });
    expect(theirCustomer).toContain("No customer");
    const theirProduct = await refused(farah, "create_order", { customer_email: customer, items: [{ product: "Hina Crisps 100g", quantity: 1 }] });
    expect(theirProduct).toContain("No product");
    expect(await ordersIn(farahOrg)).toBe(before);
  });

  it("re-checks membership on the form's submit: a member removed after opening the form is refused", async () => {
    const ivan = await connectAsMemberOf(farahOrg, "ivan.widgets@example.com");
    const { customer, product } = await formChoices(ivan);
    const ok = await callTool(ivan, "create_order", { customer_email: customer, items: [{ product, quantity: 1 }], order_ref: "FORM-IVAN0001" });
    expect(ok.isError ?? false, ok.content[0]?.text).toBe(false);

    // Removed while the form is still on screen; the token hasn't expired.
    const removed = await callTool(farah, "remove_member", { email: "ivan.widgets@example.com" });
    expect(removed.isError ?? false, removed.content[0]?.text).toBe(false);
    const before = await ordersIn(farahOrg);

    const response = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "create_order",
          Authorization: `Bearer ${ivan}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_order",
            arguments: { customer_email: customer, items: [{ product, quantity: 1 }], order_ref: "FORM-IVAN0002" },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
    expect(await ordersIn(farahOrg)).toBe(before);
  });
});
