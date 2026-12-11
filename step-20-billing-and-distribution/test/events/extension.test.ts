import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, resetWriteLimit, rpc, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";
import { type Person, holdEventsQueue, orderInputs, person, request, rpcMessages } from "./helpers";

// The Events extension's read side: events/list, events/poll, events/stream,
// and list_recent_events for clients without the extension.
//
//   Pia   admin of a shared-tier company with the demo sales
//   Raza  a member of Pia's company, removed during a stream

let pia: Person;
let raza: Person;
let inputs: { customer: string; product: string; price: number };

async function order(who: Person, quantity = 1): Promise<string> {
  const created = await callTool(who.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity }] });
  expect(created.isError ?? false, created.content[0]?.text).toBe(false);
  return (created.structuredContent as { order_ref: string }).order_ref;
}

beforeAll(async () => {
  pia = await person(await connectAs("pia.events@example.com"));
  await seedCompany(pia.orgId);
  raza = await person(await connectAsMemberOf(pia.orgId, "raza.events@example.com", "member"));
  inputs = await orderInputs(pia);
}, 180_000);

beforeEach(async () => {
  holdEventsQueue();
  await resetWriteLimit(pia.token);
  await resetWriteLimit(raza.token);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the server offers Events", () => {
  it("declares the extension in server/discover", async () => {
    const reply = await rpc(pia.token, "server/discover", {});
    const capabilities = (reply.result as { capabilities?: { extensions?: Record<string, unknown> } })?.capabilities;
    expect(capabilities?.extensions).toHaveProperty("io.modelcontextprotocol/events");
  });

  it("lists both events with every delivery mode, no arguments and a payload schema", async () => {
    const { result } = await request(pia.token, "events/list", {});
    const events = (result as { events: { name: string; delivery: string[]; inputSchema: { properties?: object }; payloadSchema: { properties: Record<string, unknown> } }[] }).events;
    expect(events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of events) {
      expect(e.delivery).toEqual(["poll", "push", "webhook"]);
      expect(Object.keys(e.inputSchema.properties ?? {})).toEqual([]);
    }
    expect(Object.keys(events[0]?.payloadSchema.properties ?? {})).toEqual(["order_ref", "order_date", "customer", "lines", "total", "currency"]);
    // No email in the payload, by design.
    expect(JSON.stringify(events[0]?.payloadSchema)).not.toContain("email");
  });
});

describe("events/poll", () => {
  it("starts from now with a null cursor, then returns each new event once, in order", async () => {
    const start = await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    expect(start.result).toMatchObject({ resultType: "complete", events: [], truncated: false, hasMore: false });
    const cursor = (start.result as { cursor: string }).cursor;

    const first = await order(pia);
    const second = await order(raza);
    const next = await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor });
    const got = next.result as { events: { eventId: string; name: string; data: { order_ref: string } }[]; cursor: string; nextPollMs: number };
    expect(got.events.map((e) => e.data.order_ref)).toEqual([first, second]);
    expect(got.nextPollMs).toBeGreaterThan(0);

    // The same cursor again gives the same events (polling is safe to repeat);
    // the new cursor gives nothing.
    const again = await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor });
    expect((again.result as { events: { eventId: string }[] }).events.map((e) => e.eventId)).toEqual(got.events.map((e) => e.eventId));
    const after = await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor: got.cursor });
    expect((after.result as { events: unknown[] }).events).toEqual([]);
  });

  it("pages with maxEvents and hasMore", async () => {
    const { result } = await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    let cursor = (result as { cursor: string }).cursor;
    const refs = [await order(pia), await order(pia), await order(pia)];
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const page = (await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor, maxEvents: 2 })).result as {
        events: { data: { order_ref: string } }[];
        cursor: string;
        hasMore: boolean;
      };
      seen.push(...page.events.map((e) => e.data.order_ref));
      cursor = page.cursor;
      if (!page.hasMore) break;
    }
    expect(seen).toEqual(refs);
  });

  it("says truncated when events after the cursor were removed by the retention", async () => {
    const { result } = await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor: null });
    const cursor = (result as { cursor: string }).cursor;
    await order(pia);
    await order(pia);
    // Age the oldest new event past the 7 days and let the publisher's clean-up remove it.
    const [oldest] = await sql<{ seq: number }>(
      "SELECT seq::float8 AS seq FROM event_outbox WHERE org_id = $1 AND seq > $2 ORDER BY seq LIMIT 1",
      [pia.orgId, Number(cursor.slice(3))],
      { org: pia.orgId },
    );
    // Retention removes the oldest first, so everything up to that event goes.
    await sql("DELETE FROM event_outbox WHERE org_id = $1 AND seq <= $2", [pia.orgId, oldest?.seq], { org: pia.orgId });
    const got = (await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor })).result as { truncated: boolean; events: unknown[] };
    expect(got.truncated).toBe(true);
    expect(got.events).toHaveLength(1);
  });

  it("refuses unknown events, arguments and cursors with the spec's errors", async () => {
    const unknown = await request(pia.token, "events/poll", { name: "order.deleted", arguments: {}, cursor: null });
    expect(unknown.error).toMatchObject({ code: -32023, data: { kind: "event" } });
    const args = await request(pia.token, "events/poll", { name: "order.created", arguments: { orgId: "someone-else" }, cursor: null });
    expect(args.error?.code).toBe(-32602);
    for (const cursor of ["c1.999999999", "not-a-cursor", "c1.-1"]) {
      const bad = await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor });
      expect(bad.error?.code, cursor).toBe(-32602);
    }
  });
});

describe("events/stream", () => {
  it("pushes events as notifications on the request's stream, then ends with a cursor", async () => {
    const before = (await request(pia.token, "events/poll", { name: "order.created", arguments: {}, cursor: null })).result as { cursor: string };
    const ref = await order(pia);
    // The stream starts from the cursor taken before the order, so the order
    // is pushed; EVENTS_STREAM_SECONDS is 3 in the tests, so it then ends.
    const { messages } = await rpcMessages(pia.token, "events/stream", { name: "order.created", arguments: {}, cursor: before.cursor });
    const methods = messages.map((m) => (m.method as string | undefined) ?? "result");
    expect(methods[0]).toBe("notifications/events/active");
    expect(methods).toContain("notifications/events/event");
    expect(methods[methods.length - 1]).toBe("result");

    const event = messages.find((m) => m.method === "notifications/events/event") as { params: { data: { order_ref: string }; cursor: string; _meta: Record<string, unknown> } };
    expect(event.params.data.order_ref).toBe(ref);
    expect(event.params._meta["io.modelcontextprotocol/subscriptionId"]).toBe(7);
    const final = messages[messages.length - 1] as { result: { resultType: string; cursor: string } };
    expect(final.result.resultType).toBe("complete");
    expect(Number(final.result.cursor.slice(3))).toBeGreaterThanOrEqual(Number(event.params.cursor.slice(3)));
  }, 60_000);

  it("ends with notifications/events/terminated when the member is removed", async () => {
    const leaver = await person(await connectAsMemberOf(pia.orgId, "leaver.events@example.com", "member"));
    const streaming = rpcMessages(leaver.token, "events/stream", { name: "order.created", arguments: {}, cursor: null });
    // Removed while the stream is open (it stays open 3 seconds in the tests).
    await new Promise((resolve) => setTimeout(resolve, 600));
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?').bind(pia.orgId, leaver.userId).run();
    const { messages } = await streaming;
    const terminated = messages.find((m) => m.method === "notifications/events/terminated") as { params: { error: { code: number; data: { reason: string } } } } | undefined;
    expect(terminated?.params.error).toMatchObject({ code: -32024, data: { reason: "Access revoked" } });
  }, 60_000);
});

describe("list_recent_events, for clients without the extension", () => {
  it("is read-only, has no widget, and takes no company or user", async () => {
    const { tools } = (await rpc(pia.token, "tools/list", {})).result as {
      tools: { name: string; annotations?: Record<string, unknown>; inputSchema: { properties?: Record<string, unknown> }; _meta?: Record<string, unknown> }[];
    };
    const tool = tools.find((t) => t.name === "list_recent_events");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["after", "events", "hours", "limit"]);
    expect(tool?._meta?.ui).toBeUndefined();
  });

  it("lists the newest events, then only what's new after its cursor", async () => {
    const ref = await order(raza);
    const recent = await callTool(raza.token, "list_recent_events", {});
    const got = recent.structuredContent as { events: { name: string; data: { order_ref?: string } }[]; next_cursor: string };
    expect(got.events.some((e) => e.data.order_ref === ref)).toBe(true);
    expect(recent.content[0]?.text).toContain(ref);
    expect(recent.content[0]?.text).toContain("get_order");

    const quiet = await callTool(raza.token, "list_recent_events", { after: got.next_cursor });
    expect((quiet.structuredContent as { events: unknown[] }).events).toEqual([]);
    const later = await order(raza);
    const fresh = await callTool(raza.token, "list_recent_events", { after: got.next_cursor });
    expect((fresh.structuredContent as { events: { data: { order_ref?: string } }[] }).events.map((e) => e.data.order_ref)).toEqual([later]);
  });

  it("filters by event name and refuses a cursor that isn't one", async () => {
    const thresholds = await callTool(pia.token, "list_recent_events", { events: ["sales.threshold_reached"], hours: 168 });
    for (const e of (thresholds.structuredContent as { events: { name: string }[] }).events) expect(e.name).toBe("sales.threshold_reached");
    const bad = await callTool(pia.token, "list_recent_events", { after: "c1.999999999" });
    expect(bad.isError).toBe(true);
  });
});
