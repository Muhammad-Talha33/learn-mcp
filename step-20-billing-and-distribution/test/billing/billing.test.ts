import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { upgradeLinksHidden, verifyStripeSignature } from "../../src/billing";
import type { CompanyUsage } from "../../src/usage";
import { companyUsageFor } from "../../src/user-state";
import { type ToolResult, callToolOnce, orgOf, resetWriteLimit, rpc, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";
import { deliver, importState, message, row, startImport } from "../queues/helpers";

// Step 20: billing. The six tests prompt 5 asks for, then the plan check,
// the limit message and the cost confirmation.
//
// No test calls real Stripe. Checkout is a stubbed fetch that answers like
// Stripe's API in test mode, and every webhook event is built here and signed
// with the fake signing secret from vitest.config.ts, exactly as Stripe signs
// (HMAC-SHA256 of "<t>.<body>").

const testEnv = env as unknown as { STRIPE_WEBHOOK_SECRET: string; STRIPE_PRICE_PRO: string; STRIPE_PRICE_TEAM: string };

let n = 0;
/** A unique id with Stripe's prefix, letters and digits only. */
const stripeId = (prefix: string) => `${prefix}_${Date.now().toString(36)}${(++n).toString(36)}${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface StripeEventBody {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  data: { object: Record<string, unknown> };
}

function event(type: string, object: Record<string, unknown>, created = Math.floor(Date.now() / 1000)): StripeEventBody {
  return { id: stripeId("evt"), type, created, livemode: false, data: { object } };
}

/** POSTs an event to the Worker's webhook, signed with `secret`, and returns the status and outcome. */
async function sendEvent(body: StripeEventBody, secret = testEnv.STRIPE_WEBHOOK_SECRET): Promise<{ status: number; outcome?: string }> {
  const payload = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  const response = await exports.default.fetch(
    new Request("http://localhost/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${await hmacHex(secret, `${t}.${payload}`)}` },
      body: payload,
    }),
  );
  const json = (await response.json()) as { outcome?: string };
  return { status: response.status, outcome: json.outcome };
}

const completed = (sessionId: string, subscription: string, extra: Record<string, unknown> = {}) =>
  event("checkout.session.completed", {
    id: sessionId,
    object: "checkout.session",
    status: "complete",
    mode: "subscription",
    customer: stripeId("cus"),
    subscription,
    ...extra,
  });

const subscriptionEvent = (type: string, sub: string, status: string, price: string, created?: number, extra: Record<string, unknown> = {}) =>
  event(type, { id: sub, object: "subscription", status, items: { data: [{ price: { id: price } }] }, ...extra }, created);

/** What completion stored against the session: the subscription and customer. */
async function storedSubscription(org: string, sessionId: string) {
  const [checkout] = await sql<{ subscription_id: string | null }>(
    "SELECT subscription_id FROM billing_checkouts WHERE session_id = $1",
    [sessionId],
    { org },
  );
  const [plan] = await sql<{ stripe_customer_id: string | null }>("SELECT stripe_customer_id FROM company_plans WHERE org_id = $1", [org], { org });
  return { subscription: checkout?.subscription_id ?? null, customer: plan?.stripe_customer_id ?? null };
}

/** Records a Checkout session for a company in Neon, as createCheckout does. */
async function recordCheckout(org: string, plan: "pro" | "team", startedBy = "user-test"): Promise<string> {
  const sessionId = stripeId("cs_test");
  await sql("INSERT INTO billing_checkouts (session_id, org_id, plan, started_by) VALUES ($1, $2, $3, $4)", [sessionId, org, plan, startedBy], { org });
  return sessionId;
}

/** Puts a company on a plan straight in Neon (as the operator's billing:plan script does) and drops its cached copy. */
async function setPlan(org: string, plan: "free" | "pro" | "team", options: { custom?: number | null; subscription?: string } = {}) {
  await sql(
    `INSERT INTO company_plans (org_id, plan, status, custom_monthly_units, stripe_subscription_id) VALUES ($1, $2, 'active', $3, $4)
     ON CONFLICT (org_id) DO UPDATE SET plan = $2, status = 'active', custom_monthly_units = $3, stripe_subscription_id = $4`,
    [org, plan, options.custom ?? null, options.subscription ?? null],
    { org },
  );
  await runInDurableObject(companyUsageFor(env, { orgId: org }), (_instance: CompanyUsage, state) => {
    state.storage.kv.delete("plan");
  });
}

/** Sets this month's used units in the company's object. */
async function setUsed(org: string, used: number) {
  await runInDurableObject(companyUsageFor(env, { orgId: org }), (_instance: CompanyUsage, state) => {
    state.storage.kv.put("period", new Date().toISOString().slice(0, 7));
    state.storage.kv.put("used", used);
  });
}

async function planOf(org: string) {
  const [found] = await sql<{ plan: string; status: string; stripe_subscription_id: string | null }>(
    "SELECT plan, status, stripe_subscription_id FROM company_plans WHERE org_id = $1",
    [org],
    { org },
  );
  return found ?? null;
}

// A stand-in for Stripe's API: POST /v1/checkout/sessions answers a test-mode
// session. Anything else goes to the real fetch (nothing else here uses it).
const realFetch = globalThis.fetch;
let stripeCalls: string[] = [];
beforeEach(() => {
  stripeCalls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.stripe.com/")) {
      stripeCalls.push(url);
      const id = stripeId("cs_test");
      return Response.json({ id, object: "checkout.session", url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    return realFetch(input, init);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

let ownerA = "";
let orgA = "";
let ownerB = "";
let orgB = "";

beforeAll(async () => {
  ownerA = await connectAs("billing-a@example.com");
  orgA = await orgOf(ownerA);
  ownerB = await connectAs("billing-b@example.com");
  orgB = await orgOf(ownerB);
  await seedCompany(orgA);
}, 120_000);

describe("the six billing tests (prompt 5)", () => {
  it("1. refuses an upgrade started by a member, and creates no checkout", async () => {
    const member = await connectAsMemberOf(orgA, "billing-a-member@example.com", "member");
    await resetWriteLimit(member);
    const result = await callToolOnce(member, "upgrade_plan", { plan: "pro" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Forbidden (403)");
    expect(stripeCalls).toHaveLength(0);
    const sessions = await sql<{ n: number }>("SELECT count(*)::int AS n FROM billing_checkouts WHERE org_id = $1", [orgA], { org: orgA });
    expect(sessions[0]?.n).toBe(0);
  });

  it("2. a session created for A, whose metadata names B, can only change A", async () => {
    const sessionId = await recordCheckout(orgA, "pro");
    const sub = stripeId("sub");
    // Everything Stripe echoes back names B; only the stored session id counts.
    const customer = stripeId("cus");
    const forged = completed(sessionId, sub, { customer, client_reference_id: orgB, metadata: { org_id: orgB, plan: "team" } });
    expect(await sendEvent(forged)).toEqual({ status: 200, outcome: "applied" });
    expect(await planOf(orgA)).toMatchObject({ plan: "pro", status: "active", stripe_subscription_id: sub });
    expect(await planOf(orgB)).toBeNull();
    // Completion stored the subscription and customer against A, found from the stored session.
    expect(await storedSubscription(orgA, sessionId)).toEqual({ subscription: sub, customer });

    // A later subscription event carries only the subscription id. It is found
    // through that stored id, never through its metadata, which names B.
    const later = subscriptionEvent("customer.subscription.updated", sub, "active", testEnv.STRIPE_PRICE_TEAM, undefined, {
      customer,
      metadata: { org_id: orgB, plan: "team" },
    });
    expect(await sendEvent(later)).toEqual({ status: 200, outcome: "applied" });
    expect(await planOf(orgA)).toMatchObject({ plan: "team", status: "active", stripe_subscription_id: sub });
    expect(await planOf(orgB)).toBeNull();

    // A subscription nobody stored changes nobody, even when its metadata names A.
    const stranger = subscriptionEvent("customer.subscription.deleted", stripeId("sub"), "canceled", testEnv.STRIPE_PRICE_PRO, undefined, {
      metadata: { org_id: orgA },
    });
    expect(await sendEvent(stranger)).toEqual({ status: 200, outcome: "unknown_company" });
    expect(await planOf(orgA)).toMatchObject({ plan: "team", status: "active" });

    // A session nobody recorded changes nobody, whatever it says.
    const unknown = completed(stripeId("cs_test"), stripeId("sub"), { client_reference_id: orgB, metadata: { org_id: orgB, plan: "team" } });
    expect(await sendEvent(unknown)).toEqual({ status: 200, outcome: "unknown_company" });
    expect(await planOf(orgB)).toBeNull();

    // And an event signed with any other secret is refused before it is read.
    const badlySigned = completed(sessionId, sub);
    expect((await sendEvent(badlySigned, "test-wrong-signing-secret")).status).toBe(400);
  });

  it("3. handles a repeated event once", async () => {
    const owner = await connectAs("billing-dup@example.com");
    const org = await orgOf(owner);
    const sessionId = await recordCheckout(org, "team");
    const once = completed(sessionId, stripeId("sub"));
    expect(await sendEvent(once)).toEqual({ status: 200, outcome: "applied" });
    expect(await sendEvent(once)).toEqual({ status: 200, outcome: "duplicate" });
    const rows = await sql<{ n: number }>("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = $1", [once.id], { org });
    expect(rows[0]?.n).toBe(1);
    const audits = await sql<{ n: number }>("SELECT count(*)::int AS n FROM audit_log WHERE org_id = $1 AND action = 'billing.plan_changed'", [org], { org });
    expect(audits[0]?.n).toBe(1);
    expect(await planOf(org)).toMatchObject({ plan: "team", status: "active" });
  });

  it("4. ignores an event older than the last one applied", async () => {
    const owner = await connectAs("billing-order@example.com");
    const org = await orgOf(owner);
    const sessionId = await recordCheckout(org, "pro");
    const sub = stripeId("sub");
    const t = Math.floor(Date.now() / 1000);
    expect((await sendEvent({ ...completed(sessionId, sub), created: t })).outcome).toBe("applied");
    // The cancellation (newer) arrives before an update (older) Stripe sent earlier.
    expect((await sendEvent(subscriptionEvent("customer.subscription.deleted", sub, "canceled", testEnv.STRIPE_PRICE_PRO, t + 100))).outcome).toBe("applied");
    expect((await sendEvent(subscriptionEvent("customer.subscription.updated", sub, "active", testEnv.STRIPE_PRICE_TEAM, t + 50))).outcome).toBe("ignored_older");
    expect(await planOf(org)).toMatchObject({ plan: "free", status: "canceled" });
    const plan = await callToolOnce(owner, "get_my_plan");
    expect(plan.structuredContent).toMatchObject({ plan: "free", status: "canceled" });
  });

  it("5. lets exactly 10 of 20 concurrent calls through a limit of 10", async () => {
    const owner = await connectAs("billing-race@example.com");
    const org = await orgOf(owner);
    await seedCompany(org);
    await setPlan(org, "free", { custom: 10 });
    await setUsed(org, 0);
    const results = await Promise.all(Array.from({ length: 20 }, () => callToolOnce(owner, "describe_schema")));
    const through = results.filter((r) => !r.isError);
    const stopped = results.filter((r) => r.isError);
    expect(through).toHaveLength(10);
    expect(stopped).toHaveLength(10);
    for (const r of stopped) expect(r.content[0]?.text).toContain("Monthly limit reached");
    const plan = (await callToolOnce(owner, "get_my_plan")).structuredContent as { used_units: number; remaining_units: number };
    expect(plan).toMatchObject({ used_units: 10, remaining_units: 0 });
  });

  it("6. a cancellation while an import is queued stops it at its next run-time check", async () => {
    const owner = await connectAs("billing-cancel@example.com");
    const org = await orgOf(owner);
    const userId = ((await callToolOnce(owner, "whoami")).structuredContent as { userId: string }).userId;
    const sessionId = await recordCheckout(org, "pro", userId);
    const sub = stripeId("sub");
    expect((await sendEvent(completed(sessionId, sub))).outcome).toBe("applied");
    expect((await storedSubscription(org, sessionId)).subscription).toBe(sub);

    // An import of 200 rows, allowed on Pro (500), queued in two batches.
    const who = { orgId: org, userId };
    const importId = await startImport(who, 200, 2);
    // The subscription is cancelled before the consumer reaches it: Free allows 50 rows.
    // The cancellation is found through the stored subscription id; its metadata
    // (naming company B) is ignored, so B's plan doesn't move.
    const cancelled = subscriptionEvent("customer.subscription.deleted", sub, "canceled", testEnv.STRIPE_PRICE_PRO, undefined, {
      metadata: { org_id: orgB },
    });
    expect((await sendEvent(cancelled)).outcome).toBe("applied");
    expect(await planOf(org)).toMatchObject({ plan: "free", status: "canceled" });
    expect(await planOf(orgB)).toBeNull();

    const { explicitAcks } = await deliver([message(who, importId, 1, [row(2, { order_ref: "BILL-CXL-1" })])]);
    expect(explicitAcks).toHaveLength(1);
    const state = await importState(who, importId);
    expect(state.status).toBe("refused");
    expect(state.stop_reason).toContain("Free plan");
    expect(state.rows).toHaveLength(0);
  });
});

describe("the plan check at the start of every call", () => {
  it("over the limit: a clear, recoverable refusal, with a Checkout link for an admin and none for a member", async () => {
    const owner = await connectAs("billing-limit@example.com");
    const org = await orgOf(owner);
    await setPlan(org, "free");
    await setUsed(org, 100);
    const refused = await callToolOnce(owner, "describe_schema");
    expect(refused.isError).toBe(true);
    const text = refused.content[0]?.text ?? "";
    expect(text).toContain("Monthly limit reached");
    expect(text).toContain("100 units a month");
    expect(text).toMatch(/starts again on \d{4}-\d{2}-01/);
    expect(text).toMatch(/https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
    expect(text).toContain("never in this chat");
    // Asking again reuses the same session, rather than opening another.
    await callToolOnce(owner, "describe_schema");
    expect(stripeCalls).toHaveLength(1);

    const member = await connectAsMemberOf(org, "billing-limit-member@example.com", "member");
    const forMember = (await callToolOnce(member, "describe_schema")).content[0]?.text ?? "";
    expect(forMember).toContain("Only a company admin can upgrade");
    expect(forMember).not.toContain("checkout.stripe.com");

    // Free tools still work at the limit.
    expect((await callToolOnce(owner, "get_my_plan")).isError ?? false).toBe(false);
    expect((await callToolOnce(owner, "whoami")).isError ?? false).toBe(false);
  });

  it("refuses a report longer than the plan allows, and counts nothing for it", async () => {
    const owner = await connectAs("billing-feature@example.com");
    const org = await orgOf(owner);
    await setPlan(org, "free");
    await setUsed(org, 0);
    await resetWriteLimit(owner);
    const refused = await callToolOnce(owner, "start_sales_report", { from: "2026-01", to: "2026-06" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("up to 3 months");
    const plan = (await callToolOnce(owner, "get_my_plan")).structuredContent as { used_units: number };
    expect(plan.used_units).toBe(0);
  });

  it("upgrade_plan: a URL elicitation to Stripe Checkout, or the plain link", async () => {
    const owner = await connectAs("billing-upgrade@example.com");
    const org = await orgOf(owner);
    await setPlan(org, "free");
    await resetWriteLimit(owner);

    const urlMeta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "vitest-url", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
    };
    const asked = (await rpc(owner, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" } }, "upgrade_plan", urlMeta)).result as {
      resultType: string;
      inputRequests: Record<string, { method: string; params: { mode?: string; url: string; message: string } }>;
    };
    expect(asked.resultType).toBe("input_required");
    expect(asked.inputRequests.checkout?.method).toBe("elicitation/create");
    expect(asked.inputRequests.checkout?.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);

    const plain = await callToolOnce(owner, "upgrade_plan", { plan: "pro" });
    expect(plain.isError ?? false).toBe(false);
    expect(plain.structuredContent).toMatchObject({ plan: "pro", status: "checkout_ready" });
    expect(plain.content[0]?.text).toContain("never in this chat");
    // Both sessions are recorded for this company only; the plan is unchanged until the webhook.
    const sessions = await sql<{ n: number }>("SELECT count(*)::int AS n FROM billing_checkouts WHERE org_id = $1", [org], { org });
    expect(sessions[0]?.n).toBe(2);
    expect(await planOf(org)).toMatchObject({ plan: "free" });
  });

  it("a costly report asks first, in a form that states its share of the monthly limit", async () => {
    const owner = await connectAs("billing-costly@example.com");
    const org = await orgOf(owner);
    await setPlan(org, "pro");
    await setUsed(org, 0);
    await resetWriteLimit(owner);
    const formMeta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "vitest-forms", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    };
    const args = { from: "2026-01", to: "2026-12" };
    const first = (await rpc(owner, "tools/call", { name: "start_sales_report", arguments: args }, "start_sales_report", formMeta)).result as {
      resultType: string;
      requestState: string;
      inputRequests: Record<string, { params: { message: string } }>;
    };
    expect(first.resultType).toBe("input_required");
    const message = first.inputRequests.confirm?.params.message ?? "";
    expect(message).toContain("240 of your company's 2,000 monthly units");
    expect(message).toContain("12%");
    expect(message).not.toContain("can't be undone");
    // Asking counts nothing.
    expect(((await callToolOnce(owner, "get_my_plan")).structuredContent as { used_units: number }).used_units).toBe(0);

    // Declining runs nothing and counts nothing.
    const declined = (await rpc(
      owner,
      "tools/call",
      { name: "start_sales_report", arguments: args, requestState: first.requestState, inputResponses: { confirm: { action: "decline" } } },
      "start_sales_report",
      formMeta,
    )).result as ToolResult;
    expect(declined.structuredContent).toMatchObject({ confirmation: { status: "cancelled" } });
    expect(((await callToolOnce(owner, "get_my_plan")).structuredContent as { used_units: number }).used_units).toBe(0);
  });
});

describe("the pieces on their own", () => {
  it("hides upgrade links only for the clients listed", () => {
    // cf types the deployed value ("none") as a literal; a listing sets other values.
    const hiddenFor = (value: string) =>
      ({ UPGRADE_LINKS_HIDDEN_FOR: value }) as unknown as Parameters<typeof upgradeLinksHidden>[0];
    expect(upgradeLinksHidden(hiddenFor("none"), "https://chatgpt.com/connector")).toBe(false);
    expect(upgradeLinksHidden(hiddenFor(""), "anything")).toBe(false);
    const chatgpt = hiddenFor("https://chatgpt.com/, client-xyz");
    expect(upgradeLinksHidden(chatgpt, "https://chatgpt.com/connector_platform_oauth")).toBe(true);
    expect(upgradeLinksHidden(chatgpt, "client-xyz")).toBe(true);
    expect(upgradeLinksHidden(chatgpt, "https://claude.ai/oauth/claude-code-client-metadata")).toBe(false);
  });

  it("accepts Stripe's signature only on the exact body, with the right secret, within five minutes", async () => {
    const secret = testEnv.STRIPE_WEBHOOK_SECRET;
    const body = '{"id":"evt_1"}';
    const t = 1_800_000_000;
    const header = `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
    expect(await verifyStripeSignature(body, header, secret, t + 10)).toBe(true);
    expect(await verifyStripeSignature(`${body} `, header, secret, t + 10)).toBe(false);
    expect(await verifyStripeSignature(body, header, "test-other-signing-secret", t + 10)).toBe(false);
    expect(await verifyStripeSignature(body, header, secret, t + 301)).toBe(false);
    expect(await verifyStripeSignature(body, null, secret, t)).toBe(false);
  });
});
