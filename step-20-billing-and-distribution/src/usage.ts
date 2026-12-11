import { DurableObject } from "cloudflare:workers";
import { type CompanyPlan, periodEnd, periodOf } from "./plans";

// Step 20: one CompanyUsage object per company, named org:<orgId> from the
// verified tenant (src/user-state.ts, companyUsageFor). It counts the units
// the company used this month and keeps a short-lived copy of its plan.
//
// Why a Durable Object: every request for the same name reaches the same
// single-threaded object, and its storage calls (ctx.storage.kv, SQLite) are
// synchronous, so "check the count, then add to it" can't interleave with
// another call. Twenty calls at once against a limit of ten let exactly ten
// through. A KV counter could be stale for a minute, and a Neon row would
// need a lock on every call.
//
// The plan itself lives in Neon (company_plans, src/billing.ts), changed only
// by Stripe's webhook or the operator. This object caches it for PLAN_TTL_MS
// so most calls cost no database query; the webhook drops the cache
// (forgetPlan) right after it changes a plan, so an upgrade or a cancellation
// counts from the next call.

/** How long a cached plan is trusted before the Worker reads it again. */
export const PLAN_TTL_MS = 5 * 60 * 1000;

/** How long a Checkout link made for one plan is offered again. Stripe's sessions last 24 hours. */
export const CHECKOUT_LINK_TTL_MS = 30 * 60 * 1000;

export interface UsageView {
  period: string;
  used: number;
  limit: number;
  remaining: number;
  /** When the count starts again (ISO time, the first of next month, UTC). */
  resetsAt: string;
}

export type Consumed =
  /** No fresh plan is cached: read it from Neon and call again with it. */
  | { status: "need_plan" }
  | ({ status: "allowed"; plan: CompanyPlan } & UsageView)
  | ({ status: "over_limit"; plan: CompanyPlan; requested: number } & UsageView);

interface CachedPlan {
  plan: CompanyPlan;
  at: number;
}

interface CachedLink {
  url: string;
  at: number;
}

export class CompanyUsage extends DurableObject<Env> {
  private view(limit: number, period: string, used: number): UsageView {
    return { period, used, limit, remaining: Math.max(0, limit - used), resetsAt: periodEnd(period) };
  }

  /** The units used in the current month; a new month starts from zero. */
  private used(period: string): number {
    const kv = this.ctx.storage.kv;
    if (kv.get<string>("period") !== period) {
      kv.put("period", period);
      kv.put("used", 0);
      return 0;
    }
    return kv.get<number>("used") ?? 0;
  }

  /** The cached plan, if it is fresh. */
  private cached(now: number): CompanyPlan | null {
    const entry = this.ctx.storage.kv.get<CachedPlan>("plan");
    return entry && now - entry.at < PLAN_TTL_MS ? entry.plan : null;
  }

  /**
   * Counts `units` if the company has them left this month. With `fresh`
   * (just read from Neon by the Worker) the plan is cached first. All in one
   * synchronous turn of the object, so concurrent calls can't both take the
   * last unit.
   */
  async consume(units: number, fresh?: CompanyPlan): Promise<Consumed> {
    const now = Date.now();
    if (fresh) this.ctx.storage.kv.put("plan", { plan: fresh, at: now } satisfies CachedPlan);
    const plan = fresh ?? this.cached(now);
    if (!plan) return { status: "need_plan" };
    const period = periodOf(new Date(now));
    const used = this.used(period);
    if (used + units > plan.monthlyUnits) {
      return { status: "over_limit", plan, requested: units, ...this.view(plan.monthlyUnits, period, used) };
    }
    this.ctx.storage.kv.put("used", used + units);
    return { status: "allowed", plan, ...this.view(plan.monthlyUnits, period, used + units) };
  }

  /** Gives units back for a call that did nothing (refused, needed confirmation, failed). Same month only. */
  async refund(units: number, period: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    if (units <= 0 || kv.get<string>("period") !== period) return;
    kv.put("used", Math.max(0, (kv.get<number>("used") ?? 0) - units));
  }

  /** The count and cached plan, without counting anything (get_my_plan). */
  async peek(fresh?: CompanyPlan): Promise<{ plan: CompanyPlan | null } & Omit<UsageView, "limit" | "remaining">> {
    const now = Date.now();
    if (fresh) this.ctx.storage.kv.put("plan", { plan: fresh, at: now } satisfies CachedPlan);
    const period = periodOf(new Date(now));
    return { plan: fresh ?? this.cached(now), period, used: this.used(period), resetsAt: periodEnd(period) };
  }

  /** Called by the webhook after it changed the plan, so the next call reads the new one. */
  async forgetPlan(): Promise<void> {
    const kv = this.ctx.storage.kv;
    kv.delete("plan");
    for (const [key] of [...kv.list<CachedLink>({ prefix: "checkout:" })]) kv.delete(key);
  }

  /** A Checkout link made recently for this plan, so asking twice doesn't open two sessions. */
  async checkoutLink(plan: string): Promise<string | null> {
    const entry = this.ctx.storage.kv.get<CachedLink>(`checkout:${plan}`);
    return entry && Date.now() - entry.at < CHECKOUT_LINK_TTL_MS ? entry.url : null;
  }

  async rememberCheckoutLink(plan: string, url: string): Promise<void> {
    this.ctx.storage.kv.put(`checkout:${plan}`, { url, at: Date.now() } satisfies CachedLink);
  }
}
