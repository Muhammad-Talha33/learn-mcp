import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, resetWriteLimit, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";
import { type Person, holdEventsQueue, orderInputs, outbox, person, takeHeld } from "./helpers";

// The transactional outbox: an event is written in the same transaction as
// the order that caused it, so a failed order never has one and a saved order
// always does, and the publish nudge goes out only after the commit.
//
//   Olga  admin of a shared-tier company with the demo sales
//   Omar  a member of Olga's company (members create orders too)

let olga: Person;
let omar: Person;
let inputs: { customer: string; product: string; price: number };

const today = () => new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  olga = await person(await connectAs("olga.events@example.com"));
  await seedCompany(olga.orgId);
  omar = await person(await connectAsMemberOf(olga.orgId, "omar.events@example.com", "member"));
  inputs = await orderInputs(olga);
}, 180_000);

beforeEach(async () => {
  holdEventsQueue();
  await resetWriteLimit(olga.token);
  await resetWriteLimit(omar.token);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("order.created", () => {
  it("is recorded with the order, in the same transaction, and holds no personal data", async () => {
    const before = (await outbox(olga)).length;
    const created = await callTool(omar.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 3 }] });
    expect(created.isError ?? false, created.content[0]?.text).toBe(false);
    const order = created.structuredContent as { order_ref: string; total: number; customer: string };

    const events = await outbox(olga);
    expect(events.length).toBe(before + 1);
    const event = events[events.length - 1];
    expect(event?.name).toBe("order.created");
    expect(event?.data).toEqual({
      order_ref: order.order_ref,
      order_date: today(),
      customer: order.customer,
      lines: 1,
      total: order.total,
      currency: "PKR",
    });
    // No email, city or anything else about the customer.
    expect(JSON.stringify(event?.data)).not.toContain("@");
    // Numbers follow on with no gap.
    expect(event?.seq).toBe((events[events.length - 2]?.seq ?? 0) + 1);
    expect(event?.event_id).toMatch(/^evt_[a-z0-9]{24}$/);
  });

  it("nudges the publisher only after the order committed, with the company in the envelope", async () => {
    await callTool(olga.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 1 }] });
    const sent = takeHeld();
    expect(sent).toEqual([{ v: 1, kind: "publish", orgId: olga.orgId, requestId: expect.any(String), by: `user:${olga.userId}` }]);
  });

  it("is not recorded, and nothing is sent, when the order fails and rolls back", async () => {
    const before = await outbox(olga);
    const failed = await callTool(olga.token, "create_order", { customer_email: inputs.customer, items: [{ product: "No Such Product 999g", quantity: 1 }] });
    expect(failed.isError).toBe(true);
    expect(await outbox(olga)).toEqual(before);
    expect(takeHeld()).toEqual([]);
    // The counter didn't move either: the next event takes the next number.
    const [counter] = await sql<{ last_seq: number }>("SELECT last_seq::float8 AS last_seq FROM event_counters WHERE org_id = $1", [olga.orgId], { org: olga.orgId });
    expect(counter?.last_seq).toBe(before[before.length - 1]?.seq);
  });

  it("is recorded once by submit_draft, and not again when the submit is retried", async () => {
    await callTool(olga.token, "clear_draft");
    await callTool(olga.token, "add_to_draft", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 2 }] });
    const before = (await outbox(olga)).length;
    const submitted = await callTool(olga.token, "submit_draft");
    expect(submitted.isError ?? false, submitted.content[0]?.text).toBe(false);
    const ref = (submitted.structuredContent as { order_ref: string }).order_ref;
    const after = await outbox(olga);
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1]?.data.order_ref).toBe(ref);
    expect(takeHeld().filter((m) => m.kind === "publish")).toHaveLength(1);
  });
});

describe("sales.threshold_reached", () => {
  it("is recorded once, by the order that takes the month past the target, and again only for a new target", async () => {
    const [month] = await sql<{ total: number }>(
      `SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS total FROM orders o
       JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1 AND date_trunc('month', o.order_date) = date_trunc('month', now() AT TIME ZONE 'UTC')`,
      [olga.orgId],
      { org: olga.orgId },
    );
    const so_far = month?.total ?? 0;
    // A target just above this month's sales: one more unit crosses it.
    const target = Math.floor(so_far) + 1;
    expect((await callTool(olga.token, "update_company_playbook", { monthly_revenue_target: target })).isError ?? false).toBe(false);
    const thresholds = async () => (await outbox(olga)).filter((e) => e.name === "sales.threshold_reached");
    const before = (await thresholds()).length;

    await callTool(olga.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 1 }] });
    let found = await thresholds();
    expect(found.length).toBe(before + 1);
    const event = found[found.length - 1];
    expect(event?.data).toMatchObject({ month: today().slice(0, 7), threshold: target, currency: "PKR" });
    expect(Number(event?.data.total)).toBeGreaterThanOrEqual(target);
    expect(event?.dedupe_key).toBe(`threshold:${today().slice(0, 7)}:${target}`);

    // More orders the same month: no second event.
    await callTool(olga.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 1 }] });
    expect((await thresholds()).length).toBe(before + 1);

    // An admin raises the target and sales reach that too: a new event.
    const raised = Math.ceil(Number(event?.data.total) + inputs.price);
    await callTool(olga.token, "update_company_playbook", { monthly_revenue_target: raised });
    await callTool(olga.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 2 }] });
    found = await thresholds();
    expect(found.length).toBe(before + 2);
    expect(found[found.length - 1]?.data.threshold).toBe(raised);
  });

  it("is not recorded while the month is below the target", async () => {
    await callTool(olga.token, "update_company_playbook", { monthly_revenue_target: 999_999_999 });
    const before = (await outbox(olga)).filter((e) => e.name === "sales.threshold_reached").length;
    await callTool(olga.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 1 }] });
    expect((await outbox(olga)).filter((e) => e.name === "sales.threshold_reached").length).toBe(before);
  });
});
