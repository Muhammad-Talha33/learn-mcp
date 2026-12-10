-- 0015: business events, in every tenant database (step 15).
--
-- Step 15 lets the server tell clients when something happens, through the
-- MCP Events extension (io.modelcontextprotocol/events). Two events:
-- order.created and sales.threshold_reached. Three tables:
--
--   event_outbox       the transactional outbox. An event is written here in
--                      the SAME transaction as the change that caused it (the
--                      order, its lines), so an order that rolls back never
--                      announces itself, and an order that commits always has
--                      its event, even if the queue send after the commit
--                      fails. Polling clients (events/poll, list_recent_events)
--                      read this table directly; push streams read it too;
--                      webhooks get it through the events queue, which marks
--                      each row published once it is handed on.
--   event_counters     one row per company: the last sequence number given
--                      out. Each event takes the next number in the same
--                      transaction, and the row lock is held until COMMIT, so
--                      a company's events become visible in number order and a
--                      reader that has seen number N never misses an N-1 that
--                      commits later. Per company, not one global sequence, so
--                      the gaps in a company's numbers say nothing about how
--                      busy another company is.
--   event_subscribers  who in the company has at least one webhook
--                      subscription: just (company, user). The subscriptions
--                      themselves (URL, secret, expiry) live in each user's
--                      UserState Durable Object (step 11); this index is how
--                      the publisher finds them for a company-wide event.
--
-- Additive only: steps 13 and 14 use this same Neon branch, and nothing they
-- read or write changes.
--
-- Business data, so the usual rules: org_id in every key, row-level security
-- forced with USING and WITH CHECK on the company set for the transaction,
-- and only the grants the server needs. No TRUNCATE for anyone.

CREATE TABLE event_counters (
  org_id   text PRIMARY KEY,
  last_seq bigint NOT NULL CHECK (last_seq >= 1)
);

CREATE TABLE event_outbox (
  org_id       text NOT NULL,
  -- The company's own sequence number: the cursor clients resume from.
  seq          bigint NOT NULL CHECK (seq >= 1),
  -- What clients deduplicate on: unique and never reused.
  event_id     text NOT NULL CHECK (event_id ~ '^evt_[a-z0-9]{24}$'),
  name         text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- The payload. Small by design: ids and totals, never a customer's email,
  -- address or anything else personal (the tools return that, with checks).
  data         jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2048),
  -- For events that must happen once only, such as "this month's target was
  -- reached": a second insert with the same key does nothing.
  dedupe_key   text CHECK (length(dedupe_key) <= 100),
  -- When the events queue's publisher handed the event on to webhook
  -- subscribers; null until then.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, dedupe_key)
);

-- The publisher looks for a company's unpublished events, oldest first.
CREATE INDEX event_outbox_unpublished_idx ON event_outbox (org_id, seq) WHERE published_at IS NULL;

CREATE TABLE event_subscribers (
  org_id     text NOT NULL,
  user_id    text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, user_id)
);

-- The connector role: counters are read and moved on; outbox rows are written,
-- read, marked published and, after the 7-day retention, deleted; index rows
-- come and go with subscriptions.
GRANT SELECT, INSERT, UPDATE ON event_counters TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_outbox TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscribers TO stockroom_app;
REVOKE TRUNCATE ON event_counters, event_outbox, event_subscribers FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE event_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_counters
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscribers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_subscribers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
