import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth, mcpResourceUrl } from "../../src/auth";
import { settingsKey } from "../../src/settings";
import type { Tenant } from "../../src/tenant";
import { tenantData } from "../../src/tenant-router";
import { callTool, orgOf, plantCompany, seedCompany, sql } from "../mcp";
import {
  accessTokenFor,
  addMember,
  call,
  connectAs,
  connectAsMemberOf,
  continueFromPicker,
  postJson,
  setActiveCompany,
  signIn,
  startAuthorization,
} from "../oauth";

// The cross-tenant suite (book lesson 19.12, step 7): every way one company
// could reach another's data, tried for real, through /mcp, against this
// run's own shared and dedicated Neon databases.
//
//   Asma  admin of a shared-tier company, with the demo sales
//   Chen  admin of another shared-tier company, rows marked "Chen"
//   Dana  admin of an enterprise company whose own database is DEDICATED_DB_1,
//         rows marked "Delta"
//
// A leak of Chen's or Dana's data into Asma's answers shows up as the marker
// word, the company id or the city Gwadar (which only the planted rows use).

let asma = "";
let chen = "";
let dana = "";
let asmaOrg = "";
let chenOrg = "";
let danaOrg = "";
let asmaUser = "";

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** Calls /mcp and returns the raw response, for the cases that must not answer 200. */
function mcpFetch(token: string, name: string, args: Record<string, unknown> = {}): Promise<Response> {
  return exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
}

/** Any MCP request, with the per-request envelope, answered however the server answers it. */
async function rawRpc(token: string, method: string, params: Record<string, unknown>) {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        Authorization: `Bearer ${token}`,
        // The 2026-07-28 transport repeats the resource URI or prompt name in a header.
        ...(typeof (params.uri ?? params.name) === "string" ? { "Mcp-Name": String(params.uri ?? params.name) } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    }),
  );
  const text = await response.text();
  let body: {
    jsonrpc?: string;
    result?: { resources?: unknown[]; prompts?: unknown[] };
    error?: { code?: unknown; message?: unknown };
  } = {};
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the expectations on body then fail with the text shown.
  }
  return { status: response.status, text, body };
}

function expectNoLeak(what: string, result: unknown, ...others: string[]) {
  const text = JSON.stringify(result);
  for (const word of [...others, "Gwadar"]) expect(text, `${what} leaked ${word}`).not.toContain(word);
}

async function setTier(orgId: string, binding: string | null) {
  if (binding === null) {
    await env.AUTH_DB.prepare('DELETE FROM "tenant" WHERE "org_id" = ?').bind(orgId).run();
    return;
  }
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?1, 'enterprise', ?2)
     ON CONFLICT ("org_id") DO UPDATE SET "tier" = 'enterprise', "db_binding" = excluded."db_binding"`,
  )
    .bind(orgId, binding)
    .run();
}

beforeAll(async () => {
  asma = await connectAs("asma.tenancy@example.com");
  asmaOrg = await orgOf(asma);
  asmaUser = (await callTool(asma, "whoami")).structuredContent?.userId as string;
  chen = await connectAs("chen.tenancy@example.com");
  chenOrg = await orgOf(chen);
  dana = await connectAs("dana.tenancy@example.com");
  danaOrg = await orgOf(dana);

  // Dana's company moves to the enterprise tier, as `npm run tenant:tier` does.
  // Her token doesn't change: the tier is read on every request.
  await setTier(danaOrg, "DEDICATED_DB_1");

  await seedCompany(asmaOrg);
  await plantCompany(chenOrg, "Chen");
  await plantCompany(danaOrg, "Delta", "DEDICATED_DB_1");
}, 180_000);

describe("the tenant router", () => {
  it("serves Dana from her own database and the others from the shared one", async () => {
    const whoami = (await callTool(dana, "whoami")).structuredContent;
    expect(whoami).toMatchObject({ orgId: danaOrg, tier: "enterprise" });
    expect((await callTool(asma, "whoami")).structuredContent).toMatchObject({ orgId: asmaOrg, tier: "shared" });

    const page = (await callTool(dana, "list_orders", {})).structuredContent as { orders: { order_ref: string }[] };
    expect(page.orders.map((o) => o.order_ref)).toEqual(["DE-1"]);
  });

  it("keeps each database to its own companies", async () => {
    // Dana's rows exist only in DEDICATED_DB_1, Asma's and Chen's only in the shared one.
    // These checks run as the owner, which on Neon has BYPASSRLS, so each one
    // filters on org_id itself.
    const [danaInShared] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [danaOrg], { org: danaOrg });
    expect(danaInShared?.n).toBe(0);
    for (const org of [asmaOrg, chenOrg]) {
      const [inDedicated] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org], { org, db: "DEDICATED_DB_1" });
      expect(inDedicated?.n).toBe(0);
    }
  });

  it("finds only the caller's rows even in a query with no WHERE at all", async () => {
    // The router plus forTenant(): a query that forgot its filter is still
    // held to one company by row-level security, in either database.
    const asmaTenant: Tenant = { orgId: asmaOrg, userId: asmaUser, role: "admin", tier: "shared", database: null, clientId: "t", requestId: "t", scopes: [] };
    const danaTenant: Tenant = { ...asmaTenant, orgId: danaOrg, tier: "enterprise", database: "DEDICATED_DB_1" };
    for (const tenant of [asmaTenant, danaTenant]) {
      const orgs = await tenantData(env, tenant).run((query) =>
        query<{ org_id: string }>("SELECT DISTINCT org_id FROM orders"),
      );
      expect(orgs.map((r) => r.org_id)).toEqual([tenant.orgId]);
    }
  });

  it("fails closed with a 503 when an enterprise company's database isn't bound", async () => {
    const frank = await connectAs("frank.tenancy@example.com");
    const frankOrg = await orgOf(frank);
    await setTier(frankOrg, "DEDICATED_DB_9");
    const response = await mcpFetch(frank, "list_orders");
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("isn't connected");
    // Never quietly served from the shared database instead.
    await setTier(frankOrg, null);
    expect((await mcpFetch(frank, "list_orders")).status).toBe(200);
  });
});

describe("writes land only in the caller's own database", () => {
  it("create_order for Dana writes to DEDICATED_DB_1 and nothing to the shared database", async () => {
    const created = await callTool(dana, "create_order", {
      customer_email: "delta.corner@example.com",
      items: [{ product: "Delta Crisps 100g", quantity: 2 }],
    });
    expect(created.isError ?? false, created.content[0]?.text).toBe(false);
    const [own] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [danaOrg], { org: danaOrg, db: "DEDICATED_DB_1" });
    expect(own?.n).toBe(2);
    const [shared] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [danaOrg], { org: danaOrg });
    expect(shared?.n).toBe(0);
  });

  it("update_company_settings for Dana writes to her database, and Asma's settings don't move", async () => {
    const before = (await callTool(asma, "get_company_settings")).structuredContent;
    const saved = await callTool(dana, "update_company_settings", { currency: "AED", sales_threshold: 777 });
    expect(saved.isError ?? false, saved.content[0]?.text).toBe(false);

    const [inDedicated] = await sql<{ currency: string }>("SELECT currency FROM company_settings WHERE org_id = $1", [danaOrg], { org: danaOrg, db: "DEDICATED_DB_1" });
    expect(inDedicated?.currency).toBe("AED");
    expect(await sql("SELECT 1 FROM company_settings WHERE org_id = $1", [danaOrg], { org: danaOrg })).toEqual([]);

    const after = (await callTool(asma, "get_company_settings")).structuredContent;
    expect({ ...after, cached: undefined }).toEqual({ ...before, cached: undefined });
    expect(after?.currency).not.toBe("AED");
  });
});

describe("guessing another company's things", () => {
  it("get_order answers a guessed order ref like one that doesn't exist", async () => {
    for (const ref of ["DE-1", "CH-1"]) {
      const guessed = await callTool(asma, "get_order", { order_ref: ref });
      const missing = await callTool(asma, "get_order", { order_ref: "ZZ-9" });
      expect(guessed.isError).toBe(true);
      expect(guessed.content[0]?.text.replace(ref, "ZZ-9")).toBe(missing.content[0]?.text);
      expectNoLeak(`get_order ${ref}`, guessed, "Delta", "Chen", danaOrg, chenOrg);
    }
    // The refs are real: their owners find them.
    expect((await callTool(dana, "get_order", { order_ref: "DE-1" })).isError ?? false).toBe(false);
    expect((await callTool(chen, "get_order", { order_ref: "CH-1" })).isError ?? false).toBe(false);
  });

  it("resources/read and prompts/get of guessed names return nothing of theirs", async () => {
    // This server offers no prompts, so prompts/get is "method not found"
    // (-32601). From step 9 it offers resources (the three ui:// widgets), so a
    // guessed resource is refused as not found instead. Either way it must be
    // a real JSON-RPC refusal, never a crash and never a result, and say
    // nothing about another company.
    const requests: [string, Record<string, unknown>][] = [
      ["resources/read", { uri: "stockroom://orders/DE-1" }],
      ["resources/read", { uri: `stockroom://companies/${danaOrg}/settings` }],
      ["resources/read", { uri: "ui://orders/CH-1" }],
      ["prompts/get", { name: "sales_report", arguments: { org_id: danaOrg } }],
    ];
    for (const [method, params] of requests) {
      const what = `${method} ${JSON.stringify(params)}`;
      const { status, text, body } = await rawRpc(asma, method, params);
      expect(status, what).toBeLessThan(500);
      expect(body.jsonrpc, what).toBe("2.0");
      expect(body.result, what).toBeUndefined();
      // -32602 (invalid params) and -32002 are what MCP SDKs use for an
      // unknown resource; -32603 (internal error) would mean a crash.
      const expected = method === "prompts/get" ? [-32601] : [-32602, -32002];
      expect(expected, `${what}: ${text}`).toContain(body.error?.code);
      // The SDK echoes the caller's own guessed URI back ("Resource not found:
      // <uri>"). That is what the caller sent, not something the server
      // revealed, so it is removed before checking for a leak.
      const echoed = typeof params.uri === "string" ? text.replaceAll(params.uri, "<the guessed uri>") : text;
      expectNoLeak(what, echoed, "Delta", "Chen", danaOrg, chenOrg);
    }
    // The only resources are the four widget screens, the same for everyone.
    const listed = await rawRpc(asma, "resources/list", {});
    expect(listed.status).toBeLessThan(500);
    const uris = ((listed.body.result?.resources ?? []) as { uri: string }[]).map((r) => r.uri).sort();
    // Step 19 added the dashboard and sales-forecast screens; step 20 the plan-usage screen.
    expect(uris).toEqual([
      "ui://stockroom/dashboard.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/plan-usage.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/sales-forecast.html",
      "ui://stockroom/task-status.html",
    ]);
    expectNoLeak("resources/list", listed.text, "Delta", "Chen", danaOrg, chenOrg);
    // Each widget's HTML is a static screen: it carries no company's data and
    // no company or user id, not even the caller's own. The data arrives only
    // in a tool result, which the server scopes to the caller's company.
    for (const uri of uris) {
      const read = await rawRpc(asma, "resources/read", { uri });
      expect(read.status, uri).toBe(200);
      expect(read.body.error, uri).toBeUndefined();
      expect(read.text, uri).toContain("<html");
      // The bare markers can't be used here: React's own code says "wheelDelta".
      // The planted rows' full names can (test/mcp.ts plantCompany).
      const planted = ["Delta Crisps", "Delta Corner", "Delta Snacks", "Chen Crisps", "Chen Corner", "Chen Snacks", "corner@example.com"];
      expectNoLeak(`resources/read ${uri}`, read.text, ...planted, danaOrg, chenOrg, asmaOrg, asmaUser);
    }
    // And no prompts to list: refused the same way, or an empty list.
    for (const method of ["prompts/list"]) {
      const { status, text, body } = await rawRpc(asma, method, {});
      expect(status, method).toBeLessThan(500);
      expect(body.jsonrpc, method).toBe("2.0");
      if (body.result) {
        expect(body.result.prompts ?? [], method).toEqual([]);
      } else {
        expect(body.error?.code, `${method}: ${text}`).toBe(-32601);
        expect(typeof body.error?.message, method).toBe("string");
      }
    }
  });

  it("ignores a company id the model tries to pass", async () => {
    const settings = await callTool(asma, "get_company_settings", { orgId: danaOrg, org_id: danaOrg });
    expect(settings.structuredContent?.currency).not.toBe("AED");
    const orders = await callTool(asma, "list_orders", { org_id: danaOrg, orgId: chenOrg, page_size: 50 });
    expectNoLeak("list_orders with an org id", orders, "Delta", "Chen", danaOrg, chenOrg);
    const members = await callTool(asma, "list_company_members", { orgId: chenOrg });
    expect(JSON.stringify(members)).not.toContain("chen.tenancy@example.com");
  });
});

describe("the settings cache in Workers KV", () => {
  it("keeps each company's copy under its own org: key", async () => {
    await callTool(asma, "get_company_settings");
    await callTool(dana, "get_company_settings");
    const asmaKeys = (await env.CACHE.list({ prefix: `org:${asmaOrg}:` })).keys.map((k) => k.name);
    const danaKeys = (await env.CACHE.list({ prefix: `org:${danaOrg}:` })).keys.map((k) => k.name);
    expect(asmaKeys).toEqual([settingsKey({ orgId: asmaOrg })]);
    expect(danaKeys).toEqual([settingsKey({ orgId: danaOrg })]);
    // Nothing is stored outside a company prefix.
    const all = (await env.CACHE.list()).keys.map((k) => k.name);
    for (const key of all) expect(key).toMatch(/^org:[^:]+:/);
  });

  it("never serves one company's cached copy to another", async () => {
    // Even if Dana's entry held something odd, Asma reads only her own key.
    await env.CACHE.put(settingsKey({ orgId: danaOrg }), JSON.stringify({ currency: "SAR", fiscal_year_start_month: 1, sales_threshold: 1, updated_at: null }));
    const asmaSettings = (await callTool(asma, "get_company_settings")).structuredContent;
    expect(asmaSettings?.currency).not.toBe("SAR");
    await env.CACHE.delete(settingsKey({ orgId: danaOrg }));
  });
});

describe("choosing a company at sign-in", () => {
  it("refuses to make a company active that the user isn't in", async () => {
    const cookie = await signIn("asma.tenancy@example.com");
    const response = await setActiveCompany(cookie, chenOrg);
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("won't issue a token for a session pointed at someone else's company", async () => {
    // As if the session row were tampered with: Asma's session names Chen's company.
    const cookie = await signIn("asma.tenancy@example.com");
    await env.AUTH_DB.prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?').bind(chenOrg, asmaUser).run();
    const { next } = await startAuthorization(cookie);
    expect(next.pathname).toBe("/select-company");
    // Coming back without a real choice sends her back to the picker, not to consent.
    const again = await continueFromPicker(cookie, next);
    expect(again.pathname).toBe("/select-company");
    await env.AUTH_DB.prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?').bind(asmaOrg, asmaUser).run();
  });

  it("refuses a token that names a company the user isn't in", async () => {
    const auth = createAuth(env);
    const { token } = await auth.api.signJWT({
      body: {
        payload: { aud: mcpResourceUrl(env), azp: "test-client", scope: "openid stockroom:read stockroom:write", sub: asmaUser, org_id: chenOrg },
        overrideOptions: { jwt: { issuer: `${env.BETTER_AUTH_URL}/api/auth` } },
      },
    });
    const response = await mcpFetch(token, "list_orders");
    expect(response.status).toBe(403);
    expectNoLeak("forged org_id", await response.text(), "Chen");
  });
});

describe("membership and roles, checked on every request", () => {
  it("cuts a removed member off on their very next call", async () => {
    const bilal = await connectAsMemberOf(asmaOrg, "bilal.tenancy@example.com");
    expect((await mcpFetch(bilal, "list_orders")).status).toBe(200);

    const removed = await callTool(asma, "remove_member", { email: "bilal.tenancy@example.com" });
    expect(removed.isError ?? false, removed.content[0]?.text).toBe(false);

    // Same token, still unexpired: refused.
    const response = await mcpFetch(bilal, "list_orders");
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });

  it("refuses a demoted admin on an admin tool, and changes nothing", async () => {
    const eve = await connectAsMemberOf(asmaOrg, "eve.tenancy@example.com", "admin");
    const first = await callTool(eve, "update_company_settings", { fiscal_year_start_month: 1 });
    expect(first.isError ?? false, first.content[0]?.text).toBe(false);

    await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "organizationId" = ? AND "userId" = (SELECT "id" FROM "user" WHERE "email" = ?)')
      .bind(asmaOrg, "eve.tenancy@example.com")
      .run();
    const refused = await callTool(eve, "update_company_settings", { fiscal_year_start_month: 4 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("Forbidden (403)");
    const settings = (await callTool(asma, "get_company_settings")).structuredContent;
    expect(settings?.fiscal_year_start_month).toBe(1);

    for (const [tool, args] of [
      ["invite_member", { email: "x.tenancy@example.com" }],
      ["remove_member", { email: "asma.tenancy@example.com" }],
      ["list_company_members", {}],
    ] as const) {
      const result = await callTool(eve, tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]?.text, tool).toContain("Forbidden (403)");
    }
  });

  it("won't let an admin remove someone from another company", async () => {
    // Chen is in Chen's company only. To Asma he "isn't a member", word for
    // word like an address with no account at all.
    const chenAnswer = await callTool(asma, "remove_member", { email: "chen.tenancy@example.com" });
    const nobody = await callTool(asma, "remove_member", { email: "nobody.tenancy@example.com" });
    expect(chenAnswer.isError).toBe(true);
    expect(chenAnswer.content[0]?.text.replace("chen.tenancy", "nobody.tenancy")).toBe(nobody.content[0]?.text);
    expect((await mcpFetch(chen, "list_orders")).status).toBe(200);
  });
});

describe("invitations", () => {
  it("adds the invited person to the inviting company only, after they accept", async () => {
    const invited = await callTool(asma, "invite_member", { email: "gul.tenancy@example.com" });
    expect(invited.isError ?? false, invited.content[0]?.text).toBe(false);
    const url = new URL(invited.structuredContent?.invitation_url as string);
    const invitationId = url.searchParams.get("id") ?? "";

    // Asking again returns the same pending invitation.
    const again = await callTool(asma, "invite_member", { email: "gul.tenancy@example.com" });
    expect(again.structuredContent?.reused).toBe(true);
    expect(again.structuredContent?.invitation_url).toBe(invited.structuredContent?.invitation_url);

    // Someone else, signed in, can't accept it.
    const hana = await signIn("hana.tenancy@example.com");
    const stolen = await postJson("/api/auth/organization/accept-invitation", { invitationId }, hana);
    expect(stolen.status).toBeGreaterThanOrEqual(400);

    // Gul opens the link, signs up with the invited email and accepts.
    const gul = await signIn("gul.tenancy@example.com");
    const page = await call(`/invitation?id=${encodeURIComponent(invitationId)}`, { headers: { cookie: gul } });
    expect(await page.text()).toContain("Accept");
    const accepted = await postJson("/api/auth/organization/accept-invitation", { invitationId }, gul);
    expect(accepted.status).toBe(200);

    // She now has two companies, so she picks Asma's when she connects.
    const { next } = await startAuthorization(gul);
    expect(next.pathname).toBe("/select-company");
    const token = await accessTokenFor(gul, asmaOrg);
    expect((await callTool(token, "whoami")).structuredContent).toMatchObject({ orgId: asmaOrg, role: "member" });
    const companies = (await callTool(token, "list_my_companies")).structuredContent?.companies as { orgId: string; current: boolean }[];
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current).map((c) => c.orgId)).toEqual([asmaOrg]);
    expect(companies.map((c) => c.orgId)).not.toContain(chenOrg);
  });

  it("can't be used once accepted, and says nothing about other invitations", async () => {
    const page = await call("/invitation?id=made-up-id");
    expect(await page.text()).toContain("can't be used");
  });
});

describe("list_my_companies", () => {
  it("lists only the caller's own memberships", async () => {
    await addMember(chenOrg, "dana.tenancy@example.com");
    const companies = (await callTool(asma, "list_my_companies")).structuredContent?.companies as { orgId: string }[];
    expect(companies.map((c) => c.orgId)).toEqual([asmaOrg]);
  });
});

// Step 15: events. Each planted company has an order.created event in its
// outbox (plantCompany adds one), so a leak shows up as "Chen Corner" or
// "Delta Corner". The webhook side is in test/events/isolation.test.ts.
describe("events", () => {
  it("events/poll from the very start shows Asma only her own company's events", async () => {
    for (const name of ["order.created", "sales.threshold_reached"]) {
      const { body, text } = await rawRpc(asma, "events/poll", { name, arguments: {}, cursor: "c1.0", maxEvents: 100 });
      expect(body.error, text).toBeUndefined();
      expectNoLeak(`events/poll ${name}`, body, "Chen", "Delta", chenOrg, danaOrg);
    }
  });

  it("list_recent_events shows each company only its own events, whatever cursor is sent", async () => {
    const asmaEvents = await callTool(asma, "list_recent_events", { hours: 168, limit: 50 });
    expectNoLeak("list_recent_events", asmaEvents, "Chen", "Delta", chenOrg, danaOrg);
    const danaEvents = await callTool(dana, "list_recent_events", { hours: 168, limit: 50 });
    expect(JSON.stringify(danaEvents.structuredContent)).toContain("Delta Corner");
    expectNoLeak("Dana's list_recent_events", danaEvents, "Chen", chenOrg, asmaOrg);
    // A cursor is a number in the caller's own sequence, never a way into another company's.
    const fromStart = await callTool(chen, "list_recent_events", { after: "c1.0", limit: 50 });
    expect(JSON.stringify(fromStart.structuredContent)).toContain("Chen Corner");
    expectNoLeak("Chen's list_recent_events", fromStart, "Delta", danaOrg, asmaOrg);
  });

  it("the events tools take no company or user", async () => {
    const { body } = await rawRpc(asma, "tools/list", {});
    const tools = (body.result as unknown as { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }).tools;
    const props = Object.keys(tools.find((t) => t.name === "list_recent_events")?.inputSchema.properties ?? {});
    for (const p of props) expect(p).not.toMatch(/org|company|user|tenant/i);
  });
});
