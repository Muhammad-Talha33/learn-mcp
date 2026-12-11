import { DurableObject } from "cloudflare:workers";
import type { EventName } from "./events";
import { newOrderRef } from "./orders";
import { type Tenant, tenantObjectName } from "./tenant";
import type { CompanyUsage } from "./usage";

// UserState (step 11): one Durable Object for each person in each company.
//
// Why a Durable Object. The Worker that serves /mcp keeps nothing between
// requests (any copy may answer the next call), Workers KV can be a minute out
// of date, and Neon is the home of business records, not of half-built drafts
// and per-minute counters. A Durable Object is one named instance with its own
// storage: every request for the same name reaches the same object, which
// handles them one at a time, so a count read here is never stale and two
// parallel calls can't both slip under the limit.
//
// What it holds, and nothing more:
//   - "draft":  the order the user is building over several messages: a
//               customer, products and quantities, plus the order_ref it will
//               be saved under. No prices: those are read from Neon when the
//               draft is shown or submitted, so they are always today's.
//   - "writes": the times of this user's write-tool calls in the last minute,
//               for the exact per-user rate limit.
//   - "subscriptions" (step 15): this user's webhook subscriptions to events
//               (url, secret, expiry, delivery status) and, for each, the ids
//               of the events already delivered, so a repeated delivery of
//               the same event (queues deliver at least once) is skipped.
//
// Naming. The Worker reaches an object only through userStateFor() below,
// which names it org:<orgId>:user:<userId> with the step 7 tenantObjectName()
// helper, from the verified token. No tool argument is ever part of the name,
// so a call can't reach another person's or another company's object, and one
// person in two companies has two separate objects.
//
// The /mcp handler stays stateless (createMcpHandler, one McpServer per
// request). This is not the old McpAgent pattern, where each MCP *session* got
// a Durable Object: here the object holds application state behind the user's
// verified identity, and it is the same object whichever client, session or
// Worker copy the call comes through.
//
// Storage is the SQLite-backed key-value API (ctx.storage.kv). Its calls are
// synchronous, so each method below reads, decides and writes with no await
// in between: nothing else can run in the middle. The only awaits are alarm
// changes, made after the state is already written (and while a storage call
// is in flight the runtime delivers no other request to the object anyway).
//
// One alarm per object, used for three kinds of tidying: a draft untouched for
// 24 hours is cleared, an expired webhook subscription is dropped, and once
// the object holds nothing it deletes all its storage, so a user who stops
// calling leaves nothing behind.

/** At most this many write-tool calls per user in any 60 seconds (Stockroom's limit). */
export const WRITE_LIMIT = { calls: 20, windowMs: 60_000 } as const;

/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The same limits create_order applies, so a draft can always be submitted. */
export const DRAFT_LIMITS = { lines: 25, quantity: 10_000 } as const;

export interface DraftLine {
  /** The product's name as the catalog spells it. */
  product: string;
  quantity: number;
}

export interface Draft {
  /** Changes when a new draft starts; ties a submit to the draft it read. */
  draft_id: string;
  /** Chosen when the draft starts and kept until it is cleared, so a retried submit finds the order it already saved. */
  order_ref: string;
  customer: { name: string; email: string } | null;
  lines: DraftLine[];
  /** One more on every change, so a submit can tell whether the draft changed meanwhile. */
  version: number;
  created_at: string;
  updated_at: string;
}

export type LimitCheck =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number; retryAt: string };

export type DraftChange = { ok: true; draft: Draft } | { ok: false; problem: string };

/** At most this many webhook subscriptions per user (one per event name and URL). */
export const MAX_SUBSCRIPTIONS = 10;

/** How many delivered event ids each subscription remembers for de-duplication. */
const SEEN_LIMIT = 200;

/** A delivery claimed this long ago and never finished (the consumer died) may be tried again. */
const CLAIM_TIMEOUT_MS = 60_000;

/** One webhook subscription (step 15). The secret never leaves the object except to sign a delivery. */
export interface Subscription {
  /** sub_<16 hex>, the same for the same user, URL and event name, so subscribing again refreshes it. */
  id: string;
  name: EventName;
  url: string;
  secret: string;
  created_at: string;
  refreshed_at: string;
  expires_at: string;
  last_delivery_at: string | null;
  last_error: string | null;
  /** Ids of events already delivered, newest last. */
  seen: string[];
  /** Deliveries in progress: event id to when it was claimed. */
  claims: Record<string, number>;
}

/** What a caller outside the object may see of a subscription (no secret, no bookkeeping). */
export type SubscriptionView = Omit<Subscription, "secret" | "seen" | "claims">;

export type DeliveryClaim =
  | { status: "gone" }
  | { status: "duplicate" }
  | { status: "claimed"; url: string; secret: string; name: EventName };

/** What finishSubmit did with the draft after its order was saved. */
export type SubmitOutcome = "cleared" | "kept_changed" | "gone";

export class UserState extends DurableObject<Env> {
  /**
   * Counts one write-tool call, if the user is under the limit. A sliding
   * window: the call is allowed when fewer than 20 calls were allowed in the
   * last 60 seconds. A refused call isn't counted, so waiting is always enough.
   */
  async checkWriteLimit(): Promise<LimitCheck> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    // Oldest first, because each call is appended in the order it arrives.
    const recent = (kv.get<number[]>("writes") ?? []).filter((t) => t > now - WRITE_LIMIT.windowMs);
    if (recent.length >= WRITE_LIMIT.calls) {
      const retryAt = (recent[0] ?? now) + WRITE_LIMIT.windowMs;
      kv.put("writes", recent);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((retryAt - now) / 1000)),
        retryAt: new Date(retryAt).toISOString(),
      };
    }
    recent.push(now);
    kv.put("writes", recent);
    // The decision is already stored; now make sure the object tidies itself
    // up later (see alarm()), even if the user never builds a draft.
    await this.tidyLater();
    return { allowed: true, remaining: WRITE_LIMIT.calls - recent.length };
  }

  /** Sets an alarm a minute ahead if none is set, so old call times are dropped and an empty object deletes its storage. */
  private async tidyLater(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + WRITE_LIMIT.windowMs);
  }

  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>("draft") ?? null;
  }

  /**
   * Adds products (and sets or changes the customer). A product already on the
   * draft gets the new quantity added to it. All or nothing: if any line would
   * break a limit, the draft is left exactly as it was.
   */
  async addToDraft(change: { customer: { name: string; email: string } | null; lines: DraftLine[] }): Promise<DraftChange> {
    const now = new Date();
    const current = this.getDraft();
    const draft: Draft = current
      ? { ...current, lines: current.lines.map((l) => ({ ...l })) }
      : {
          draft_id: crypto.randomUUID(),
          order_ref: newOrderRef(),
          customer: null,
          lines: [],
          version: 0,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        };
    if (change.customer) draft.customer = change.customer;
    for (const line of change.lines) {
      const existing = draft.lines.find((l) => l.product.toLowerCase() === line.product.toLowerCase());
      if (existing) {
        existing.quantity += line.quantity;
        if (existing.quantity > DRAFT_LIMITS.quantity) {
          return {
            ok: false,
            problem: `That would make ${existing.quantity} × ${existing.product}, over the limit of ${DRAFT_LIMITS.quantity} units on one line. Nothing was changed.`,
          };
        }
      } else {
        draft.lines.push({ product: line.product, quantity: line.quantity });
      }
    }
    if (draft.lines.length > DRAFT_LIMITS.lines) {
      return {
        ok: false,
        problem: `A draft can hold at most ${DRAFT_LIMITS.lines} different products, and this would make ${draft.lines.length}. Nothing was changed; submit this draft first or remove some lines with clear_draft.`,
      };
    }
    draft.version += 1;
    draft.updated_at = now.toISOString();
    this.ctx.storage.kv.put("draft", draft);
    // Every change pushes the clean-up a full day ahead.
    await this.ctx.storage.setAlarm(now.getTime() + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Removes one product's line, or with no product the whole draft. */
  async clearDraft(product?: string): Promise<DraftChange | { ok: true; draft: null }> {
    const draft = this.getDraft();
    if (!draft) return { ok: true, draft: null };
    if (product === undefined) {
      this.ctx.storage.kv.delete("draft");
      await this.ctx.storage.deleteAlarm();
      await this.tidyLater();
      return { ok: true, draft: null };
    }
    const lines = draft.lines.filter((l) => l.product.toLowerCase() !== product.toLowerCase());
    if (lines.length === draft.lines.length) {
      return {
        ok: false,
        problem: `"${product}" isn't on the draft, so nothing was removed. The draft has: ${draft.lines.map((l) => l.product).join(", ") || "no products yet"}.`,
      };
    }
    const now = new Date();
    const changed: Draft = { ...draft, lines, version: draft.version + 1, updated_at: now.toISOString() };
    this.ctx.storage.kv.put("draft", changed);
    await this.ctx.storage.setAlarm(now.getTime() + DRAFT_TTL_MS);
    return { ok: true, draft: changed };
  }

  /**
   * Called only after the draft's order is saved in Neon. Clears the draft if
   * it is still the one that was submitted. If it was changed while the order
   * was being saved (a parallel add_to_draft), the changed draft is kept under
   * a new order_ref, so nothing the user added is lost and it can't be mistaken
   * for the order already saved.
   */
  async finishSubmit(draftId: string, version: number): Promise<SubmitOutcome> {
    const draft = this.getDraft();
    if (!draft || draft.draft_id !== draftId) return "gone";
    if (draft.version !== version) {
      const now = new Date();
      this.ctx.storage.kv.put("draft", {
        ...draft,
        draft_id: crypto.randomUUID(),
        order_ref: newOrderRef(),
        version: draft.version + 1,
        updated_at: now.toISOString(),
      } satisfies Draft);
      await this.ctx.storage.setAlarm(now.getTime() + DRAFT_TTL_MS);
      return "kept_changed";
    }
    this.ctx.storage.kv.delete("draft");
    await this.ctx.storage.deleteAlarm();
    await this.tidyLater();
    return "cleared";
  }

  // -------------------------------------------------------------------------
  // Webhook subscriptions (step 15).

  /**
   * Step 16: spends a confirmation's one-time nonce. True the first time,
   * false ever after (until the confirmation itself has expired, when the
   * sealed state is refused anyway), so a confirmation can't be replayed to
   * run the same destructive action twice. Kept here, in the user's own
   * object, because the server keeps nothing in memory between requests and
   * the check must be exact.
   */
  async spendConfirmation(nonce: string, expiresAtMs: number): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const spent = Object.fromEntries(
      Object.entries(kv.get<Record<string, number>>("confirmations") ?? {}).filter(([, expires]) => expires > now),
    );
    if (nonce in spent) return false;
    spent[nonce] = expiresAtMs;
    kv.put("confirmations", spent);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(expiresAtMs);
    return true;
  }

  private subscriptions(): Record<string, Subscription> {
    return this.ctx.storage.kv.get<Record<string, Subscription>>("subscriptions") ?? {};
  }

  private saveSubscriptions(subs: Record<string, Subscription>): void {
    if (Object.keys(subs).length) this.ctx.storage.kv.put("subscriptions", subs);
    else this.ctx.storage.kv.delete("subscriptions");
  }

  private static view(sub: Subscription): SubscriptionView {
    const { secret: _secret, seen: _seen, claims: _claims, ...rest } = sub;
    return rest;
  }

  /**
   * Creates a subscription, or refreshes the one with the same id (new expiry,
   * and the new secret if one was given: the spec lets a subscriber rotate it).
   * Refused when the user already has MAX_SUBSCRIPTIONS others.
   */
  async upsertSubscription(input: { id: string; name: EventName; url: string; secret: string; ttlMs: number }): Promise<
    { ok: true; created: boolean; subscription: SubscriptionView } | { ok: false; problem: string }
  > {
    const subs = this.subscriptions();
    const now = Date.now();
    this.dropExpired(subs, now);
    const existing = subs[input.id];
    if (!existing && Object.keys(subs).length >= MAX_SUBSCRIPTIONS) {
      this.saveSubscriptions(subs);
      return { ok: false, problem: `You already have ${MAX_SUBSCRIPTIONS} webhook subscriptions. Remove one with events/unsubscribe first.` };
    }
    const at = new Date(now).toISOString();
    const sub: Subscription = existing
      ? { ...existing, secret: input.secret, refreshed_at: at, expires_at: new Date(now + input.ttlMs).toISOString() }
      : {
          id: input.id,
          name: input.name,
          url: input.url,
          secret: input.secret,
          created_at: at,
          refreshed_at: at,
          expires_at: new Date(now + input.ttlMs).toISOString(),
          last_delivery_at: null,
          last_error: null,
          seen: [],
          claims: {},
        };
    subs[input.id] = sub;
    this.saveSubscriptions(subs);
    await this.tidyLater();
    return { ok: true, created: !existing, subscription: UserState.view(sub) };
  }

  /** Removes one subscription. Returns whether it existed and how many are left. */
  removeSubscription(id: string): { removed: boolean; remaining: number } {
    const subs = this.subscriptions();
    const removed = id in subs;
    delete subs[id];
    this.dropExpired(subs, Date.now());
    this.saveSubscriptions(subs);
    return { removed, remaining: Object.keys(subs).length };
  }

  /** Removes all of them: the user left the company, so their webhooks stop. */
  dropAllSubscriptions(): number {
    const count = Object.keys(this.subscriptions()).length;
    this.ctx.storage.kv.delete("subscriptions");
    return count;
  }

  /** The live subscriptions, without secrets (for tests and the subscriber's status). */
  listSubscriptions(): SubscriptionView[] {
    const now = Date.now();
    return Object.values(this.subscriptions())
      .filter((s) => Date.parse(s.expires_at) > now)
      .map(UserState.view);
  }

  /** The ids of live subscriptions to an event name, for the publisher's fan-out. */
  webhookTargets(name: EventName): string[] {
    const now = Date.now();
    return Object.values(this.subscriptions())
      .filter((s) => s.name === name && Date.parse(s.expires_at) > now)
      .map((s) => s.id);
  }

  /**
   * Called by the delivery consumer before it sends an event. "duplicate"
   * when the event was already delivered to this subscription, or is being
   * delivered right now by another copy of the message (queues deliver at
   * least once). Otherwise the delivery is claimed and the URL and secret are
   * handed over for this one send.
   */
  claimDelivery(id: string, eventId: string): DeliveryClaim {
    const subs = this.subscriptions();
    const sub = subs[id];
    const now = Date.now();
    if (!sub || Date.parse(sub.expires_at) <= now) return { status: "gone" };
    if (sub.seen.includes(eventId)) return { status: "duplicate" };
    const claimed = sub.claims[eventId];
    if (claimed !== undefined && claimed > now - CLAIM_TIMEOUT_MS) return { status: "duplicate" };
    sub.claims[eventId] = now;
    this.saveSubscriptions(subs);
    return { status: "claimed", url: sub.url, secret: sub.secret, name: sub.name };
  }

  /**
   * Records how a claimed delivery went. Delivered: remembered in `seen`.
   * Failed but worth retrying: the claim is released so the retry can claim
   * it. Failed for good: remembered as handled, and with `drop` (the receiver
   * answered 410 Gone) the subscription is removed.
   */
  finishDelivery(id: string, eventId: string, outcome: { delivered: boolean; error: string | null; retry: boolean; drop: boolean }): void {
    const subs = this.subscriptions();
    const sub = subs[id];
    if (!sub) return;
    delete sub.claims[eventId];
    if (outcome.drop) {
      delete subs[id];
    } else {
      if (outcome.delivered) sub.last_delivery_at = new Date().toISOString();
      sub.last_error = outcome.delivered ? null : outcome.error;
      if (!outcome.retry) sub.seen = [...sub.seen, eventId].slice(-SEEN_LIMIT);
    }
    this.saveSubscriptions(subs);
  }

  /** Drops expired subscriptions and stale claims (in place). */
  private dropExpired(subs: Record<string, Subscription>, now: number): void {
    for (const [id, sub] of Object.entries(subs)) {
      if (Date.parse(sub.expires_at) <= now) delete subs[id];
      else for (const [eventId, at] of Object.entries(sub.claims)) if (at <= now - CLAIM_TIMEOUT_MS) delete sub.claims[eventId];
    }
  }

  /**
   * The clean-up timer. Cloudflare wakes the object for it even if no request
   * has arrived for a day (the object is not kept in memory meanwhile; its
   * storage is). A draft untouched for 24 hours is cleared and expired webhook
   * subscriptions are dropped; the alarm is then set for the next thing that
   * can expire. When nothing is left, the object's storage is deleted
   * entirely, so idle users cost nothing.
   */
  async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const next: number[] = [];

    const draft = this.getDraft();
    if (draft) {
      const expires = Date.parse(draft.updated_at) + DRAFT_TTL_MS;
      if (expires > now) next.push(expires);
      else kv.delete("draft");
    }

    const recent = (kv.get<number[]>("writes") ?? []).filter((t) => t > now - WRITE_LIMIT.windowMs);
    if (recent.length) {
      kv.put("writes", recent);
      // Look again when the newest of them is a minute old.
      next.push((recent[recent.length - 1] ?? now) + WRITE_LIMIT.windowMs);
    } else {
      kv.delete("writes");
    }

    // Spent confirmation nonces (step 16), kept until their confirmation expires.
    const spent = Object.entries(kv.get<Record<string, number>>("confirmations") ?? {}).filter(([, expires]) => expires > now);
    if (spent.length) {
      kv.put("confirmations", Object.fromEntries(spent));
      next.push(Math.min(...spent.map(([, expires]) => expires)));
    } else {
      kv.delete("confirmations");
    }

    const subs = this.subscriptions();
    this.dropExpired(subs, now);
    this.saveSubscriptions(subs);
    for (const sub of Object.values(subs)) next.push(Date.parse(sub.expires_at));

    if (next.length) await this.ctx.storage.setAlarm(Math.min(...next));
    else await this.ctx.storage.deleteAll();
  }
}

/**
 * The bindings userStateFor() needs: the namespace declared in
 * cloudflare.config.ts. cf types a binding to this Worker's own Durable
 * Object as an untyped namespace (it recommends ctx.exports for typed
 * access), so userStateFor() adds the class's type back below.
 */
export type UserStateBindings = { USER_STATE: DurableObjectNamespace<UserState> | DurableObjectNamespace };

/**
 * The signed-in user's own UserState object. The ONLY way the Worker reaches
 * one: the name comes from the verified tenant (org:<orgId>:user:<userId>),
 * never from anything a tool was sent.
 */
export function userStateFor(env: UserStateBindings, tenant: Pick<Tenant, "orgId" | "userId">): DurableObjectStub<UserState> {
  // The binding always points at UserState (cloudflare.config.ts), so this cast only restores its type.
  return (env.USER_STATE as DurableObjectNamespace<UserState>).getByName(tenantObjectName(tenant));
}

/** The bindings companyUsageFor() needs (step 20). */
export type CompanyUsageBindings = { COMPANY_USAGE: DurableObjectNamespace<CompanyUsage> | DurableObjectNamespace };

/**
 * The company's CompanyUsage object (step 20, src/usage.ts): its usage count
 * and cached plan, named org:<orgId> from the verified tenant (or from a
 * background job's re-checked envelope), never from tool input. Kept in this
 * file so ARCHITECTURE.md rule 5 still holds: only here are Durable Objects
 * reached by name.
 */
export function companyUsageFor(env: CompanyUsageBindings, tenant: Pick<Tenant, "orgId">): DurableObjectStub<CompanyUsage> {
  return (env.COMPANY_USAGE as DurableObjectNamespace<CompanyUsage>).getByName(tenantObjectName({ orgId: tenant.orgId }, "company"));
}
