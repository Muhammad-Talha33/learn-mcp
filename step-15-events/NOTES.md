Live `/mcp` URL: https://learn-mcp-step-15.mtalha-dev.workers.dev/mcp

# Step 15 notes: Events for new orders and the monthly sales target

Deployed 2026-12-10 as `learn-mcp-step-15` (version fbfb0621), with the Workflow
`learn-mcp-step-15-generate-sales-report`, the queues `learn-mcp-step-15-order-imports`,
`learn-mcp-step-15-events` and their `-dlq` queues (all four consumers attached), the cron
`*/15 * * * *`, D1 `learn-mcp-step-15-auth` and KV `learn-mcp-step-15-cache`. To free a D1
slot, `learn-mcp-step-07-auth` was deleted. Smoke checks: `/mcp` without a token answers 401,
and both OAuth discovery documents answer 200.

## What I built

- **Two events** (extension `io.modelcontextprotocol/events`), declared in `server/discover`
  and listed by `events/list` with a payload schema each and no arguments:
  - `order.created`: `order_ref`, `order_date`, `customer` (the shop's name), `lines`,
    `total`, `currency`. No email, phone or address, so a webhook receiver never holds
    personal data.
  - `sales.threshold_reached`: `month`, `total`, `threshold`, `currency`, recorded the first
    time this UTC month's sales reach the company's `monthly_revenue_target` (from the
    step 10 playbook). Once per month and target: raising the target makes it possible again.
- **A transactional outbox** (migration `0015_events.sql`): `create_order`, `submit_draft`
  and the import consumer write the event into `event_outbox` **in the same transaction**
  as the order. A failed order records nothing; a saved order always has its event.
  `event_counters` gives each company a gap-free sequence, so a cursor is just `c1.<seq>`.
  `dedupe_key` makes the threshold event unique per month and target.
- **Three ways to receive them:**
  - `events/poll` with a cursor (`null` starts from now), up to 100 events a call,
    `hasMore` and `truncated` (events older than the 7-day retention are gone).
  - `events/stream`: events pushed as `notifications/events/event` on the request's own SSE
    stream, with `active` first and heartbeats, for up to 10 minutes; it re-checks the
    user's membership every round and ends with `notifications/events/terminated` if they
    were removed.
  - `events/subscribe` / `events/unsubscribe` with a **webhook**: Standard Webhooks
    signatures (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<HMAC>`) with the
    client's `whsec_` secret.
- **The publisher** (`src/event-consumer.ts`, queue `learn-mcp-step-15-events` and its
  dead-letter queue): after a commit the tool sends a small "publish" nudge. The consumer
  takes that company's unpublished events (`FOR UPDATE SKIP LOCKED`), re-checks each
  subscriber's membership, and queues one delivery per (subscriber, event). A cron trigger
  every 15 minutes picks up any company whose nudge couldn't be sent (a KV "doorbell").
- **`list_recent_events`**: a read-only tool for clients without the extension (Claude
  today). It lists the newest events, or only those after a cursor it gave earlier, and
  points the model at `get_order`, `get_sales_summary` and `generate_sales_report`.

## Decisions

- **Subscriptions are per user, in the `UserState` Durable Object.** Each subscription (URL,
  secret, expiry, last delivery and error) lives in the subscriber's own object,
  `org:<orgId>:user:<userId>`, beside their draft and write limit. Neon only has a small
  `event_subscribers` index (which users of a company have any), so the publisher knows
  whose objects to ask.
  - *Why not one company-wide Durable Object?* A company object would hold everyone's
    secrets in one place and be one hot spot that every delivery and every subscribe goes
    through. Per user, a removed member's subscriptions are deleted in one call to their
    own object, a colleague can't see or remove them, the write limit already lives there,
    and the de-duplication record ("this event was already sent to this subscription") is
    strongly consistent per subscriber.
  - *What it costs:* publishing has to ask each subscriber's object for its targets, so a
    company with hundreds of subscribers means hundreds of object calls per publish, and
    the extra index table in Neon has to be kept in step. A company object would answer in
    one call. For Stockroom (a handful of users per company) per user is the better trade.
- **The last threshold sent lives in Neon, not a Durable Object.** The threshold is per
  company (the playbook's `monthly_revenue_target`, admin only). The outbox's unique
  `dedupe_key` `threshold:YYYY-MM:<target>` is written in the same transaction as the order
  that crosses it, so two orders racing past the target still record it once, and a
  rolled-back order records nothing. A Durable Object would have to be kept in step with
  the transaction, which is the problem the outbox exists to avoid.
- **Delivery is at least once, so it de-duplicates.** The event id is the `webhook-id`
  header, the same on every retry, so a receiver can de-duplicate too. Before sending, the
  delivery claims (subscription, event) in the subscriber's object; a repeat is skipped.
- **Webhook URLs are checked twice.** At subscribe: https only, port 443, no user name, no IP
  literal, no `localhost`, `.internal` or one-word hosts, and a DNS-over-HTTPS lookup whose
  every answer must be public (private, loopback, link-local, metadata, NAT64, 6to4 and
  IPv4-in-IPv6 are refused). Then the receiver must echo a challenge. At every delivery the
  DNS is checked again (a host can move to a private address later), and redirects are not
  followed.
- **Any member can use events.** Members create orders, so they may hear about them.
  `events/subscribe` counts towards the same write limit as the write tools (`-32025` when
  used up).
- **Retries.** A 5xx, another 4xx or a timeout is retried by the queue (4 times, growing
  delay) and then lands in the dead-letter queue, which records "gave up". A 410 Gone
  deletes the subscription. A 3xx (redirects aren't followed) or 413 is final, as the spec
  says.

## Client support

Checked 2026-12-10 on https://modelcontextprotocol.io/extensions/client-matrix:

- **Claude (web and Desktop):** no Events support yet. Claude uses `list_recent_events`.
- **ChatGPT:** the client matrix lists Events with **webhook** delivery only. But on
  2026-12-10 ChatGPT's app settings had no events or subscribe option
  (`chatgpt-events-settings.png`), and `wrangler tail` showed no `events_subscribed` line, so
  ChatGPT did not subscribe. It used `list_recent_events` like Claude. Webhook delivery is
  proved by `test/events/` instead.

Poll and push are proved by `test/events/extension.test.ts`.

## How to trigger each event

- **`order.created`:** "Create an order for <shop> of 2 <product>" (`create_order`), or
  build a draft and submit it (`submit_draft`). Bulk imports don't raise one event per row;
  they can raise the threshold event.
- **`sales.threshold_reached`:** as an admin, "Set our monthly revenue target to <a bit more
  than this month's sales so far>" (`update_company_playbook`; check this month with
  `get_sales_summary`), then create one more order that takes the month past it.

## Example flow: from an event to the report task or a widget

1. In Claude: "Set our monthly revenue target to 50,000 PKR", then "Create an order for
   Chenab Corner of 10 <product>".
2. "Any new events?" Claude calls `list_recent_events` and sees `order.created` (with the
   order ref) and `sales.threshold_reached` for this month.
3. From the order event: "Show me that order" (`get_order`), or "Show this month's orders"
   (the `list_orders` table widget).
4. From the threshold event: "We hit the target; make this year's sales report"
   (`generate_sales_report`, the step 14 TaskStatus widget), or "Chart sales by month"
   (the `get_sales_summary` chart widget).
5. In ChatGPT (Potohar), after it subscribes a webhook, the same order reaches ChatGPT as a
   signed POST and it can follow the same steps.

## Testing

- `npm run typecheck` passes (Worker, tests and widgets).
- `test/events/` (51 tests): the outbox in one transaction and a rollback recording
  nothing, the threshold once per month and target, poll cursors, paging and `truncated`,
  the SSE stream and its `terminated` on removal, the fallback tool, URL checks (every
  private range, a private DNS answer beside a public one), the challenge, signatures,
  a duplicate delivery ignored, a nudge sent twice publishing once, 5xx retry then success,
  410 dropping the subscription, DNS moving to a private address, a removed member's
  subscriptions deleted (before and after the delivery was queued), and isolation between
  Asma, Chen and Dana (enterprise, `DEDICATED_DB_1`).
- The step 07 cross-tenant suite has an events section, and the data matrix covers the
  three new tables and `list_recent_events`. No new write tool, so the rate-limit list is
  unchanged; `list_recent_events` has no widget.
- Full `npm test` (2026-12-10): 520 tests, 519 passed on the first run. The one failure was
  real: the step 05 schema test's table list didn't know the three new event tables. I added
  them and `test/schema.test.ts` passes (16 of 16), so all 520 pass, including the step 07
  cross-tenant suite and the step 08 to 14 suites. No Neon connection drops this time.
- Migration 0015 is additive only: it creates three tables, their grants and policies, and
  its only `ALTER TABLE` lines turn on row-level security for those new tables. Nothing in
  steps 13 or 14 changes.

## Security

- No tool or events method takes a company or user id: both come from the verified token,
  and membership is re-read from D1 on every request, every stream round, every publish and
  every delivery.
- Events are written under forced row-level security, each company in its own sequence and
  (for enterprise) its own database. One company's cursor or event id can't reach another's.
- Webhook URLs are checked against server-side request forgery at subscribe and again before
  every send, with no redirects followed; secrets stay in the subscriber's Durable Object and
  never appear in a result or log.
- Payloads hold no personal data, and the customer name is described to the model as data,
  never instructions.

## Known limits

- **Shared Neon branch.** Step 15 uses step 13's Neon branch (`step-13`) and its two
  Hyperdrive configs, as step 14 does, because both are at the free plans' limits. Migration
  0015 only adds tables, so steps 13 and 14 keep working.
- Events are kept 7 days; a cursor older than that gets `truncated: true`.
- Webhook delivery can't be tested by hand without a receiver that answers the challenge,
  and ChatGPT did not subscribe in live testing, so webhook delivery is proved only by
  `test/events/`.
- `compatibility_date` stays 2026-12-04, the newest the pinned Wrangler supports.

## Live testing

Tested on the deployed server, 2026-12-10. Neither client subscribed to Events (see Client
support), so both used `list_recent_events`.

- **Claude, user A, Chenab (shared tier):**
  - At first there were no events (`claude-events-empty.png`).
  - Order `MCP-4Q75F3NV` (PKR 3,700) gave `order.created` (`claude.png`), and `get_order`
    showed it (`claude-event-to-order.png`).
  - With the target set to PKR 4,200, order `MCP-N37KS76J` (PKR 9,250) took December to
    PKR 12,950 and `sales.threshold_reached` fired (`claude-threshold.png`).
  - Order `MCP-VUAMZHAY` (PKR 1,850) gave only `order.created`, no second threshold event
    (`claude-threshold-once.png`).
  - Then report `RPT-5WWW2KKX` was made and published (`claude-event-to-report.png`,
    `claude-event-to-report-1.1.png`, `claude-event-to-report-1.2.png`). Its total,
    PKR 2,096,220 from 129 orders, includes the 3 new orders.
- **ChatGPT, user B, Potohar (enterprise tier on `DEDICATED_DB_1`):**
  - Orders `MCP-7FA5KCD9` (PKR 5,300), `MCP-77UYEBR9` (PKR 13,250) and `MCP-7J7AZRZN`
    (PKR 2,650), with the target at PKR 5,800.
  - `sales.threshold_reached` fired once, at PKR 18,550 (`chatgpt.png`, `chatgpt-1.png`,
    `chatgpt-threshold.png`, `chatgpt-threshold-once.png`).
  - The orders table widget (`chatgpt-event-to-widget.png`).
- **Isolation:** in ChatGPT as B, `list_recent_events` for 7 days returned only B's 4 events,
  and none of A's refs `MCP-4Q75F3NV`, `MCP-N37KS76J` or `MCP-VUAMZHAY`
  (`chatgpt-cross-tenant.png`). Both companies have the same demo customer names, so the
  check used order refs.

## Project defence

Video: https://drive.google.com/file/d/1_8hopjgL81l_y_JJ8VRzxp_QHZj116Ps/view?usp=sharing

## Reflection

- **What I learned:** the transactional outbox, where the order and its event are written in one transaction and sent later through a queue, so a rolled-back order never announces anything and a slow client never slows create_order. And a unique event id plus a once-per-month key make a duplicate delivery or a repeated alert harmless.
- **What was hard and how I got past it:** the client matrix says ChatGPT supports Events by webhook, but in practice it had no way to subscribe, so I couldn't see a pushed event live. I checked the server logs with wrangler tail to be sure, relied on the automated tests for webhook delivery, and used list_recent_events as the fallback in both clients. Sharing the step-13 Neon branch also meant migration 0015 could only add tables.
- **What I will learn next on my own:** how to test a real webhook subscriber safely without outside sites, and how to harden the server in step 16 (threat model, least privilege, confirmations and audit).
