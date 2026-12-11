import { z } from "zod";
import { auditBackground } from "./audit";
import type { Query } from "./db";
import { type CompanyPlan, type PaidPlanId, type PlanId, PLANS, companyPlan, isPlanId } from "./plans";
import type { Tenant } from "./tenant";
import { billingData, billingLookup } from "./tenant-router";
import { companyUsageFor } from "./user-state";

// Step 20: the billing module. The ONLY file that talks to Stripe, reads the
// Stripe secrets, or writes a company's plan (ARCHITECTURE.md rule 12).
//
// The flow (book lesson 17.9: value on the server, a plan check on every
// call, payment outside the AI):
//
//   1. upgrade_plan (an owner or admin) calls createCheckout(): the server
//      creates a Stripe Checkout session for the company and the plan, and
//      records the session id against the company in Neon (billing_checkouts).
//      The user pays on Stripe's own page, reached by a link: card details
//      never pass through the chat, the model or this server.
//   2. Stripe calls POST /stripe/webhook. handleStripeWebhook() verifies
//      Stripe's signature on the raw body (Web Crypto, no SDK), finds the
//      company ONLY from the stored Checkout record (one narrow lookup,
//      src/db.ts), then works in that company with the step 6 tenant helper:
//      each event is recorded once (stripe_events), an event older than the
//      last one applied is ignored, and the plan changes.
//   3. The company's CompanyUsage object forgets its cached plan, so the
//      next tool call counts against the new limit.
//
// Test mode only: a live key (sk_live_ / rk_live_) is refused, and a live
// event is ignored. Nothing here trusts metadata Stripe echoes back.

/** A Stripe secret key this server accepts: test mode only. */
const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9]{10,}$/;
const PRICE_ID = /^price_[A-Za-z0-9]{6,}$/;
/** How old a signed webhook may be, as Stripe's own libraries allow by default. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;
/** Stripe events are small; anything bigger isn't one. */
const MAX_WEBHOOK_BYTES = 256 * 1024;

export type BillingEnv = Pick<
  Env,
  | "HYPERDRIVE"
  | "COMPANY_USAGE"
  | "BETTER_AUTH_URL"
  | "STRIPE_SECRET_KEY"
  | "STRIPE_WEBHOOK_SECRET"
  | "STRIPE_PRICE_PRO"
  | "STRIPE_PRICE_TEAM"
  | "DEFAULT_PLAN"
  | "UPGRADE_LINKS_HIDDEN_FOR"
>;

/** The plan a company has before it ever buys one (env DEFAULT_PLAN, "free" when deployed). */
export function defaultPlan(env: Pick<BillingEnv, "DEFAULT_PLAN">): PlanId {
  return isPlanId(env.DEFAULT_PLAN) ? env.DEFAULT_PLAN : "free";
}

// ---------------------------------------------------------------------------
// Reading a company's plan
// ---------------------------------------------------------------------------

interface PlanRow {
  plan: string;
  status: CompanyPlan["status"];
  custom_monthly_units: number | null;
  stripe_customer_id: string | null;
}

async function planRow(query: Query, org: string): Promise<PlanRow | undefined> {
  const [row] = await query<PlanRow & Record<string, unknown>>(
    "SELECT plan, status, custom_monthly_units, stripe_customer_id FROM company_plans WHERE org_id = $1",
    [org],
  );
  return row;
}

function toCompanyPlan(env: Pick<BillingEnv, "DEFAULT_PLAN">, row: PlanRow | undefined): CompanyPlan {
  if (!row || !isPlanId(row.plan)) return companyPlan(defaultPlan(env));
  // A cancelled subscription is the free plan; past_due keeps its plan while
  // Stripe retries the card (Stripe ends the subscription if it never pays).
  if (row.status === "canceled") return companyPlan("free", "canceled", row.custom_monthly_units);
  return companyPlan(row.plan, row.status, row.custom_monthly_units);
}

/** The company's plan, read from Neon (the shared database, whatever the company's tier). */
export async function readPlan(env: Pick<BillingEnv, "HYPERDRIVE" | "DEFAULT_PLAN">, orgId: string): Promise<CompanyPlan> {
  const row = await billingData(env, orgId).run((query) => planRow(query, orgId));
  return toCompanyPlan(env, row);
}

// ---------------------------------------------------------------------------
// Creating a Checkout session
// ---------------------------------------------------------------------------

/** Who may start a purchase: company owners and admins (Better Auth's owner is an admin here). */
export function mayStartUpgrade(role: Tenant["role"]): boolean {
  return role === "admin";
}

/**
 * Whether upgrade links are hidden for this client (env
 * UPGRADE_LINKS_HIDDEN_FOR: client ids or id prefixes, comma-separated).
 * For a listing whose rules forbid selling in the app, such as ChatGPT's:
 * the limits still apply, only the link is left out (DISTRIBUTION.md).
 */
export function upgradeLinksHidden(env: Pick<BillingEnv, "UPGRADE_LINKS_HIDDEN_FOR">, clientId: string): boolean {
  return (env.UPGRADE_LINKS_HIDDEN_FOR ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "" && entry !== "none")
    .some((entry) => clientId === entry || clientId.startsWith(entry));
}

export type Checkout = { ok: true; url: string; sessionId: string } | { ok: false; reason: string };

function priceFor(env: Pick<BillingEnv, "STRIPE_PRICE_PRO" | "STRIPE_PRICE_TEAM">, plan: PaidPlanId): string | null {
  const price = plan === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_TEAM;
  return typeof price === "string" && PRICE_ID.test(price) ? price : null;
}

/** The paid plan a Stripe price id stands for, if it is one of ours. */
function planForPrice(env: Pick<BillingEnv, "STRIPE_PRICE_PRO" | "STRIPE_PRICE_TEAM">, price: unknown): PaidPlanId | null {
  if (typeof price !== "string") return null;
  if (price === priceFor(env, "pro")) return "pro";
  if (price === priceFor(env, "team")) return "team";
  return null;
}

const CheckoutSession = z.object({
  id: z.string().regex(/^cs_test_[A-Za-z0-9]{1,250}$/),
  url: z.string().url().startsWith("https://checkout.stripe.com/"),
});

/**
 * Creates a Stripe Checkout session for the caller's company and records it.
 * The caller has already checked the role. Never throws for Stripe's own
 * problems: the reason comes back for the tool to tell the user.
 */
export async function createCheckout(env: BillingEnv, tenant: Pick<Tenant, "orgId" | "userId">, plan: PaidPlanId): Promise<Checkout> {
  const key = env.STRIPE_SECRET_KEY ?? "";
  if (!TEST_KEY.test(key)) {
    return { ok: false, reason: "Payments aren't set up on this server yet (it accepts only a Stripe test-mode key)." };
  }
  const price = priceFor(env, plan);
  if (!price) return { ok: false, reason: `The ${PLANS[plan].name} plan has no Stripe price set on this server yet.` };

  const data = billingData(env, tenant.orgId);
  const current = await data.run((query) => planRow(query, tenant.orgId));
  const origin = env.BETTER_AUTH_URL.replace(/\/+$/, "");
  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: `${origin}/billing/done?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/billing/cancelled`,
    // For people reading Stripe's dashboard only. The webhook never trusts
    // these: it finds the company from the session id stored below.
    client_reference_id: tenant.orgId,
    "metadata[plan]": plan,
  });
  if (current?.stripe_customer_id) form.set("customer", current.stripe_customer_id);

  let response: Response;
  try {
    response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/x-www-form-urlencoded",
        // A retry of this same request can't make a second session.
        "idempotency-key": crypto.randomUUID(),
      },
      body: form,
    });
  } catch {
    return { ok: false, reason: "Stripe couldn't be reached just now. Try again in a minute." };
  }
  if (!response.ok) {
    // Stripe's message can name the key or the price; the log gets the status only.
    console.error(JSON.stringify({ org: tenant.orgId, event: "stripe_checkout_failed", status: response.status }));
    return { ok: false, reason: "Stripe didn't accept the checkout request. Nothing was charged. Try again later, or tell the server's operator." };
  }
  const session = CheckoutSession.safeParse(await response.json().catch(() => null));
  if (!session.success) return { ok: false, reason: "Stripe's answer wasn't a test-mode checkout session, so it wasn't used." };

  await data.run(
    (query) =>
      query("INSERT INTO billing_checkouts (session_id, org_id, plan, started_by) VALUES ($1, $2, $3, $4)", [
        session.data.id,
        tenant.orgId,
        plan,
        tenant.userId,
      ]),
    { write: true },
  );
  console.log(JSON.stringify({ org: tenant.orgId, event: "checkout_created", plan }));
  return { ok: true, url: session.data.url, sessionId: session.data.id };
}

/**
 * A Checkout link for a limit message: made for admins only, reused for 30
 * minutes so a model retrying doesn't open many sessions, and left out for
 * clients whose listing hides upgrade links.
 */
export async function upgradeLinkFor(
  env: BillingEnv,
  tenant: Pick<Tenant, "orgId" | "userId" | "role" | "clientId">,
  plan: PaidPlanId,
): Promise<{ url: string } | { reason: string }> {
  if (upgradeLinksHidden(env, tenant.clientId)) return { reason: "hidden" };
  if (!mayStartUpgrade(tenant.role)) return { reason: "member" };
  const usage = companyUsageFor(env, tenant);
  const cached = await usage.checkoutLink(plan);
  if (cached) return { url: cached };
  const checkout = await createCheckout(env, tenant, plan);
  if (!checkout.ok) return { reason: checkout.reason };
  await usage.rememberCheckoutLink(plan, checkout.url);
  return { url: checkout.url };
}

// ---------------------------------------------------------------------------
// The webhook
// ---------------------------------------------------------------------------

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares two strings in time that doesn't depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Verifies a Stripe-Signature header (t=<unix seconds>,v1=<hex>[,v1=...])
 * against the raw body, as Stripe documents: HMAC-SHA256 of "<t>.<body>"
 * with the endpoint's signing secret (whsec_...), and t within five minutes.
 */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header || !secret) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [name, value] = part.split("=", 2).map((s) => s.trim());
    if (name === "t" && value && /^[0-9]{1,12}$/.test(value)) timestamp = Number(value);
    if (name === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
  return signatures.some((signature) => sameText(signature, expected));
}

const HANDLED = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"] as const;
type Handled = (typeof HANDLED)[number];

const StripeEvent = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]{1,200}$/),
  type: z.string().regex(/^[a-z][a-z0-9_.]{0,99}$/),
  created: z.number().int().nonnegative(),
  livemode: z.boolean(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
type StripeEventT = z.infer<typeof StripeEvent>;

const SessionObject = z.object({
  id: z.string().regex(/^cs_test_[A-Za-z0-9]{1,250}$/),
  status: z.string().nullish(),
  mode: z.string().nullish(),
  customer: z.string().regex(/^cus_[A-Za-z0-9]{1,200}$/).nullish(),
  subscription: z.string().regex(/^sub_[A-Za-z0-9]{1,200}$/).nullish(),
});

const SubscriptionObject = z.object({
  id: z.string().regex(/^sub_[A-Za-z0-9]{1,200}$/),
  status: z.string(),
  items: z.object({ data: z.array(z.object({ price: z.object({ id: z.string() }) })) }).nullish(),
});

export type WebhookOutcome = "applied" | "ignored_older" | "ignored" | "duplicate" | "unknown_company";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The id the event is looked up by: the Checkout session or the subscription. */
function lookupIdOf(event: StripeEventT & { type: Handled }): string | null {
  const id = event.data.object.id;
  if (typeof id !== "string") return null;
  if (event.type === "checkout.session.completed") return /^cs_test_[A-Za-z0-9]{1,250}$/.test(id) ? id : null;
  return /^sub_[A-Za-z0-9]{1,200}$/.test(id) ? id : null;
}

interface CheckoutRecord {
  org_id: string;
  plan: PaidPlanId;
  session_id: string;
}

interface Change {
  plan: PlanId;
  status: CompanyPlan["status"];
  customer?: string | null;
  subscription?: string | null;
}

/** What one event means for the company's plan, or null when it changes nothing. */
function changeFor(env: BillingEnv, event: StripeEventT & { type: Handled }, record: CheckoutRecord, current: { plan: string; stripe_subscription_id: string | null }): Change | null {
  if (event.type === "checkout.session.completed") {
    const session = SessionObject.safeParse(event.data.object);
    if (!session.success || session.data.status !== "complete" || session.data.mode !== "subscription") return null;
    // The plan comes from OUR record of the session, never from metadata.
    return { plan: record.plan, status: "active", customer: session.data.customer ?? null, subscription: session.data.subscription ?? null };
  }
  const subscription = SubscriptionObject.safeParse(event.data.object);
  if (!subscription.success) return null;
  // Only the company's current subscription moves its plan; an old one
  // (replaced by a later purchase) is ignored.
  if (current.stripe_subscription_id !== subscription.data.id) return null;
  if (event.type === "customer.subscription.deleted") return { plan: "free", status: "canceled" };
  switch (subscription.data.status) {
    case "active":
    case "trialing": {
      const plan = planForPrice(env, subscription.data.items?.data[0]?.price.id) ?? (isPlanId(current.plan) ? current.plan : record.plan);
      return { plan, status: "active" };
    }
    case "past_due":
      return { plan: isPlanId(current.plan) ? current.plan : record.plan, status: "past_due" };
    case "canceled":
    case "unpaid":
    case "incomplete_expired":
      return { plan: "free", status: "canceled" };
    default:
      return null;
  }
}

/**
 * POST /stripe/webhook. Answers 400 for a bad signature or body (Stripe
 * shows it as a failed delivery), 503 when the database is away (Stripe
 * retries), and 200 for everything it handled, ignored or already had.
 */
export async function handleStripeWebhook(request: Request, env: BillingEnv): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_WEBHOOK_BYTES) return json({ error: "too_large" }, 413);
  // The signature covers the exact bytes Stripe sent: read them as text and
  // verify before parsing anything.
  const payload = await request.text();
  if (payload.length > MAX_WEBHOOK_BYTES) return json({ error: "too_large" }, 413);
  if (!(await verifyStripeSignature(payload, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET ?? ""))) {
    console.warn(JSON.stringify({ event: "stripe_webhook_bad_signature" }));
    return json({ error: "invalid_signature" }, 400);
  }
  let parsed: StripeEventT;
  try {
    parsed = StripeEvent.parse(JSON.parse(payload));
  } catch {
    return json({ error: "invalid_event" }, 400);
  }
  if (parsed.livemode) {
    // Test mode only: a live event is never applied.
    console.warn(JSON.stringify({ event: "stripe_webhook_live_ignored", stripeEvent: parsed.id }));
    return json({ received: true, outcome: "ignored" });
  }
  if (!(HANDLED as readonly string[]).includes(parsed.type)) return json({ received: true, outcome: "ignored" });
  const event = parsed as StripeEventT & { type: Handled };

  try {
    const outcome = await applyEvent(env, event);
    console.log(JSON.stringify({ ...(outcome.org ? { org: outcome.org } : {}), event: "stripe_webhook", type: event.type, stripeEvent: event.id, outcome: outcome.outcome }));
    return json({ received: true, outcome: outcome.outcome });
  } catch (error) {
    console.error(JSON.stringify({ event: "stripe_webhook_failed", type: event.type, stripeEvent: event.id, error: error instanceof Error ? error.name : "unknown" }));
    // Stripe retries a 5xx with backoff for up to three days.
    return json({ error: "temporarily_unavailable" }, 503);
  }
}

/** Applies one verified event. Exported for the tests. */
export async function applyEvent(env: BillingEnv, event: StripeEventT & { type: Handled }): Promise<{ outcome: WebhookOutcome; org?: string }> {
  const lookupId = lookupIdOf(event);
  if (!lookupId) return { outcome: "ignored" };

  // 1. The one narrow lookup: which company created this session (or the
  //    subscription recorded from it). No company is set yet, and the policy
  //    shows this one row only.
  const [record] = await billingLookup(env, lookupId, (query) =>
    query<CheckoutRecord & Record<string, unknown>>(
      "SELECT org_id, plan, session_id FROM billing_checkouts WHERE session_id = $1 OR subscription_id = $1 LIMIT 1",
      [lookupId],
    ),
  );
  if (!record) return { outcome: "unknown_company" };
  const org = record.org_id;

  // 2. Everything else in that company, with the tenant helper, in one transaction.
  const outcome = await billingData(env, org).run(
    async (query): Promise<WebhookOutcome> => {
      // The company's row, locked, so two events for it are applied one after the other.
      await query("INSERT INTO company_plans (org_id, plan) VALUES ($1, $2) ON CONFLICT (org_id) DO NOTHING", [org, defaultPlan(env)]);
      const [current] = await query<{ plan: string; stripe_subscription_id: string | null; last_event_created: string } & Record<string, unknown>>(
        "SELECT plan, stripe_subscription_id, last_event_created::text FROM company_plans WHERE org_id = $1 FOR UPDATE",
        [org],
      );
      if (!current) throw new Error("company_plans row missing after insert");
      const older = event.created < Number(current.last_event_created);
      const change = older ? null : changeFor(env, event, record, current);
      const verdict: WebhookOutcome = older ? "ignored_older" : change ? "applied" : "ignored";

      // Each event id once: a retried delivery finds its row and stops here.
      const recorded = await query(
        "INSERT INTO stripe_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING RETURNING 1",
        [event.id, org, event.type, event.created, verdict],
      );
      if (recorded.length === 0) return "duplicate";
      if (!change) return verdict;

      await query(
        `UPDATE company_plans
         SET plan = $2, status = $3,
             stripe_customer_id = COALESCE($4, stripe_customer_id),
             stripe_subscription_id = CASE WHEN $5::text IS NULL THEN stripe_subscription_id ELSE $5 END,
             custom_monthly_units = CASE WHEN plan = $2 THEN custom_monthly_units ELSE NULL END,
             last_event_created = $6, updated_at = now()
         WHERE org_id = $1`,
        [org, change.plan, change.status, change.customer ?? null, change.subscription ?? null, event.created],
      );
      if (event.type === "checkout.session.completed") {
        await query("UPDATE billing_checkouts SET completed_at = now(), subscription_id = $2 WHERE session_id = $1", [record.session_id, change.subscription ?? null]);
      }
      await auditBackground(query, org, "service:stripe-webhook", { action: "billing.plan_changed", outcome: "ok" }, event.id);
      return "applied";
    },
    { write: true },
  );

  // 3. The next tool call reads the new plan.
  if (outcome === "applied") await companyUsageFor(env, { orgId: org }).forgetPlan();
  return { outcome, org };
}
