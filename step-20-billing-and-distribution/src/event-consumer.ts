import { z } from "zod";
import { DatabaseUnavailableError } from "./db";
import { EVENT_NAMES, type PublishMessage, RETENTION_MS, encodeCursor, eventById, occurrence, pendingKey, removeSubscriber, subscribers } from "./events";
import { auditBackground } from "./audit";
import { withSpan } from "./observability";
import { TENANT_KEY_PREFIX, checkEnvelope } from "./tenant";
import { TenantDatabaseMissing, tenantData } from "./tenant-router";
import { retryDelay } from "./import-consumer";
import { userStateFor } from "./user-state";
import { WebhookUrlError, checkWebhookUrl, signedPost } from "./webhooks";

// The events queue (step 15): publishing and webhook delivery, in the same
// Worker as /mcp. Two queues:
//
//   learn-mcp-step-20-events       "publish" and "deliver" messages;
//   learn-mcp-step-20-events-dlq   messages that failed every retry.
//
// publish {orgId}: hands on a company's unpublished events. In one write
//   transaction on that company's database: drop events past the 7-day
//   retention, claim up to 50 unpublished events (FOR UPDATE SKIP LOCKED, so
//   two publishers never take the same ones), find the company's users with
//   webhook subscriptions, re-check each one's membership in D1 (a removed
//   user's subscriptions are dropped, never delivered to), ask each user's
//   UserState object which of their subscriptions want each event, send one
//   "deliver" message per subscription and event, and mark the events
//   published. If the send fails the transaction rolls back and the publish
//   is retried; if the commit fails after the send, the deliveries are sent
//   again next time and the duplicates are skipped (below).
//
// deliver {orgId, userId, subscriptionId, eventId}: one signed POST. The
//   subscriber's membership is checked again (right before the send, because
//   it may have changed since publishing), the event is read from the
//   company's own outbox, and the user's UserState claims the delivery: an
//   event already delivered to that subscription is a duplicate and is
//   skipped, which makes at-least-once queue delivery safe. The URL is
//   checked again (its DNS may now point somewhere private), then POSTed with
//   Standard Webhooks signatures. A failure worth retrying throws, and the
//   queue retries it with growing delays; 410 Gone removes the subscription.
//
// Every message carries the company and who caused it, and the company comes
// only from that envelope, which only this Worker writes.

const PublishSchema = z.object({
  v: z.literal(1),
  kind: z.literal("publish"),
  orgId: z.string().min(1).max(100),
  requestId: z.string().min(1).max(100),
  by: z.string().min(1).max(200),
});

const DeliverSchema = z.object({
  v: z.literal(1),
  kind: z.literal("deliver"),
  orgId: z.string().min(1).max(100),
  userId: z.string().min(1).max(100),
  requestId: z.string().min(1).max(100),
  subscriptionId: z.string().regex(/^sub_[0-9a-f]{16}$/),
  eventId: z.string().regex(/^evt_[a-z0-9]{24}$/),
});

export const EventMessageSchema = z.discriminatedUnion("kind", [PublishSchema, DeliverSchema]);
export type DeliverMessage = z.infer<typeof DeliverSchema>;

/** Events claimed per publish message. */
const PUBLISH_BATCH = 50;

/** The service identity the publisher and the sweeper use (they act for no person). */
export const PUBLISHER = "service:event-publisher" as const;

function log(fields: Record<string, unknown>) {
  console.log(JSON.stringify(fields));
}

/** A delivery that failed in a way worth trying again: the queue retries the message. */
export class RetryDelivery extends Error {
  override name = "RetryDelivery";
}

/** Hands on a company's unpublished events. Returns how many events were published. */
export async function handlePublish(message: PublishMessage, env: Env): Promise<number> {
  const org = message.orgId;
  const { route } = await checkEnvelope({ orgId: org, userId: PUBLISHER, requestId: message.requestId }, env.AUTH_DB);
  const data = tenantData(env, route);
  const removed: string[] = [];

  const result = await data.run(
    async (query) => {
      await query(`DELETE FROM event_outbox WHERE org_id = $1 AND occurred_at < $2::timestamptz`, [org, new Date(Date.now() - RETENTION_MS).toISOString()]);
      const events = await query<{ seq: number; event_id: string; name: string }>(
        `SELECT seq::float8 AS seq, event_id, name FROM event_outbox
         WHERE org_id = $1 AND published_at IS NULL ORDER BY seq LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [org, PUBLISH_BATCH],
      );
      if (!events.length) return { published: 0, deliveries: 0, more: false };

      const deliveries: DeliverMessage[] = [];
      for (const userId of await subscribers(query, org)) {
        // Authority at run time: only current members get the company's events.
        const { role } = await checkEnvelope({ orgId: org, userId, requestId: message.requestId }, env.AUTH_DB);
        if (!role) {
          await removeSubscriber(query, org, userId);
          removed.push(userId);
          continue;
        }
        const state = userStateFor(env, { orgId: org, userId });
        for (const name of EVENT_NAMES) {
          const wanted = events.filter((e) => e.name === name);
          if (!wanted.length) continue;
          for (const subscriptionId of await state.webhookTargets(name)) {
            for (const event of wanted) {
              deliveries.push({ v: 1, kind: "deliver", orgId: org, userId, requestId: message.requestId, subscriptionId, eventId: event.event_id });
            }
          }
        }
      }
      // sendBatch takes at most 100 messages.
      for (let i = 0; i < deliveries.length; i += 100) {
        const chunk = deliveries.slice(i, i + 100);
        await withSpan("queue.send", { "stockroom.org": org, "messaging.destination.name": "events", "messaging.batch.message_count": chunk.length }, () =>
          env.EVENTS.sendBatch(chunk.map((body) => ({ body }))),
        );
      }
      await query(`UPDATE event_outbox SET published_at = now() WHERE org_id = $1 AND seq = ANY($2::bigint[])`, [org, events.map((e) => e.seq)]);
      // Step 16: no person is behind publishing, so it is audited under the
      // publisher's own service identity, which can only publish events.
      await auditBackground(query, org, PUBLISHER, { action: "events.publish", outcome: "ok" }, message.requestId);
      return { published: events.length, deliveries: deliveries.length, more: events.length === PUBLISH_BATCH };
    },
    { write: true },
  );

  // A removed member's webhooks are deleted too, not just skipped.
  for (const userId of removed) {
    const dropped = await userStateFor(env, { orgId: org, userId }).dropAllSubscriptions();
    log({ org, requestId: message.requestId, event: "events_subscriber_removed", user: userId, dropped });
  }
  if (result.more) await env.EVENTS.send({ ...message, by: PUBLISHER } satisfies PublishMessage);
  else await env.CACHE.delete(pendingKey({ orgId: org }));
  log({ org, requestId: message.requestId, by: message.by, event: "events_published", ...result });
  return result.published;
}

/** One webhook delivery. Returns what happened; throws RetryDelivery to have the queue try again. */
export async function handleDeliver(message: DeliverMessage, env: Env): Promise<string> {
  const { orgId, userId, subscriptionId, eventId } = message;
  const who = { org: orgId, requestId: message.requestId, user: userId, subscription: subscriptionId, eventId };
  const check = await checkEnvelope({ orgId, userId, requestId: message.requestId }, env.AUTH_DB);
  const state = userStateFor(env, { orgId, userId });
  if (!check.role) {
    await state.dropAllSubscriptions();
    await tenantData(env, check.route).run((query) => removeSubscriber(query, orgId, userId), { write: true });
    log({ ...who, event: "event_delivery_refused", why: "not a member" });
    return "refused";
  }

  const event = await tenantData(env, check.route).run((query) => eventById(query, orgId, eventId));
  if (!event) {
    log({ ...who, event: "event_delivery_skipped", why: "event gone" });
    return "gone";
  }

  const claim = await state.claimDelivery(subscriptionId, eventId);
  if (claim.status !== "claimed") {
    log({ ...who, event: "event_delivery_skipped", why: claim.status });
    return claim.status;
  }

  let url: URL;
  try {
    url = await checkWebhookUrl(claim.url);
  } catch (error) {
    if (!(error instanceof WebhookUrlError)) {
      await state.finishDelivery(subscriptionId, eventId, { delivered: false, error: "connection_refused", retry: true, drop: false });
      throw error;
    }
    // The host now resolves somewhere it may not: never sent, not retried.
    await state.finishDelivery(subscriptionId, eventId, { delivered: false, error: "connection_refused", retry: false, drop: false });
    log({ ...who, event: "event_delivery_blocked", why: error.message });
    return "blocked";
  }

  const body = JSON.stringify({ ...occurrence(event), cursor: encodeCursor(event.seq) });
  // The event id is the webhook-id, the same on every retry, so the receiver can de-duplicate too.
  const sent = await signedPost(url, claim.secret, eventId, body, subscriptionId);
  if (sent.ok) {
    await state.finishDelivery(subscriptionId, eventId, { delivered: true, error: null, retry: false, drop: false });
    log({ ...who, event: "event_delivered", status: sent.status });
    return "delivered";
  }
  await state.finishDelivery(subscriptionId, eventId, { delivered: false, error: sent.error, retry: sent.retryable, drop: sent.status === 410 });
  log({ ...who, event: "event_delivery_failed", error: sent.error, status: sent.status, retry: sent.retryable });
  if (sent.retryable) throw new RetryDelivery(sent.error);
  return sent.status === 410 ? "unsubscribed" : "failed";
}

/**
 * A message that failed every retry. A publish leaves a doorbell for the
 * sweeper (the events are still in the outbox); a delivery is recorded as
 * failed for good on the subscription, so deliveryStatus shows it.
 */
export async function handleEventDeadLetter(body: unknown, env: Env): Promise<string> {
  const parsed = EventMessageSchema.safeParse(body);
  if (!parsed.success) return "invalid";
  const message = parsed.data;
  if (message.kind === "publish") {
    await env.CACHE.put(pendingKey({ orgId: message.orgId }), new Date().toISOString(), { expirationTtl: 7 * 24 * 3600 });
    log({ org: message.orgId, requestId: message.requestId, event: "events_publish_dead" });
    return "doorbell";
  }
  await userStateFor(env, message).finishDelivery(message.subscriptionId, message.eventId, { delivered: false, error: "http_5xx", retry: false, drop: false });
  log({ org: message.orgId, requestId: message.requestId, user: message.userId, subscription: message.subscriptionId, eventId: message.eventId, event: "event_delivery_dead" });
  return "given_up";
}

/** The queue() handler for the events queues. */
export async function consumeEvents(batch: MessageBatch, env: Env): Promise<void> {
  const deadLetters = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    try {
      if (deadLetters) {
        await handleEventDeadLetter(message.body, env);
      } else {
        const parsed = EventMessageSchema.safeParse(message.body);
        if (!parsed.success) log({ event: "event_message_invalid" });
        else if (parsed.data.kind === "publish") await handlePublish(parsed.data, env);
        else await handleDeliver(parsed.data, env);
      }
      message.ack();
    } catch (error) {
      const org = EventMessageSchema.safeParse(message.body).data?.orgId ?? null;
      console.error(
        JSON.stringify({
          org,
          event: deadLetters ? "event_dead_letter_retry" : "event_message_retry",
          attempts: message.attempts,
          error: error instanceof Error ? error.name : "unknown",
          unavailable: error instanceof DatabaseUnavailableError,
          missingDatabase: error instanceof TenantDatabaseMissing,
        }),
      );
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

/**
 * The scheduled sweeper (cron in cloudflare.config.ts). It reads only KV doorbells,
 * left when a publish nudge couldn't be sent or ran out of retries, and sends
 * a publish for each of those companies. It never wakes Neon on its own, so a
 * quiet server costs no database compute.
 */
export async function sweepPendingEvents(env: Env): Promise<number> {
  let cursor: string | undefined;
  let sent = 0;
  do {
    const page = await env.CACHE.list({ prefix: TENANT_KEY_PREFIX, cursor });
    for (const key of page.keys) {
      // The company is the first part after the prefix; the key must be exactly
      // that company's doorbell, rebuilt by the tenant helper.
      const orgId = key.name.slice(TENANT_KEY_PREFIX.length).split(":")[0];
      let doorbell = "";
      try {
        doorbell = orgId ? pendingKey({ orgId }) : "";
      } catch {
        continue; // not a valid company id: not a doorbell
      }
      if (key.name !== doorbell) continue;
      await env.EVENTS.send({ v: 1, kind: "publish", orgId, requestId: crypto.randomUUID(), by: "service:event-sweeper" } satisfies PublishMessage);
      sent++;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  if (sent) log({ event: "events_swept", companies: sent });
  return sent;
}
