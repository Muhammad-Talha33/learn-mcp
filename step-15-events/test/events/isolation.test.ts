import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { userStateFor } from "../../src/user-state";
import { callTool, plantCompany, resetWriteLimit, seedCompany, sql } from "../mcp";
import { connectAs } from "../oauth";
import { setEnterprise } from "../queues/helpers";
import {
  type Person,
  type Receiver,
  SECRET,
  deliveries,
  holdEventsQueue,
  orderInputs,
  outbox,
  person,
  publishAndDeliver,
  receiver,
  request,
  runQueue,
  stubInternet,
  takeHeld,
} from "./helpers";

// Events never cross companies. Three companies, as in the cross-tenant suite:
//
//   Asma  admin of a shared-tier company with the demo sales
//   Chen  admin of another shared-tier company, rows marked "Chen"
//   Dana  admin of an enterprise company on DEDICATED_DB_1, rows marked "Delta"
//
// Each has a webhook. Orders in one company must reach only that company's
// subscribers, polls and streams, whatever cursor or event id another sends.

let asma: Person;
let chen: Person;
let dana: Person;
let hooks: Record<string, Receiver>;

const HOST = { asma: "asma.example.org", chen: "chen.example.org", dana: "dana.example.org" } as const;

async function order(who: Person, customer: string, product: string): Promise<string> {
  const created = await callTool(who.token, "create_order", { customer_email: customer, items: [{ product, quantity: 1 }] });
  expect(created.isError ?? false, created.content[0]?.text).toBe(false);
  return (created.structuredContent as { order_ref: string }).order_ref;
}

let asmaInputs: { customer: string; product: string };

beforeAll(async () => {
  asma = await person(await connectAs("asma.events@example.com"));
  chen = await person(await connectAs("chen.events@example.com"));
  const danaToken = await connectAs("dana.events@example.com");
  const danaOrg = (await person(danaToken)).orgId;
  await setEnterprise(danaOrg, "DEDICATED_DB_1");
  dana = await person(danaToken, "DEDICATED_DB_1");
  await seedCompany(asma.orgId);
  await plantCompany(chen.orgId, "Chen");
  await plantCompany(dana.orgId, "Delta", "DEDICATED_DB_1");
  asmaInputs = await orderInputs(asma);
}, 240_000);

beforeEach(async () => {
  holdEventsQueue();
  hooks = { [HOST.asma]: receiver(), [HOST.chen]: receiver(), [HOST.dana]: receiver() };
  stubInternet(hooks);
  for (const who of [asma, chen, dana]) await resetWriteLimit(who.token);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function subscribeAll() {
  for (const [who, host] of [[asma, HOST.asma], [chen, HOST.chen], [dana, HOST.dana]] as const) {
    const { error } = await request(who.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: `https://${host}/in`, secret: SECRET } });
    expect(error, host).toBeUndefined();
  }
  takeHeld();
}

describe("webhooks deliver only within the company", () => {
  it("sends Asma's order to Asma's webhook only, and Dana's to Dana's only", async () => {
    await subscribeAll();
    const asmaRef = await order(asma, asmaInputs.customer, asmaInputs.product);
    const danaRef = await order(dana, "delta.corner@example.com", "Delta Crisps 100g");
    for (const who of [asma, chen, dana]) await publishAndDeliver(who.orgId);

    const got = (host: string) => deliveries(hooks[host] as Receiver).map((d) => d.data.order_ref);
    expect(got(HOST.asma)).toEqual([asmaRef]);
    expect(got(HOST.dana)).toEqual([danaRef]);
    expect(got(HOST.chen)).toEqual([]);
    expect(JSON.stringify(hooks[HOST.asma]?.posts)).not.toContain("Delta");
  });

  it("delivers nothing when a delivery message names another company's subscriber or event", async () => {
    await subscribeAll();
    const asmaRef = await order(asma, asmaInputs.customer, asmaInputs.product);
    await runQueue([{ v: 1, kind: "publish", orgId: asma.orgId, requestId: "test", by: "test" }]);
    const real = takeHeld().find((m) => m.kind === "deliver" && m.userId === asma.userId);
    expect(real).toBeDefined();
    const chenSub = (await userStateFor(env, chen).listSubscriptions())[0]?.id;

    // Asma's event, but Chen's company and subscriber: Chen's outbox has no such event.
    await runQueue([{ ...real, orgId: chen.orgId, userId: chen.userId, subscriptionId: chenSub }]);
    // Chen as a user of Asma's company: not a member there, so refused.
    await runQueue([{ ...real, userId: chen.userId, subscriptionId: chenSub }]);
    expect(deliveries(hooks[HOST.chen] as Receiver)).toEqual([]);
    expect(JSON.stringify(hooks[HOST.chen]?.posts)).not.toContain(asmaRef);
  });
});

describe("polls, streams and the fallback tool see only the caller's company", () => {
  it("events/poll and list_recent_events never show another company's events", async () => {
    await order(dana, "delta.corner@example.com", "Delta Crisps 100g");
    const poll = await request(asma.token, "events/poll", { name: "order.created", arguments: {}, cursor: "c1.0" });
    const recent = await callTool(asma.token, "list_recent_events", { hours: 168, limit: 50 });
    for (const [what, result] of [["poll", poll], ["list_recent_events", recent]] as const) {
      const text = JSON.stringify(result);
      for (const word of ["Delta", "Chen", dana.orgId, chen.orgId]) expect(text, `${what} leaked ${word}`).not.toContain(word);
    }
    // Dana's own events are there for Dana.
    const own = await callTool(dana.token, "list_recent_events", { hours: 168, limit: 50 });
    expect(JSON.stringify(own)).toContain("Delta");
  });

  it("a cursor from another company is refused or shows only the caller's own events", async () => {
    const [danaHead] = await sql<{ last_seq: number }>("SELECT last_seq::float8 AS last_seq FROM event_counters WHERE org_id = $1", [dana.orgId], { org: dana.orgId, db: "DEDICATED_DB_1" });
    const cursor = `c1.${danaHead?.last_seq ?? 1}`;
    const reply = await request(chen.token, "events/poll", { name: "order.created", arguments: {}, cursor });
    if (reply.error) expect(reply.error.code).toBe(-32602);
    else expect(JSON.stringify(reply.result)).not.toContain("Delta");
  });

  it("the outbox rows are each company's own, in its own database", async () => {
    expect((await outbox(dana)).length).toBeGreaterThan(0);
    // None of Dana's events are in the shared database.
    expect(await sql("SELECT 1 FROM event_outbox WHERE org_id = $1", [dana.orgId], { org: dana.orgId })).toEqual([]);
  });
});
