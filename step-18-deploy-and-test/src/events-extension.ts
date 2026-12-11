import { type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  EVENTS_EXTENSION,
  type EventName,
  NEXT_POLL_MS,
  NoArguments,
  addSubscriber,
  decodeCursor,
  encodeCursor,
  eventBounds,
  eventDescriptors,
  eventsAfter,
  isEventName,
  occurrence,
  removeSubscriber,
} from "./events";
import { WRITE_SCOPE } from "./scopes";
import { type Tenant, checkEnvelope, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";
import type { UserState } from "./user-state";
import { WebhookUrlError, checkWebhookUrl, secretBytes, verifyReceiver } from "./webhooks";

// The Events extension (io.modelcontextprotocol/events, step 15) on this
// request's server: the server declares it, and answers
//
//   events/list         which events there are (order.created and
//                       sales.threshold_reached), with their payload schemas;
//   events/poll         "anything new since this cursor?" (the client calls
//                       again later with the cursor it got back);
//   events/stream       push: the request stays open and events arrive as
//                       notifications on its SSE stream, for a bounded time;
//   events/subscribe    webhook: our server POSTs each event, signed, to a
//                       URL the subscriber gave (src/event-consumer.ts);
//   events/unsubscribe  stops a webhook subscription.
//
// Every handler reads the company and user from the verified tenant, never
// from params: a cursor is just a number in the caller's own company's
// sequence, and the outbox query runs under row-level security for that
// company, so no params can reach another company's events.
//
// Who may use events: any member of the company. Events carry ids, totals and
// customer names, the same things any member already sees with list_orders,
// and nothing about a person beyond a customer's (business) name.

// The spec's error codes for this extension.
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const RESOURCE_EXHAUSTED = -32025;
const UNSUPPORTED = -32026;
const CALLBACK_ENDPOINT_ERROR = -32027;

/** Most events one poll returns. */
const MAX_EVENTS = 100;

/** Webhook subscription lifetime: 7 days unless asked, between 1 hour and 30 days. */
const TTL = { default: 7 * 24 * 3600_000, min: 3600_000, max: 30 * 24 * 3600_000 } as const;

const Cursor = z.string().max(40).nullable().optional();
const Name = z.string().min(1).max(100);
const Arguments = z.record(z.string(), z.unknown()).optional();

const PollParams = z.looseObject({
  name: Name,
  arguments: Arguments,
  cursor: Cursor,
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
});
const StreamParams = z.looseObject({ name: Name, arguments: Arguments, cursor: Cursor, maxAgeMs: z.number().int().min(0).optional() });
const SubscribeParams = z.looseObject({
  name: Name,
  arguments: Arguments,
  delivery: z.looseObject({ mode: z.string().max(20), url: z.string().max(2048), secret: z.string().max(200).optional() }),
  cursor: Cursor,
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).optional(),
});
const UnsubscribeParams = z.looseObject({ name: Name, arguments: Arguments, delivery: z.looseObject({ url: z.string().max(2048) }) });

/** How long a push stream stays open, and how often it looks for new events. Vars in cloudflare.config.ts. */
export interface StreamSettings {
  seconds: number;
  pollSeconds: number;
}

export function streamSettings(env: { EVENTS_STREAM_SECONDS?: string; EVENTS_STREAM_POLL_SECONDS?: string }): StreamSettings {
  const read = (value: string | undefined, fallback: number) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return { seconds: read(env.EVENTS_STREAM_SECONDS, 600), pollSeconds: read(env.EVENTS_STREAM_POLL_SECONDS, 5) };
}

/** The event name, checked: unknown names are the spec's "not found" with kind "event". */
function checkName(name: string, args: Record<string, unknown> | undefined): EventName {
  if (!isEventName(name)) throw new ProtocolError(NOT_FOUND, `Event not found: ${name.slice(0, 100)}`, { kind: "event" });
  if (!NoArguments.safeParse(args ?? {}).success) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${name} takes no arguments: subscribe with {} to get all of your company's ${name} events.`);
  }
  return name;
}

/**
 * Where to start reading. null (or none) means "from now". A cursor that
 * isn't ours, or is ahead of the company's newest event (a cursor from
 * another company, or made up), is refused rather than guessed at.
 */
function startFrom(cursor: string | null | undefined, head: number): number {
  if (cursor === null || cursor === undefined) return head;
  const seq = decodeCursor(cursor);
  if (seq === null || seq > head) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor. Start again with cursor null.");
  return seq;
}

/** One read of the outbox: events after `after`, up to `max`, all at or below the head read in the same query batch. */
async function readSince(data: TenantData, org: string, name: EventName, cursor: string | null | undefined, maxAgeMs: number | undefined, max: number) {
  return data.run(async (query) => {
    // Bounds first: every event numbered up to `head` is already committed
    // (the counter and the event are written in one transaction), so reading
    // up to head never skips one that commits a moment later.
    const { head, oldest } = await eventBounds(query, org);
    const after = startFrom(cursor, head);
    // Truncated: events after the cursor were removed by the 7-day retention
    // before the client came back for them.
    const truncated = after < head && (oldest === null || oldest > after + 1);
    const since = maxAgeMs === undefined ? null : new Date(Date.now() - maxAgeMs);
    const rows = (await eventsAfter(query, org, { afterSeq: after, names: [name], since, limit: max + 1 })).filter((e) => e.seq <= head);
    const hasMore = rows.length > max;
    const events = rows.slice(0, max);
    // The next cursor: past the last event returned, or, when the client has
    // everything, the head, so events of other names aren't read again.
    const next = hasMore ? (events[events.length - 1]?.seq ?? after) : head;
    return { events, cursor: encodeCursor(next), truncated, hasMore };
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/** The webhook subscription's id: the same for the same user, URL, event and arguments, so subscribing again refreshes it. */
export async function subscriptionId(tenant: Pick<Tenant, "orgId" | "userId">, url: string, name: string): Promise<string> {
  const text = JSON.stringify([tenant.orgId, tenant.userId, url, name, {}]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return `sub_${Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface EventsDeps {
  data: TenantData;
  tenant: Tenant;
  state: DurableObjectStub<UserState>;
  authDb: D1Database;
  stream: StreamSettings;
}

/** Declares the Events extension and answers its five methods on this request's server. */
export function registerEvents(server: McpServer, deps: EventsDeps): void {
  const { data, tenant, state, authDb, stream } = deps;
  const org = tenant.orgId;
  const low = server.server;
  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  low.setRequestHandler("events/list", { params: z.looseObject({ cursor: z.string().max(100).optional() }) }, async () => ({
    resultType: "complete",
    events: eventDescriptors(),
  }));

  low.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    const name = checkName(params.name, params.arguments);
    const result = await readSince(data, org, name, params.cursor, params.maxAgeMs, Math.min(params.maxEvents ?? MAX_EVENTS, MAX_EVENTS));
    return {
      resultType: "complete",
      events: result.events.map(occurrence),
      cursor: result.cursor,
      truncated: result.truncated,
      hasMore: result.hasMore,
      nextPollMs: result.hasMore ? 0 : NEXT_POLL_MS,
    };
  });

  low.setRequestHandler("events/stream", { params: StreamParams }, async (params, ctx: ServerContext) => {
    const name = checkName(params.name, params.arguments);
    const meta = { "io.modelcontextprotocol/subscriptionId": ctx.mcpReq.id };
    const heartbeatMs = Math.max(1000, stream.pollSeconds * 1000 * 3);
    const deadline = Date.now() + stream.seconds * 1000;
    const signal = ctx.mcpReq.signal;

    let read = await readSince(data, org, name, params.cursor, params.maxAgeMs, MAX_EVENTS);
    await ctx.mcpReq.notify({ method: "notifications/events/active", params: { cursor: read.cursor, truncated: read.truncated, heartbeatMs, _meta: meta } });
    let cursor = read.cursor;
    let lastSent = Date.now();
    log(tenant, { event: "events_stream_open", name });

    while (!signal.aborted) {
      for (const event of read.events) {
        const at = encodeCursor(event.seq);
        await ctx.mcpReq.notify({ method: "notifications/events/event", params: { ...occurrence(event), cursor: at, _meta: meta } });
        lastSent = Date.now();
      }
      cursor = read.cursor;
      if (Date.now() >= deadline) break;
      if (!read.hasMore) {
        if (Date.now() - lastSent >= heartbeatMs) {
          await ctx.mcpReq.notify({ method: "notifications/events/heartbeat", params: { cursor, _meta: meta } });
          lastSent = Date.now();
        }
        await wait(Math.min(stream.pollSeconds * 1000, Math.max(0, deadline - Date.now())), signal);
        if (signal.aborted) break;
      }
      // Re-check membership on every round: a user removed from the company
      // stops receiving events at once, not when the stream times out.
      const { role } = await checkEnvelope({ orgId: org, userId: tenant.userId, requestId: tenant.requestId }, authDb);
      if (!role) {
        await ctx.mcpReq.notify({
          method: "notifications/events/terminated",
          params: { error: { code: FORBIDDEN, message: "Forbidden", data: { reason: "Access revoked" } }, _meta: meta },
        });
        log(tenant, { event: "events_stream_revoked", name });
        return { resultType: "complete", cursor };
      }
      read = await readSince(data, org, name, cursor, undefined, MAX_EVENTS);
    }
    log(tenant, { event: "events_stream_closed", name });
    // The stream ends after EVENTS_STREAM_SECONDS: the client reconnects with this cursor.
    return { resultType: "complete", cursor };
  });

  low.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params) => {
    const name = checkName(params.name, params.arguments);
    if (params.delivery.mode !== "webhook") {
      throw new ProtocolError(UNSUPPORTED, `Delivery mode "${params.delivery.mode.slice(0, 20)}" isn't supported by events/subscribe: use "webhook", or events/poll and events/stream.`);
    }
    const secret = params.delivery.secret;
    if (!secret || !secretBytes(secret)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.");
    }
    // Step 16: a webhook subscription makes the server send the company's
    // events to a URL, so it needs the write scope, like any write tool.
    if (!tenant.scopes.includes(WRITE_SCOPE)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Forbidden (insufficient_scope): events/subscribe needs the stockroom:write scope. Reconnect and allow changes; events/poll and events/stream need only read access.");
    }
    // A subscription is a write: it counts towards the per-user limit (step 11).
    const limit = await state.checkWriteLimit();
    if (!limit.allowed) {
      throw new ProtocolError(RESOURCE_EXHAUSTED, `Rate limit reached: try again in ${limit.retryAfterSeconds} seconds.`, { retryAfterSeconds: limit.retryAfterSeconds });
    }

    let url: URL;
    try {
      url = await checkWebhookUrl(params.delivery.url);
    } catch (error) {
      if (error instanceof WebhookUrlError) throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, error.message, { url: params.delivery.url.slice(0, 200) });
      throw error;
    }
    const id = await subscriptionId(tenant, url.toString(), name);
    // The receiver must show it wants these events before anything is sent to it.
    const verified = await verifyReceiver(url, secret, id);
    if (!verified.ok) {
      throw new ProtocolError(
        CALLBACK_ENDPOINT_ERROR,
        "The webhook URL didn't pass verification: it must answer a POST of {\"type\":\"verification\",\"challenge\":...} with the same challenge, or list its path in /.well-known/mcp-webhook-receiver.json.",
        { reason: verified.error },
      );
    }

    const ttlMs = Math.min(TTL.max, Math.max(TTL.min, params.ttlMs ?? TTL.default));
    const saved = await state.upsertSubscription({ id, name, url: url.toString(), secret, ttlMs });
    if (!saved.ok) throw new ProtocolError(RESOURCE_EXHAUSTED, saved.problem);
    // The index the publisher reads to know whose subscriptions to look at.
    await data.run((query) => addSubscriber(query, org, tenant.userId), { write: true });

    // Deliveries start with events published from now on; this server doesn't
    // replay older ones to a webhook (use events/poll with a cursor for that),
    // so a client that asked for a replay is told it was cut short.
    const head = await data.run((query) => eventBounds(query, org));
    const asked = params.cursor === null || params.cursor === undefined ? null : decodeCursor(params.cursor);
    const sub = saved.subscription;
    const expires = Date.parse(sub.expires_at);
    log(tenant, { event: saved.created ? "events_subscribed" : "events_subscription_refreshed", name, subscription: id, host: url.hostname });
    return {
      resultType: "complete",
      id,
      // Refresh with a day to spare (or halfway, for short subscriptions).
      refreshBefore: new Date(expires - Math.min(24 * 3600_000, ttlMs / 2)).toISOString(),
      cursor: encodeCursor(head.head),
      truncated: asked !== null && asked < head.head,
      deliveryStatus: { active: true, lastDeliveryAt: sub.last_delivery_at, lastError: sub.last_error },
    };
  });

  low.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async (params) => {
    const name = checkName(params.name, params.arguments);
    let url: string;
    try {
      url = new URL(params.delivery.url).toString();
    } catch {
      throw new ProtocolError(NOT_FOUND, "Subscription not found", { kind: "subscription" });
    }
    const id = await subscriptionId(tenant, url, name);
    const { removed, remaining } = await state.removeSubscription(id);
    if (!removed) throw new ProtocolError(NOT_FOUND, "Subscription not found", { kind: "subscription" });
    if (remaining === 0) {
      await data.run((query) => removeSubscriber(query, org, tenant.userId), { write: true });
      // A subscribe may have landed between the two steps: if so, put the index row back.
      if ((await state.listSubscriptions()).length) await data.run((query) => addSubscriber(query, org, tenant.userId), { write: true });
    }
    log(tenant, { event: "events_unsubscribed", name, subscription: id });
    return { resultType: "complete" };
  });
}

function log(tenant: Tenant, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ ...logFields(tenant), user: tenant.userId, ...fields }));
}
