import { DurableObject } from "cloudflare:workers";
import { newOrderRef } from "./orders";
import { type Tenant, tenantObjectName } from "./tenant";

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
// One alarm per object, used for two kinds of tidying: a draft untouched for
// 24 hours is cleared, and once the object holds nothing it deletes all its
// storage, so a user who stops calling leaves nothing behind.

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

  /**
   * The clean-up timer. Cloudflare wakes the object for it even if no request
   * has arrived for a day (the object is not kept in memory meanwhile; its
   * storage is). A draft untouched for 24 hours is cleared; a draft touched
   * since the alarm was set gets a new alarm. When nothing is left, the object's
   * storage is deleted entirely, so idle users cost nothing.
   */
  async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const draft = this.getDraft();
    if (draft) {
      const expires = Date.parse(draft.updated_at) + DRAFT_TTL_MS;
      if (expires > now) {
        await this.ctx.storage.setAlarm(expires);
        return;
      }
      kv.delete("draft");
    }
    const recent = (kv.get<number[]>("writes") ?? []).filter((t) => t > now - WRITE_LIMIT.windowMs);
    if (recent.length) {
      kv.put("writes", recent);
      // Look again when the newest of them is a minute old.
      await this.ctx.storage.setAlarm((recent[recent.length - 1] ?? now) + WRITE_LIMIT.windowMs);
    } else {
      await this.ctx.storage.deleteAll();
    }
  }
}

/** The bindings userStateFor() needs: the namespace declared in wrangler.jsonc. */
export type UserStateBindings = { USER_STATE: DurableObjectNamespace<UserState> };

/**
 * The signed-in user's own UserState object. The ONLY way the Worker reaches
 * one: the name comes from the verified tenant (org:<orgId>:user:<userId>),
 * never from anything a tool was sent.
 */
export function userStateFor(env: UserStateBindings, tenant: Pick<Tenant, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}
