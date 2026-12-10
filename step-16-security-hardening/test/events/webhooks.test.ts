import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type UserState, WRITE_LIMIT, userStateFor } from "../../src/user-state";
import { checkWebhookUrlShape, isPrivateIpv4, isPrivateIpv6, secretBytes, sign } from "../../src/webhooks";
import { callTool, resetWriteLimit, seedCompany, sql } from "../mcp";
import { connectAs, connectAsMemberOf } from "../oauth";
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
  signedCorrectly,
  stubInternet,
  takeHeld,
} from "./helpers";

// Webhooks: URL checks against server-side request forgery, the receiver's
// verification, Standard Webhooks signatures, de-duplication of repeated
// deliveries, and membership re-checked before every send.
//
//   Wes   admin of a shared-tier company with the demo sales
//   Uma   a member of Wes's company with her own webhook

let wes: Person;
let uma: Person;
let inputs: { customer: string; product: string };
let hooks: Record<string, Receiver>;

const URL_WES = "https://hooks.wes-shop.example.org/mcp-events";
const URL_UMA = "https://uma-hooks.example.net/in";

function subscribe(who: Person, url: string, extra: Record<string, unknown> = {}) {
  return request(who.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret: SECRET }, ...extra });
}

async function order(who: Person): Promise<string> {
  const created = await callTool(who.token, "create_order", { customer_email: inputs.customer, items: [{ product: inputs.product, quantity: 1 }] });
  expect(created.isError ?? false, created.content[0]?.text).toBe(false);
  return (created.structuredContent as { order_ref: string }).order_ref;
}

async function subscriptionsOf(who: Person) {
  return userStateFor(env, who).listSubscriptions();
}

beforeAll(async () => {
  wes = await person(await connectAs("wes.events@example.com"));
  await seedCompany(wes.orgId);
  uma = await person(await connectAsMemberOf(wes.orgId, "uma.events@example.com", "member"));
  inputs = await orderInputs(wes);
}, 180_000);

beforeEach(async () => {
  holdEventsQueue();
  hooks = { "hooks.wes-shop.example.org": receiver(), "uma-hooks.example.net": receiver() };
  stubInternet(hooks, { "inside.example.org": ["10.1.2.3"], "sneaky6.example.org": ["93.184.215.14", "fd00::1"] });
  await resetWriteLimit(wes.token);
  await resetWriteLimit(uma.token);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the URL checks", () => {
  it.each([
    ["plain http", "http://hooks.example.org/in"],
    ["a user name in the URL", "https://me:pw@hooks.example.org/in"],
    ["another port", "https://hooks.example.org:8443/in"],
    ["localhost", "https://localhost/in"],
    ["a one-word host", "https://intranet/in"],
    ["a .internal name", "https://billing.internal/in"],
    ["a private IPv4 literal", "https://10.0.0.5/in"],
    ["the cloud metadata address", "https://169.254.169.254/latest"],
    ["IPv6 loopback", "https://[::1]/in"],
    ["IPv4 inside IPv6", "https://[::ffff:192.168.1.1]/in"],
    ["a public IP literal (a host name is required)", "https://93.184.215.14/in"],
  ])("refuses %s before any network call", (_case, url) => {
    expect(() => checkWebhookUrlShape(url)).toThrow();
  });

  it("knows the private and reserved ranges", () => {
    for (const a of ["10.0.0.1", "127.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255"]) {
      expect(isPrivateIpv4(a), a).toBe(true);
    }
    for (const a of ["8.8.8.8", "93.184.215.14", "172.32.0.1", "100.128.0.1"]) expect(isPrivateIpv4(a), a).toBe(false);
    for (const a of ["::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::1", "2001:db8::1", "ff02::1"]) {
      expect(isPrivateIpv6(a), a).toBe(true);
    }
    for (const a of ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) expect(isPrivateIpv6(a), a).toBe(false);
  });

  it("refuses a host whose DNS answer is private, even with a public address beside it", async () => {
    for (const url of ["https://inside.example.org/in", "https://sneaky6.example.org/in"]) {
      const refused = await subscribe(wes, url);
      expect(refused.error, url).toMatchObject({ code: -32027 });
    }
    expect(await subscriptionsOf(wes)).toEqual([]);
  });
});

describe("events/subscribe", () => {
  it("verifies the receiver, then saves the subscription in the user's own object", async () => {
    const { result } = await subscribe(wes, URL_WES);
    expect(result).toMatchObject({ resultType: "complete", id: expect.stringMatching(/^sub_[0-9a-f]{16}$/), truncated: false, deliveryStatus: { active: true, lastDeliveryAt: null, lastError: null } });
    const sent = deliveries(hooks["hooks.wes-shop.example.org"] as Receiver);
    expect(sent).toEqual([]); // only the verification so far
    expect(hooks["hooks.wes-shop.example.org"]?.posts).toHaveLength(1);
    expect(await signedCorrectly(hooks["hooks.wes-shop.example.org"]?.posts[0] as { headers: Record<string, string>; body: string })).toBe(true);

    const subs = await subscriptionsOf(wes);
    expect(subs.map((s) => [s.id, s.name, s.url])).toEqual([[(result as { id: string }).id, "order.created", URL_WES]]);
    // The secret never leaves the object.
    expect(JSON.stringify(subs)).not.toContain("whsec_");
    // And the publisher's index knows Wes has one.
    expect(await sql("SELECT user_id FROM event_subscribers WHERE org_id = $1 AND user_id = $2", [wes.orgId, wes.userId], { org: wes.orgId })).toHaveLength(1);
  });

  it("gives the same id when subscribing again, and refreshes it", async () => {
    const first = (await subscribe(wes, URL_WES)).result as { id: string; refreshBefore: string };
    const again = (await subscribe(wes, URL_WES, { ttlMs: 30 * 24 * 3600_000 })).result as { id: string; refreshBefore: string };
    expect(again.id).toBe(first.id);
    expect(Date.parse(again.refreshBefore)).toBeGreaterThan(Date.parse(first.refreshBefore));
    expect((await subscriptionsOf(wes)).filter((s) => s.id === first.id)).toHaveLength(1);
  });

  it("refuses a receiver that doesn't echo the challenge", async () => {
    (hooks["uma-hooks.example.net"] as Receiver).echo = false;
    const refused = await subscribe(uma, URL_UMA);
    expect(refused.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    expect(await subscriptionsOf(uma)).toEqual([]);
  });

  it("refuses a bad secret and a delivery mode other than webhook", async () => {
    const badSecret = await request(uma.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: URL_UMA, secret: "hunter2" } });
    expect(badSecret.error?.code).toBe(-32602);
    expect(secretBytes("whsec_c2hvcnQ=")).toBeNull();
    const push = await request(uma.token, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "push", url: URL_UMA, secret: SECRET } });
    expect(push.error?.code).toBe(-32026);
  });

  it("counts towards the write limit and says so with -32025", async () => {
    await runInDurableObject(userStateFor(env, uma), (_i: UserState, state) => {
      state.storage.kv.put("writes", Array.from({ length: WRITE_LIMIT.calls }, () => Date.now()));
    });
    const limited = await subscribe(uma, URL_UMA);
    expect(limited.error).toMatchObject({ code: -32025, data: { retryAfterSeconds: expect.any(Number) } });
  });
});

describe("delivery", () => {
  it("POSTs each new event once, signed, to every subscriber in the company", async () => {
    await subscribe(wes, URL_WES);
    await subscribe(uma, URL_UMA);
    takeHeld();
    const ref = await order(uma);

    const { deliver } = await publishAndDeliver(wes.orgId);
    expect(deliver).toHaveLength(2);
    for (const [host, who] of [["hooks.wes-shop.example.org", wes], ["uma-hooks.example.net", uma]] as const) {
      const got = deliveries(hooks[host] as Receiver).filter((d) => d.data.order_ref === ref);
      expect(got, host).toHaveLength(1);
      const one = got[0];
      expect(one?.name).toBe("order.created");
      expect(await signedCorrectly(one as { headers: Record<string, string>; body: string })).toBe(true);
      // The webhook-id is the event id, the same on any retry, so the receiver can de-duplicate too.
      expect(one?.headers["webhook-id"]).toBe(one?.eventId);
      expect(one?.headers["x-mcp-subscription-id"]).toMatch(/^sub_/);
      // Each subscriber's object records the delivery.
      const subs = await subscriptionsOf(who);
      expect(subs.find((s) => s.url.startsWith(`https://${host}`))?.last_delivery_at).not.toBeNull();
    }
    // Published: marked in the outbox.
    expect((await outbox(wes)).find((e) => e.data.order_ref === ref)?.published).toBe(true);
  });

  it("ignores a duplicate delivery of the same event (queues deliver at least once)", async () => {
    await subscribe(wes, URL_WES);
    takeHeld();
    const ref = await order(wes);
    const { deliver } = await publishAndDeliver(wes.orgId);
    const mine = deliver.filter((m) => m.userId === wes.userId);
    expect(mine).toHaveLength(1);
    // The same message delivered twice more, and once in a batch with itself.
    await runQueue(mine);
    await runQueue([...mine, ...mine]);
    expect(deliveries(hooks["hooks.wes-shop.example.org"] as Receiver).filter((d) => d.data.order_ref === ref)).toHaveLength(1);
  });

  it("publishes each event once even if the publish nudge arrives twice", async () => {
    await subscribe(wes, URL_WES);
    takeHeld();
    await order(wes);
    const first = await publishAndDeliver(wes.orgId);
    const second = await publishAndDeliver(wes.orgId);
    expect(first.deliver.length).toBeGreaterThan(0);
    expect(second.deliver).toEqual([]);
  });

  it("retries a receiver that answers 5xx, then delivers once it recovers", async () => {
    await subscribe(wes, URL_WES);
    takeHeld();
    const ref = await order(wes);
    const hook = hooks["hooks.wes-shop.example.org"] as Receiver;
    hook.status = 503;
    const { deliver, results } = await publishAndDeliver(wes.orgId);
    const mine = deliver.filter((m) => m.userId === wes.userId);
    expect(results?.retryMessages.length).toBeGreaterThan(0);
    expect((await subscriptionsOf(wes))[0]?.last_error).toBe("http_5xx");

    hook.status = 200;
    const retried = await runQueue(mine, undefined, 2);
    expect(retried.retryMessages).toEqual([]);
    const got = deliveries(hook).filter((d) => d.data.order_ref === ref);
    // Two POSTs reached the receiver (the 503 and the retry), with the same webhook-id.
    expect(got).toHaveLength(2);
    expect(new Set(got.map((d) => d.headers["webhook-id"])).size).toBe(1);
    expect((await subscriptionsOf(wes))[0]?.last_error).toBeNull();
  });

  it("drops the subscription when the receiver answers 410 Gone", async () => {
    await subscribe(uma, URL_UMA);
    takeHeld();
    (hooks["uma-hooks.example.net"] as Receiver).status = 410;
    await order(uma);
    const { results } = await publishAndDeliver(wes.orgId);
    expect(results?.retryMessages).toEqual([]);
    expect((await subscriptionsOf(uma)).filter((s) => s.url === URL_UMA)).toEqual([]);
  });

  it("never sends to a host that has since moved to a private address", async () => {
    await subscribe(uma, URL_UMA);
    takeHeld();
    vi.restoreAllMocks();
    holdEventsQueue();
    stubInternet(hooks, { "uma-hooks.example.net": ["192.168.1.20"] });
    await order(uma);
    await publishAndDeliver(wes.orgId);
    expect(deliveries(hooks["uma-hooks.example.net"] as Receiver)).toEqual([]);
  });

  it("stops at once for a member who was removed: nothing sent, subscriptions deleted", async () => {
    const leaver = await person(await connectAsMemberOf(wes.orgId, "leaver.webhooks@example.com", "member"));
    hooks["leaver.example.org"] = receiver();
    await subscribe(leaver, "https://leaver.example.org/in");
    takeHeld();
    await order(wes);
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?').bind(wes.orgId, leaver.userId).run();

    await publishAndDeliver(wes.orgId);
    expect(deliveries(hooks["leaver.example.org"] as Receiver)).toEqual([]);
    expect(await subscriptionsOf(leaver)).toEqual([]);
    expect(await sql("SELECT 1 FROM event_subscribers WHERE org_id = $1 AND user_id = $2", [wes.orgId, leaver.userId], { org: wes.orgId })).toEqual([]);
  });

  it("re-checks membership right before a delivery already on the queue", async () => {
    const late = await person(await connectAsMemberOf(wes.orgId, "late.webhooks@example.com", "member"));
    hooks["late.example.org"] = receiver();
    await subscribe(late, "https://late.example.org/in");
    takeHeld();
    await order(wes);
    await runQueue([{ v: 1, kind: "publish", orgId: wes.orgId, requestId: "test", by: "test" }]);
    const queued = takeHeld().filter((m) => m.userId === late.userId);
    expect(queued).toHaveLength(1);
    // Removed after publishing, before the delivery runs.
    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?').bind(wes.orgId, late.userId).run();
    await runQueue(queued);
    expect(deliveries(hooks["late.example.org"] as Receiver)).toEqual([]);
    expect(await subscriptionsOf(late)).toEqual([]);
  });
});

describe("events/unsubscribe", () => {
  it("stops deliveries, and answers -32023 for one that doesn't exist", async () => {
    const solo = await person(await connectAsMemberOf(wes.orgId, "solo.webhooks@example.com", "member"));
    hooks["solo.example.org"] = receiver();
    await subscribe(solo, "https://solo.example.org/in");
    const done = await request(solo.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://solo.example.org/in" } });
    expect(done.result).toMatchObject({ resultType: "complete" });
    expect(await subscriptionsOf(solo)).toEqual([]);
    expect(await sql("SELECT 1 FROM event_subscribers WHERE org_id = $1 AND user_id = $2", [wes.orgId, solo.userId], { org: wes.orgId })).toEqual([]);

    const again = await request(solo.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://solo.example.org/in" } });
    expect(again.error).toMatchObject({ code: -32023, data: { kind: "subscription" } });
  });

  it("can't remove a colleague's subscription to the same URL", async () => {
    await subscribe(wes, URL_WES);
    const theirs = await request(uma.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: URL_WES } });
    expect(theirs.error?.code).toBe(-32023);
    expect((await subscriptionsOf(wes)).some((s) => s.url === URL_WES)).toBe(true);
  });
});

describe("Standard Webhooks signing", () => {
  it("matches HMAC-SHA256 of id.timestamp.body with the secret's bytes", async () => {
    const secret = SECRET;
    const key = await crypto.subtle.importKey("raw", secretBytes(secret) as Uint8Array, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("evt_1.1700000000.{}")));
    expect(await sign(secret, "evt_1", 1700000000, "{}")).toBe(`v1,${btoa(String.fromCharCode(...mac))}`);
  });
});
