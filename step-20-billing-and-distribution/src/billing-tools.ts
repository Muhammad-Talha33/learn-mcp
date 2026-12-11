import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type McpServer, type ServerContext, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type BillingEnv, createCheckout, mayStartUpgrade, readPlan, upgradeLinksHidden } from "./billing";
import { PAID_PLANS, PLANS, PLAN_IDS, type PaidPlanId, percent, suggestedPlan } from "./plans";
import { type Tenant, logFields } from "./tenant";
import { READ_ONLY, forbidden, recoverable, refusal } from "./tool-helpers";
import { companyUsageFor } from "./user-state";
import { widgetMeta } from "./widgets";
import type { WriteLimit } from "./write-limit";

// Step 20: the two billing tools.
//
//   get_my_plan   the company's plan, this month's usage and limits, in text
//                 and in a small plan-and-usage screen. Free, for anyone in
//                 the company. It never contains a checkout: payment is never
//                 started from a screen (book lesson 20.15).
//   upgrade_plan  for company admins (owners are admins here): creates a
//                 Stripe Checkout session for the company and hands the user
//                 the link, through a URL-mode elicitation when the client
//                 supports one, otherwise as a plain link in the answer. The
//                 user pays on Stripe's page. The plan changes only when
//                 Stripe's signed webhook arrives (src/billing.ts), never here.

const fmt = (n: number) => n.toLocaleString("en-US");

const PlanOut = z.object({
  plan: z.enum(PLAN_IDS).describe("The company's plan."),
  plan_name: z.string(),
  price: z.string().describe("What the plan costs, for people. Stripe charges its own price."),
  status: z.enum(["active", "past_due", "canceled"]).describe("past_due: Stripe is retrying a payment; the plan still works meanwhile."),
  custom_limit: z.boolean().describe("Whether the operator set a custom monthly limit for this company."),
  period: z.string().describe("The month being counted, YYYY-MM (UTC)."),
  monthly_units: z.number().describe("Units included each month."),
  used_units: z.number(),
  remaining_units: z.number(),
  used_percent: z.number(),
  resets_at: z.string().describe("When the count starts again (ISO 8601, UTC)."),
  limits: z.object({ max_report_months: z.number(), max_import_rows: z.number() }),
  next_plan: z.enum(PAID_PLANS).nullable().describe("The plan an upgrade would move to, or null on the largest plan."),
  can_upgrade: z.boolean().describe("Whether this user can start an upgrade with upgrade_plan here (an admin, in a client that shows upgrade links)."),
  plans: z.array(
    z.object({ plan: z.enum(PLAN_IDS), name: z.string(), price: z.string(), monthly_units: z.number(), max_report_months: z.number(), max_import_rows: z.number() }),
  ),
});

/** Whether the client declared URL-mode elicitation on this request. */
export function clientSupportsUrlElicitation(ctx: Pick<ServerContext, "mcpReq">): boolean {
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const capabilities = envelope["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { url?: unknown } } | undefined;
  return capabilities?.elicitation?.url !== undefined;
}

const CHECKOUT_KEY = "checkout";

export function registerBillingTools(server: McpServer, env: BillingEnv, tenant: Tenant, limited: WriteLimit): void {
  const usage = companyUsageFor(env, tenant);
  // A listing whose rules forbid selling in the app (ChatGPT's, section 5.1):
  // the limits still apply, but no plan catalogue, no upgrade prompt and no
  // upgrade_plan tool are shown to this client (DISTRIBUTION.md).
  const hidden = upgradeLinksHidden(env, tenant.clientId);

  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show my plan and usage",
      description:
        "Show the signed-in company's Stockroom plan (Free, Pro or Team), how many of this month's units it has used and has left, when the count starts again, " +
        "and what the plan allows (the longest sales report and the largest import), as text and a small plan-and-usage screen in clients that show screens. " +
        "Use it when the user asks about their plan, their limits or usage, why a call was refused for the limit, or after paying to check the upgrade arrived. " +
        "A unit is one ordinary tool call; searches cost 2, a sales report 20 per month it covers, and an import 1 per 10 rows. It costs nothing and changes nothing. To upgrade, use upgrade_plan.",
      inputSchema: z.object({}),
      outputSchema: PlanOut,
      annotations: { title: "Show my plan and usage", ...READ_ONLY },
      _meta: widgetMeta("planUsage"),
    },
    recoverable(tenant, "get_my_plan", async () => {
      // Always read the plan fresh, so an upgrade shows as soon as Stripe's
      // webhook has changed it; the object caches this copy for the next calls.
      const plan = await readPlan(env, tenant.orgId);
      const now = await usage.peek(plan);
      const limits = PLANS[plan.plan];
      const next = suggestedPlan(plan.plan);
      const canUpgrade = next !== null && mayStartUpgrade(tenant.role) && !hidden;
      const used = now.used;
      const remaining = Math.max(0, plan.monthlyUnits - used);
      const structured: z.infer<typeof PlanOut> = {
        plan: plan.plan,
        plan_name: limits.name,
        price: limits.price,
        status: plan.status,
        custom_limit: plan.custom,
        period: now.period,
        monthly_units: plan.monthlyUnits,
        used_units: used,
        remaining_units: remaining,
        used_percent: percent(used, plan.monthlyUnits),
        resets_at: now.resetsAt,
        limits: { max_report_months: limits.maxReportMonths, max_import_rows: limits.maxImportRows },
        next_plan: hidden ? null : next,
        can_upgrade: canUpgrade,
        plans: (hidden ? [] : PLAN_IDS).map((id) => ({
          plan: id,
          name: PLANS[id].name,
          price: PLANS[id].price,
          monthly_units: PLANS[id].monthlyUnits,
          max_report_months: PLANS[id].maxReportMonths,
          max_import_rows: PLANS[id].maxImportRows,
        })),
      };
      const lines = [
        `Plan: ${limits.name} (${limits.price})${plan.custom ? ", with a custom limit" : ""}${plan.status === "past_due" ? ". Stripe is retrying a payment; the plan still works meanwhile" : ""}${plan.status === "canceled" ? ". The paid subscription was cancelled, so the Free plan applies" : ""}.`,
        `This month (${now.period}): ${fmt(used)} of ${fmt(plan.monthlyUnits)} units used (${structured.used_percent}%), ${fmt(remaining)} left. The count starts again on ${now.resetsAt.slice(0, 10)}.`,
        `Longest sales report: ${limits.maxReportMonths} months. Largest import: ${fmt(limits.maxImportRows)} rows.`,
        hidden
          ? "A company admin manages the plan from the company's Stockroom account."
          : next === null
          ? "This is the largest plan."
          : canUpgrade
            ? `An admin can upgrade to ${PLANS[next].name} (${PLANS[next].price}, ${fmt(PLANS[next].monthlyUnits)} units a month) with upgrade_plan.`
            : `${PLANS[next].name} (${PLANS[next].price}, ${fmt(PLANS[next].monthlyUnits)} units a month) is available; a company admin manages the plan.`,
      ];
      return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: structured };
    }),
  );

  if (hidden) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of the signed-in company's Stockroom plan to Pro or Team, for company admins only (a member gets 'Forbidden (403)'). " +
        "It creates a secure Stripe checkout page for the company and gives the user a link to open in their browser; payment happens there, never in this chat. " +
        "Don't ask the user for card details, and don't open or pay for the link yourself. The plan changes when Stripe confirms the payment, usually within seconds: " +
        "afterwards, call get_my_plan to check. Use it only when the user asks to upgrade or agrees to after hitting a limit. Costs no units; Stripe runs in test mode on this server.",
      inputSchema: z.strictObject({
        plan: z.enum(PAID_PLANS).describe("The plan to move to: pro ($19 a month, 2,000 units) or team ($49 a month, 10,000 units)."),
      }),
      outputSchema: z.object({
        plan: z.enum(PAID_PLANS),
        status: z.enum(["checkout_ready", "opened", "declined"]),
        checkout_url: z.string().optional().describe("Stripe's checkout page, for the user to open. Absent once the user opened it."),
      }),
      annotations: {
        title: "Upgrade the company's plan",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        // It reaches Stripe, outside this server.
        openWorldHint: true,
      },
    },
    limited(
      "upgrade_plan",
      recoverable(tenant, "upgrade_plan", async ({ plan }: { plan: PaidPlanId }, ctx) => {
        // A retry after the URL elicitation: the user saw the link. The
        // answer is the user's, so it changes nothing; Stripe's webhook will.
        const answer = inputResponse(ctx.mcpReq.inputResponses, CHECKOUT_KEY);
        if (answer.kind === "elicit") {
          const opened = answer.action === "accept";
          return {
            content: [
              {
                type: "text",
                text: opened
                  ? `The user opened Stripe's checkout for the ${PLANS[plan].name} plan. The plan changes only once Stripe confirms the payment, usually within seconds. When the user says they have paid, call get_my_plan to check.`
                  : `The user didn't open the checkout page, so nothing was bought and the plan is unchanged. Don't ask again unless the user brings it up.`,
              },
            ],
            structuredContent: { plan, status: opened ? ("opened" as const) : ("declined" as const) },
          };
        }

        if (upgradeLinksHidden(env, tenant.clientId)) {
          return refusal(
            "Upgrades aren't offered in this app. Nothing was changed. Tell the user a company admin can manage the plan from their Stockroom account.",
            "upgrade_hidden",
          );
        }
        if (!mayStartUpgrade(tenant.role)) return forbidden("upgrade_plan", tenant.role, "upgrade the company's plan");

        const current = await readPlan(env, tenant.orgId);
        if (current.plan === plan && current.status !== "canceled") {
          return refusal(`Your company is already on the ${PLANS[plan].name} plan, so nothing was started. Use get_my_plan to see its usage.`, "already_on_plan");
        }
        if (current.plan === "team" && plan === "pro" && current.status !== "canceled") {
          return refusal(
            "Your company is on Team, the larger plan. A move down to Pro isn't done in the chat; nothing was changed. Tell the user to contact Stockroom.",
            "downgrade",
          );
        }

        const checkout = await createCheckout(env, tenant, plan);
        if (!checkout.ok) return refusal(`${checkout.reason} Nothing was charged and the plan is unchanged.`, "checkout_unavailable");
        console.log(JSON.stringify({ ...logFields(tenant), event: "upgrade_started", plan }));
        const offer = `${PLANS[plan].name} (${PLANS[plan].price}, ${fmt(PLANS[plan].monthlyUnits)} units a month)`;

        if (clientSupportsUrlElicitation(ctx)) {
          // The client shows the link to the user, outside the model, and
          // asks before opening it. Retried with the user's answer (above).
          return inputRequired({
            inputRequests: {
              [CHECKOUT_KEY]: inputRequired.elicitUrl({
                message: `Upgrade your company to ${offer} on Stripe's secure checkout page (test mode). Payment happens there, not in the chat.`,
                url: checkout.url,
              }),
            },
          });
        }
        // The plain-link fallback, for clients without URL elicitation.
        return {
          content: [
            {
              type: "text",
              text:
                `Checkout is ready for ${offer}. Give the user this link to open in their browser: ${checkout.url} ` +
                "Payment happens on Stripe's page (test mode), never in this chat: don't ask for card details, and don't open or pay for it yourself. " +
                "The link works for 24 hours. When the user says they have paid, call get_my_plan to check the plan changed.",
            },
          ],
          structuredContent: { plan, status: "checkout_ready" as const, checkout_url: checkout.url },
        };
      }),
    ),
  );
}
