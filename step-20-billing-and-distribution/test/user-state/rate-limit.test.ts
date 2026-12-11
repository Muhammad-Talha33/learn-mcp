import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type UserState, WRITE_LIMIT, userStateFor } from "../../src/user-state";
import { type ToolResult, callTool, rpc, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";

// The per-user write rate limit through /mcp: every tool that writes is
// behind it, it is exact under truly simultaneous calls, it is per user, and
// tools that only read are never counted or refused.

const LIMITED = "Rate limit reached (429)";

/** Valid arguments for every write tool, so the call reaches the limit check and not a schema error. */
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  update_company_settings: { currency: "USD" },
  invite_member: { email: "limit.invitee@example.com" },
  remove_member: { email: "limit.invitee@example.com" },
  create_order: { customer_email: "someone@example.com", items: [{ product: "Any product", quantity: 1 }] },
  update_company_playbook: { sales_targets: ["Limit target"] },
  add_policy_document: { document_id: "limits", title: "Limits", text: "1. One rule." },
  add_to_draft: { items: [{ product: "Any product", quantity: 1 }] },
  clear_draft: {},
  submit_draft: {},
  bulk_import_orders: { csv: "order_ref,order_date,customer_email,product,quantity\nLIM-1,2026-01-05,someone@example.com,Any product,1" },
  start_sales_report: {},
  approve_report: { report_id: "RPT-AAAAAAAA" },
  // Step 14: the task-based report and its cancel.
  generate_sales_report: {},
  cancel_sales_report: { report_id: "RPT-AAAAAAAA" },
  // Step 15 adds no write tool (list_recent_events only reads). events/subscribe
  // is not a tool but counts towards the same limit: test/events/webhooks.test.ts.
  // Step 20: the write limit refuses upgrade_plan before it makes any Stripe call.
  upgrade_plan: { plan: "pro" },
};

type Who = { token: string; orgId: string; userId: string };

async function connect(email: string): Promise<Who> {
  const token = await connectAs(email);
  const me = (await callTool(token, "whoami")).structuredContent as { orgId: string; userId: string };
  return { token, ...me };
}

/** Records `count` write calls for the user just now, straight in their object, as if they had made them. */
async function useUp(who: Who, count: number = WRITE_LIMIT.calls, agoMs = 0): Promise<void> {
  await runInDurableObject(userStateFor(env, who), (_i: UserState, state) => {
    const now = Date.now() - agoMs;
    state.storage.kv.put("writes", Array.from({ length: count }, () => now));
  });
}

const isLimited = (r: ToolResult) => r.isError === true && (r.content[0]?.text ?? "").includes(LIMITED);

let admin: Who;

beforeAll(async () => {
  admin = await connect("limit.admin@example.com");
}, 120_000);

describe("every write tool is behind the limit", () => {
  it("lists exactly the write tools this test knows how to call", async () => {
    const { tools } = (await rpc(admin.token, "tools/list", {})).result as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
    const writes = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
    // A new write tool must be added here, and so be proven to be limited.
    expect(writes).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it("refuses each write tool once the limit is used up, changes nothing, and says when to try again", async () => {
    const before = await sql<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [admin.orgId], { org: admin.orgId });
    await useUp(admin);
    for (const [name, args] of Object.entries(WRITE_CALLS)) {
      const result = await callTool(admin.token, name, args);
      expect(isLimited(result), `${name}: ${result.content[0]?.text}`).toBe(true);
      const text = result.content[0]?.text ?? "";
      expect(text).toMatch(/Try again in \d+ seconds/);
      expect(text).toContain("don't retry sooner");
      expect(text).toContain("nothing was changed");
    }
    // update_company_settings would have saved a settings row; it never ran.
    const after = await sql<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [admin.orgId], { org: admin.orgId });
    expect(after).toEqual(before);
    // The draft tool never ran either.
    expect((await callTool(admin.token, "view_draft")).structuredContent?.has_draft).toBe(false);
  });

  it("still answers tools that only read, while writes are refused", async () => {
    await useUp(admin);
    for (const name of ["view_draft", "whoami", "get_company_playbook"]) {
      const result = await callTool(admin.token, name);
      expect(result.isError ?? false, `${name}: ${result.content[0]?.text}`).toBe(false);
    }
  });

  it("allows writes again once the calls are more than a minute old", async () => {
    await useUp(admin, WRITE_LIMIT.calls, WRITE_LIMIT.windowMs + 1_000);
    const result = await callTool(admin.token, "clear_draft");
    expect(result.isError ?? false, result.content[0]?.text).toBe(false);
  });
});

describe("exact under real parallel calls", () => {
  it(`lets exactly ${WRITE_LIMIT.calls} of 25 simultaneous write calls through /mcp`, async () => {
    const who = await connect("limit.parallel@example.com");
    const results = await Promise.all(Array.from({ length: 25 }, () => callTool(who.token, "clear_draft")));
    const passed = results.filter((r) => !r.isError);
    const limited = results.filter(isLimited);
    expect(passed).toHaveLength(WRITE_LIMIT.calls);
    expect(limited).toHaveLength(5);
    // Nothing else went wrong: every call either ran or was rate-limited.
    expect(passed.length + limited.length).toBe(25);
  });
});

describe("per user", () => {
  it("never counts one user's calls against another in the same company, or reads against anyone", async () => {
    const member = await connectAsMemberOf(admin.orgId, "limit.member@example.com");
    await useUp(admin);
    expect(isLimited(await callTool(admin.token, "clear_draft"))).toBe(true);
    // A colleague in the same company has their own object and their own count.
    expect((await callTool(member, "clear_draft")).isError ?? false).toBe(false);

    // Reads are never counted: 30 reads, then a full minute's worth of writes.
    const reader = await connect("limit.reader@example.com");
    for (let i = 0; i < 30; i++) expect((await callTool(reader.token, "view_draft")).isError ?? false).toBe(false);
    for (let i = 0; i < WRITE_LIMIT.calls; i++) expect((await callTool(reader.token, "clear_draft")).isError ?? false, `write ${i + 1}`).toBe(false);
    expect(isLimited(await callTool(reader.token, "clear_draft"))).toBe(true);
  });
});
