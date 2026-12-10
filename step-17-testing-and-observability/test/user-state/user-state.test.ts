import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { DRAFT_LIMITS, DRAFT_TTL_MS, type Draft, type UserState, WRITE_LIMIT, userStateFor } from "../../src/user-state";

// The UserState Durable Object on its own, called straight through its
// binding: no token, no MCP, no Neon. Every test makes its own made-up user,
// so no two tests ever share an object (a shared object would let one test's
// write count use up another's limit).

function freshUser(org = `org-${crypto.randomUUID()}`) {
  return { orgId: org, userId: `user-${crypto.randomUUID()}` };
}

const line = (product: string, quantity: number) => ({ product, quantity });
const customer = { name: "Lahore Mart", email: "lahore.mart@example.com" };

/** Pushes the object's stored times back, as if they had happened `ms` earlier. */
async function travel(stub: DurableObjectStub<UserState>, ms: number): Promise<void> {
  await runInDurableObject(stub, (_instance: UserState, state) => {
    const kv = state.storage.kv;
    const writes = kv.get<number[]>("writes");
    if (writes) kv.put("writes", writes.map((t) => t - ms));
    const draft = kv.get<Draft>("draft");
    if (draft) kv.put("draft", { ...draft, updated_at: new Date(Date.parse(draft.updated_at) - ms).toISOString() });
  });
}

const storedKeys = (stub: DurableObjectStub<UserState>) =>
  runInDurableObject(stub, (_instance: UserState, state) => [...state.storage.kv.list()].map(([key]) => key));

describe("naming: one object per person per company", () => {
  it("names the object from the company and the user", () => {
    expect(tenantObjectName({ orgId: "org-a", userId: "user-1" })).toBe("org:org-a:user:user-1");
  });

  it("gives the same person in two companies two different objects", async () => {
    const userId = `user-${crypto.randomUUID()}`;
    const inA = { orgId: `org-a-${crypto.randomUUID()}`, userId };
    const inB = { orgId: `org-b-${crypto.randomUUID()}`, userId };
    expect(env.USER_STATE.idFromName(tenantObjectName(inA)).equals(env.USER_STATE.idFromName(tenantObjectName(inB)))).toBe(false);

    const a = userStateFor(env, inA);
    const b = userStateFor(env, inB);
    await a.addToDraft({ customer, lines: [line("Shan Biryani Masala 50g", 10)] });
    expect((await a.getDraft())?.lines).toEqual([line("Shan Biryani Masala 50g", 10)]);
    // Same user id, other company: nothing of A's draft, and its own write count.
    expect(await b.getDraft()).toBeNull();
    for (let i = 0; i < WRITE_LIMIT.calls; i++) await a.checkWriteLimit();
    expect((await a.checkWriteLimit()).allowed).toBe(false);
    expect(await b.checkWriteLimit()).toEqual({ allowed: true, remaining: WRITE_LIMIT.calls - 1 });
  });

  it("gives two people in one company two different objects", async () => {
    const org = `org-${crypto.randomUUID()}`;
    const one = userStateFor(env, freshUser(org));
    const two = userStateFor(env, freshUser(org));
    await one.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    expect(await two.getDraft()).toBeNull();
  });

  it("reaches the same object every time for the same person, so the draft survives between calls", async () => {
    const who = freshUser();
    await userStateFor(env, who).addToDraft({ customer: null, lines: [line("Tapal Danedar 950g", 2)] });
    // A brand-new stub, as the next request builds: the same object answers.
    expect((await userStateFor(env, who).getDraft())?.lines).toEqual([line("Tapal Danedar 950g", 2)]);
  });

  it("keeps the draft when the object is evicted from memory, because it lives in storage", async () => {
    const stub = userStateFor(env, freshUser());
    await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    await evictDurableObject(stub);
    expect((await stub.getDraft())?.customer).toEqual(customer);
  });
});

describe("the write rate limit", () => {
  it(`allows exactly ${WRITE_LIMIT.calls} of 30 truly simultaneous calls`, async () => {
    const stub = userStateFor(env, freshUser());
    // All 30 are sent before any answer comes back. The object takes them
    // one at a time, so no two can read the same count.
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.checkWriteLimit()));
    const allowed = results.filter((r) => r.allowed);
    expect(allowed).toHaveLength(WRITE_LIMIT.calls);
    const refused = results.filter((r) => !r.allowed);
    expect(refused).toHaveLength(30 - WRITE_LIMIT.calls);
    for (const r of refused) {
      if (r.allowed) continue;
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
      expect(Date.parse(r.retryAt)).toBeGreaterThan(Date.now());
    }
    // Remaining counts down 19, 18 ... 0 with no repeats: every call saw the one before it.
    expect(allowed.map((r) => (r.allowed ? r.remaining : -1)).sort((x, y) => y - x)).toEqual(
      Array.from({ length: WRITE_LIMIT.calls }, (_, i) => WRITE_LIMIT.calls - 1 - i),
    );
  });

  it("refills as calls slide out of the last minute, and doesn't count refused calls", async () => {
    const stub = userStateFor(env, freshUser());
    for (let i = 0; i < WRITE_LIMIT.calls; i++) expect((await stub.checkWriteLimit()).allowed).toBe(true);
    for (let i = 0; i < 5; i++) expect((await stub.checkWriteLimit()).allowed).toBe(false);
    // 61 seconds later, all 20 have left the window; the 5 refused never entered it.
    await travel(stub, WRITE_LIMIT.windowMs + 1_000);
    for (let i = 0; i < WRITE_LIMIT.calls; i++) expect((await stub.checkWriteLimit()).allowed, `call ${i + 1}`).toBe(true);
    expect((await stub.checkWriteLimit()).allowed).toBe(false);
  });

  it("is a sliding window, not a fixed minute: the oldest call decides when the next is allowed", async () => {
    const stub = userStateFor(env, freshUser());
    for (let i = 0; i < WRITE_LIMIT.calls; i++) await stub.checkWriteLimit();
    await travel(stub, 45_000);
    const refused = await stub.checkWriteLimit();
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) expect(refused.retryAfterSeconds).toBeLessThanOrEqual(16);
  });
});

describe("the draft", () => {
  it("adds quantities for a product already on the draft, in any case", async () => {
    const stub = userStateFor(env, freshUser());
    const first = await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    const second = await stub.addToDraft({ customer: null, lines: [line("tapal danedar 950g", 3), line("Nestle Milkpak 1L", 1)] });
    expect(first.ok && second.ok).toBe(true);
    const draft = await stub.getDraft();
    expect(draft?.lines).toEqual([line("Tapal Danedar 950g", 5), line("Nestle Milkpak 1L", 1)]);
    expect(draft?.customer).toEqual(customer);
    expect(draft?.version).toBe(2);
    // The order_ref is chosen once and kept, so a retried submit finds its order.
    if (first.ok) expect(draft?.order_ref).toBe(first.draft.order_ref);
    expect(draft?.order_ref).toMatch(/^MCP-[A-Z2-9]{8}$/);
  });

  it("refuses a change that breaks a limit and leaves the draft exactly as it was", async () => {
    const stub = userStateFor(env, freshUser());
    await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", DRAFT_LIMITS.quantity - 1)] });
    const before = await stub.getDraft();
    const tooMany = await stub.addToDraft({ customer: null, lines: [line("Nestle Milkpak 1L", 1), line("Tapal Danedar 950g", 2)] });
    expect(tooMany.ok).toBe(false);
    expect(await stub.getDraft()).toEqual(before);

    const lines = Array.from({ length: DRAFT_LIMITS.lines }, (_, i) => line(`Product ${i}`, 1));
    const tooLong = await stub.addToDraft({ customer: null, lines });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.problem).toContain(`at most ${DRAFT_LIMITS.lines}`);
    expect(await stub.getDraft()).toEqual(before);
  });

  it("clears one line, or the whole draft", async () => {
    const stub = userStateFor(env, freshUser());
    await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2), line("Nestle Milkpak 1L", 1)] });
    const missing = await stub.clearDraft("Rooh Afza 800ml");
    expect(missing.ok).toBe(false);
    await stub.clearDraft("nestle milkpak 1l");
    expect((await stub.getDraft())?.lines).toEqual([line("Tapal Danedar 950g", 2)]);
    await stub.clearDraft();
    expect(await stub.getDraft()).toBeNull();
    // Clearing again is harmless.
    expect(await stub.clearDraft()).toEqual({ ok: true, draft: null });
  });

  it("clears the submitted draft only if it is still the one that was submitted", async () => {
    const stub = userStateFor(env, freshUser());
    const added = await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    if (!added.ok) throw new Error(added.problem);
    expect(await stub.finishSubmit("some-other-draft", added.draft.version)).toBe("gone");
    expect(await stub.finishSubmit(added.draft.draft_id, added.draft.version)).toBe("cleared");
    expect(await stub.getDraft()).toBeNull();
    expect(await stub.finishSubmit(added.draft.draft_id, added.draft.version)).toBe("gone");
  });

  it("keeps a draft that changed during the submit, under a new order_ref", async () => {
    const stub = userStateFor(env, freshUser());
    const added = await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    if (!added.ok) throw new Error(added.problem);
    // A parallel add_to_draft lands while the order is being saved.
    await stub.addToDraft({ customer: null, lines: [line("Nestle Milkpak 1L", 1)] });
    expect(await stub.finishSubmit(added.draft.draft_id, added.draft.version)).toBe("kept_changed");
    const kept = await stub.getDraft();
    expect(kept?.lines).toHaveLength(2);
    expect(kept?.order_ref).not.toBe(added.draft.order_ref);
    expect(kept?.draft_id).not.toBe(added.draft.draft_id);
  });
});

describe("the alarm", () => {
  it("is set for 24 hours after the draft's last change", async () => {
    const stub = userStateFor(env, freshUser());
    await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    const draft = await stub.getDraft();
    const alarm = await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
    expect(alarm).toBe(Date.parse(draft?.updated_at ?? "") + DRAFT_TTL_MS);
  });

  it("clears a draft untouched for 24 hours, and the empty object deletes all its storage", async () => {
    const stub = userStateFor(env, freshUser());
    await stub.checkWriteLimit();
    await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    await travel(stub, DRAFT_TTL_MS + 1_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    expect(await storedKeys(stub)).toEqual([]);
    expect(await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm())).toBeNull();
  });

  it("keeps a draft that is younger than 24 hours, and looks again when it would expire", async () => {
    const stub = userStateFor(env, freshUser());
    await stub.addToDraft({ customer, lines: [line("Tapal Danedar 950g", 2)] });
    await travel(stub, DRAFT_TTL_MS - 60 * 60 * 1000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const draft = await stub.getDraft();
    expect(draft?.lines).toEqual([line("Tapal Danedar 950g", 2)]);
    expect(await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm())).toBe(
      Date.parse(draft?.updated_at ?? "") + DRAFT_TTL_MS,
    );
  });

  it("tidies away old call times for a user who never builds a draft", async () => {
    const stub = userStateFor(env, freshUser());
    await stub.checkWriteLimit();
    expect(await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm())).not.toBeNull();
    await travel(stub, WRITE_LIMIT.windowMs + 1_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await storedKeys(stub)).toEqual([]);
  });
});
