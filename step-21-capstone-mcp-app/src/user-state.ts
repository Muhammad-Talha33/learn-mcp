import { DurableObject } from "cloudflare:workers";
import { type Tenant, tenantObjectName } from "./tenant";

// UserState: one Durable Object for each person in each company. This is the
// capstone's first chosen extra, "consistent per-user state" (step 11).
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
//   - "draft":  the purchase order the user is building over several
//               messages ("add 20 bags of rice... and 10 tins of oil... to
//               the Indus Foods order"): a supplier, products and quantities,
//               a note, and the po_ref it will be saved under. No prices:
//               those are read from Neon when the draft is shown or
//               submitted, so they are always the current unit costs.
//   - "writes": the times of this user's write-tool calls in the last minute,
//               for the exact per-user rate limit (src/write-limit.ts).
//   - "confirmations": the one-time nonces of confirmations already used
//               (src/confirm.ts), so one can't be replayed.
//
// Naming. The Worker reaches an object only through userStateFor() below,
// which names it org:<orgId>:user:<userId> with tenantObjectName(), from the
// verified token. No tool argument is ever part of the name, so a call can't
// reach another person's or another company's object, and one person in two
// companies has two separate objects.
//
// The /mcp handler stays stateless (createMcpHandler, one McpServer per
// request). This is not the old McpAgent pattern, where each MCP session got
// a Durable Object: here the object holds application state behind the user's
// verified identity, and it is the same object whichever client (Claude or
// ChatGPT), session or Worker copy the call comes through. A draft started in
// one client can be finished in the other.
//
// Storage is the SQLite-backed key-value API (ctx.storage.kv). Its calls are
// synchronous, so each method below reads, decides and writes with no await
// in between: nothing else can run in the middle. The only awaits are alarm
// changes, made after the state is already written.
//
// One alarm per object: a draft untouched for 24 hours is cleared, and once
// the object holds nothing it deletes all its storage, so a user who stops
// calling leaves nothing behind.

/** At most this many write-tool calls per user in any 60 seconds (Stockroom's limit). */
export const WRITE_LIMIT = { calls: 20, windowMs: 60_000 } as const;

/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** The same limits create_purchase_order applies, so a draft can always be submitted. */
export const DRAFT_LIMITS = { lines: 25, quantity: 100_000, notes: 1000 } as const;

export interface DraftLine {
  product_id: number;
  sku: string;
  name: string;
  qty: number;
}

export interface Draft {
  /** Changes when a new draft starts; ties a submit to the draft it read. */
  draft_id: string;
  /** Chosen when the draft starts and kept until it is cleared, so a retried submit finds the order it already saved. */
  po_ref: string;
  supplier: { supplier_id: number; name: string } | null;
  lines: DraftLine[];
  notes: string | null;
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

/** PO- and 8 letters or digits, without the easily confused I, O, 0 and 1. */
export function newPoRef(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `PO-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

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
   * Adds products (and sets or changes the supplier or the note). A product
   * already on the draft gets the new quantity added to it. All or nothing:
   * if any line would break a limit, the draft is left exactly as it was.
   * The caller has already checked that the supplier and products exist in
   * the caller's company (src/po-draft-tools.ts).
   */
  async addToDraft(change: {
    supplier: { supplier_id: number; name: string } | null;
    lines: DraftLine[];
    notes?: string | null;
  }): Promise<DraftChange> {
    const now = new Date();
    const current = this.getDraft();
    const draft: Draft = current
      ? { ...current, lines: current.lines.map((l) => ({ ...l })) }
      : {
          draft_id: crypto.randomUUID(),
          po_ref: newPoRef(),
          supplier: null,
          lines: [],
          notes: null,
          version: 0,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        };
    if (change.supplier) draft.supplier = change.supplier;
    if (change.notes !== undefined) draft.notes = change.notes;
    for (const line of change.lines) {
      const existing = draft.lines.find((l) => l.product_id === line.product_id);
      if (existing) {
        existing.qty += line.qty;
        if (existing.qty > DRAFT_LIMITS.quantity) {
          return {
            ok: false,
            problem: `That would make ${existing.qty} × ${existing.name}, over the limit of ${DRAFT_LIMITS.quantity} units on one line. Nothing was changed.`,
          };
        }
      } else {
        draft.lines.push({ ...line });
      }
    }
    if (draft.lines.length > DRAFT_LIMITS.lines) {
      return {
        ok: false,
        problem: `A draft can hold at most ${DRAFT_LIMITS.lines} different products, and this would make ${draft.lines.length}. Nothing was changed; submit this draft first.`,
      };
    }
    draft.version += 1;
    draft.updated_at = now.toISOString();
    this.ctx.storage.kv.put("draft", draft);
    // Every change pushes the clean-up a full day ahead.
    await this.ctx.storage.setAlarm(now.getTime() + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Removes one product's line (by id), or with no product the whole draft. */
  async clearDraft(productId?: number): Promise<DraftChange | { ok: true; draft: null }> {
    const draft = this.getDraft();
    if (!draft) return { ok: true, draft: null };
    if (productId === undefined) {
      this.ctx.storage.kv.delete("draft");
      await this.ctx.storage.deleteAlarm();
      await this.tidyLater();
      return { ok: true, draft: null };
    }
    const lines = draft.lines.filter((l) => l.product_id !== productId);
    if (lines.length === draft.lines.length) {
      return {
        ok: false,
        problem: `That product isn't on the draft, so nothing was removed. The draft has: ${draft.lines.map((l) => `${l.sku} ${l.name}`).join(", ") || "no products yet"}.`,
      };
    }
    const now = new Date();
    const changed: Draft = { ...draft, lines, version: draft.version + 1, updated_at: now.toISOString() };
    this.ctx.storage.kv.put("draft", changed);
    await this.ctx.storage.setAlarm(now.getTime() + DRAFT_TTL_MS);
    return { ok: true, draft: changed };
  }

  /**
   * Called only after the draft's purchase order is saved in Neon. Clears the
   * draft if it is still the one that was submitted. If it was changed while
   * the order was being saved (a parallel add_to_po_draft), the changed draft
   * is kept under a new po_ref, so nothing the user added is lost and it
   * can't be mistaken for the order already saved.
   */
  async finishSubmit(draftId: string, version: number): Promise<SubmitOutcome> {
    const draft = this.getDraft();
    if (!draft || draft.draft_id !== draftId) return "gone";
    if (draft.version !== version) {
      const now = new Date();
      this.ctx.storage.kv.put("draft", {
        ...draft,
        draft_id: crypto.randomUUID(),
        po_ref: newPoRef(),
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
   * Spends a confirmation's one-time nonce (src/confirm.ts). True the first
   * time, false ever after (until the confirmation itself has expired, when
   * the sealed state is refused anyway), so a confirmation can't be replayed
   * to run the same action twice.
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

  /**
   * The clean-up timer. A draft untouched for 24 hours is cleared, old call
   * times and spent nonces are dropped, and the alarm is set for the next
   * thing that can expire. When nothing is left, the object's storage is
   * deleted entirely, so idle users cost nothing.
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
      next.push((recent[recent.length - 1] ?? now) + WRITE_LIMIT.windowMs);
    } else {
      kv.delete("writes");
    }

    const spent = Object.entries(kv.get<Record<string, number>>("confirmations") ?? {}).filter(([, expires]) => expires > now);
    if (spent.length) {
      kv.put("confirmations", Object.fromEntries(spent));
      next.push(Math.min(...spent.map(([, expires]) => expires)));
    } else {
      kv.delete("confirmations");
    }

    if (next.length) await this.ctx.storage.setAlarm(Math.min(...next));
    else await this.ctx.storage.deleteAll();
  }
}

/**
 * The bindings userStateFor() needs: the namespace declared in
 * cloudflare.config.ts. cf types a binding to this Worker's own Durable
 * Object as an untyped namespace, so userStateFor() adds the class's type back.
 */
export type UserStateBindings = { USER_STATE: DurableObjectNamespace<UserState> | DurableObjectNamespace };

/**
 * The signed-in user's own UserState object. The ONLY way the Worker reaches
 * one: the name comes from the verified tenant (org:<orgId>:user:<userId>),
 * never from anything a tool was sent.
 */
export function userStateFor(env: UserStateBindings, tenant: Pick<Tenant, "orgId" | "userId">): DurableObjectStub<UserState> {
  return (env.USER_STATE as DurableObjectNamespace<UserState>).getByName(tenantObjectName(tenant));
}
