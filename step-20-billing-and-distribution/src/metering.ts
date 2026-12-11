import type { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { type BillingEnv, readPlan, upgradeLinkFor } from "./billing";
import { DatabaseUnavailableError } from "./db";
import type { Confirm } from "./confirm";
import {
  COSTLY_SHARE,
  type CompanyPlan,
  PLANS,
  REPORT_TOOLS,
  percent,
  periodEnd,
  periodOf,
  planProblem,
  reportMonths,
  suggestedPlan,
  unitsFor,
} from "./plans";
import { type Tenant, logFields } from "./tenant";
import { refusal, toolError } from "./tool-helpers";
import type { Consumed } from "./usage";
import { companyUsageFor } from "./user-state";

// Step 20: the plan check at the start of every tool call. The guard
// (src/guard.ts) calls meter.before() before a tool's handler runs and
// meter.settle() after it, for every tool, so no tool can skip it.
//
//   before  works out what the call costs (src/plans.ts), refuses what the
//           plan doesn't allow (a report longer than the plan's longest, an
//           import bigger than its largest), asks the user first when a
//           report uses a large share of the monthly limit, then counts the
//           units in the company's CompanyUsage object, atomically. Over the
//           limit, nothing runs, and the answer is a clear, recoverable
//           message with an upgrade link that opens outside the chat.
//   settle  gives the units back when the call did nothing: refused, only
//           asked for a confirmation, or failed.
//
// The units are counted before the work, not after, so twenty calls at once
// can't all slip under the limit.

/** Units taken for one call, to give back if it did nothing. */
export interface Charge {
  units: number;
  period: string;
}

export type MeterGate = { proceed: true; charge: Charge | null } | { proceed: false; result: CallToolResult | InputRequiredResult };

export interface Meter {
  before(tool: string, args: Record<string, unknown>, ctx: ServerContext | undefined): Promise<MeterGate>;
  settle(charge: Charge | null, outcome: string): Promise<void>;
}

const UNAVAILABLE =
  "The plan and usage records didn't answer just now, so nothing was run (a server problem, not a problem with the input). Try once more in a moment.";

const fmt = (n: number) => n.toLocaleString("en-US");
const day = (iso: string) => iso.slice(0, 10);

/** The arguments a confirmation is bound to: everything but the confirmation fields. */
function withoutConfirmation(args: Record<string, unknown>): Record<string, unknown> {
  const { confirmation_token: _token, confirm_text: _text, ...rest } = args;
  return rest;
}

export function createMeter(env: BillingEnv, tenant: Tenant, confirm: Confirm): Meter {
  const usage = companyUsageFor(env, tenant);

  /** The plan: the cached copy when fresh, otherwise read from Neon. */
  async function currentPlan(): Promise<{ plan: CompanyPlan; used: number; fresh: boolean }> {
    const cached = await usage.peek();
    if (cached.plan) return { plan: cached.plan, used: cached.used, fresh: false };
    const plan = await readPlan(env, tenant.orgId);
    const again = await usage.peek(plan);
    return { plan, used: again.used, fresh: true };
  }

  /** "To keep going now, ..." with a Checkout link, or what to do instead. */
  async function upgradeAdvice(plan: CompanyPlan): Promise<string> {
    const next = suggestedPlan(plan.plan);
    if (!next) return "Your company is on the largest plan; for a higher limit, contact Stockroom.";
    const offer = `${PLANS[next].name} (${PLANS[next].price}, ${fmt(PLANS[next].monthlyUnits)} units a month)`;
    let link: { url: string } | { reason: string };
    try {
      link = await upgradeLinkFor(env, tenant, next);
    } catch {
      link = { reason: "Stripe or the billing records didn't answer just now." };
    }
    if ("url" in link) {
      return (
        `To keep going now, a company admin can upgrade to ${offer} on Stripe's secure checkout page: ${link.url} ` +
        "Give the user this link to open in their browser. Payment happens there, never in this chat, and the plan changes as soon as Stripe confirms it. " +
        "Don't open or pay for it yourself."
      );
    }
    if (link.reason === "hidden") return "Tell the user a company admin can manage the plan from their Stockroom account.";
    if (link.reason === "member") {
      return `Only a company admin can upgrade. Tell the user to ask an admin to upgrade to ${offer}; the admin can ask you for an upgrade link.`;
    }
    return `An upgrade to ${offer} is possible, but no link could be made right now: ${link.reason}`;
  }

  async function overLimit(state: Extract<Consumed, { status: "over_limit" }>): Promise<CallToolResult> {
    const { plan } = state;
    const name = plan.custom ? `${PLANS[plan.plan].name} plan (with a custom limit)` : `${PLANS[plan.plan].name} plan`;
    console.log(JSON.stringify({ ...logFields(tenant), event: "plan_limit_reached", plan: plan.plan, used: state.used, limit: state.limit }));
    return refusal(
      `Monthly limit reached: your company's ${name} includes ${fmt(state.limit)} units a month, ${fmt(state.used)} are used, and this call needs ${fmt(state.requested)}. ` +
        `Nothing was run or changed. The count starts again on ${day(state.resetsAt)}. Retrying before then, or with the same request, won't work. ` +
        (await upgradeAdvice(plan)),
      "plan_limit",
    );
  }

  async function notInPlan(problem: string, plan: CompanyPlan): Promise<CallToolResult> {
    console.log(JSON.stringify({ ...logFields(tenant), event: "plan_feature_refused", plan: plan.plan }));
    return refusal(`${problem} Nothing was run. You can ask for a smaller one instead. ${await upgradeAdvice(plan)}`, "plan_limit");
  }

  async function consume(units: number, fresh?: CompanyPlan): Promise<MeterGate> {
    let state = await usage.consume(units, fresh);
    if (state.status === "need_plan") state = await usage.consume(units, await readPlan(env, tenant.orgId));
    if (state.status === "need_plan") throw new Error("CompanyUsage asked for a plan it was given");
    if (state.status === "over_limit") return { proceed: false, result: await overLimit(state) };
    return { proceed: true, charge: { units, period: state.period } };
  }

  return {
    async before(tool, args, ctx) {
      const units = unitsFor(tool, args);
      if (units === 0) return { proceed: true, charge: null };
      try {
        if (!REPORT_TOOLS.has(tool) && tool !== "bulk_import_orders") return await consume(units);

        // Reports and imports: the plan decides first what they may do.
        const { plan, used, fresh } = await currentPlan();
        const problem = planProblem(tool, args, plan);
        if (problem) return { proceed: false, result: await notInPlan(problem, plan) };

        // A report that uses a large share of the month asks the user first,
        // through the step 16 confirmation gate (form elicitation, or the
        // two-call fallback), with the same sealed, one-time requestState.
        // Asked only if the units are there: otherwise the limit message says so.
        const remaining = plan.monthlyUnits - used;
        if (REPORT_TOOLS.has(tool) && ctx && units <= remaining && units >= COSTLY_SHARE * plan.monthlyUnits) {
          const months = reportMonths(args);
          const gate = await confirm(
            ctx,
            {
              tool,
              args: withoutConfirmation(args),
              word: "YES",
              summary:
                `This ${months}-month sales report uses ${fmt(units)} of your company's ${fmt(plan.monthlyUnits)} monthly units ` +
                `(${percent(units, plan.monthlyUnits)}% of the ${PLANS[plan.plan].name} plan's month; ${fmt(remaining)} are left until ${day(periodEnd(periodOf()))}).`,
              irreversible: false,
            },
            {
              confirmation_token: typeof args.confirmation_token === "string" ? args.confirmation_token : undefined,
              confirm_text: typeof args.confirm_text === "string" ? args.confirm_text : undefined,
            },
          );
          if (!gate.proceed) return gate;
        }
        return await consume(units, fresh ? plan : undefined);
      } catch (error) {
        console.error(JSON.stringify({ ...logFields(tenant), event: "meter_failed", tool, error: error instanceof Error ? error.name : "unknown" }));
        return { proceed: false, result: toolError(UNAVAILABLE, error instanceof DatabaseUnavailableError ? error.name : "MeterUnavailable") };
      }
    },

    async settle(charge, outcome) {
      if (!charge || outcome === "ok") return;
      try {
        await usage.refund(charge.units, charge.period);
      } catch (error) {
        // A lost refund over-counts one call; it never lets a call through.
        console.error(JSON.stringify({ ...logFields(tenant), event: "meter_refund_failed", error: error instanceof Error ? error.name : "unknown" }));
      }
    },
  };
}
