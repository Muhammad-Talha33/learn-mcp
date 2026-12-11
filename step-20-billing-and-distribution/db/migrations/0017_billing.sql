-- 0017: billing, in every tenant database (step 20).
--
-- Three tables. Only src/billing.ts reads or writes them (ARCHITECTURE.md
-- rule 12), and only in the SHARED database: a company's plan is Stockroom's
-- record about the company, so it lives in one place for every tier. The
-- migration still runs on every tenant database, like every other one, so
-- all databases keep the same schema; the dedicated copies stay empty.
--
--   company_plans     one row per company that has ever had a plan other than
--                     the default: plan, status, Stripe's customer and
--                     subscription ids, an optional custom monthly limit (set
--                     by the operator script, for live tests), and the time of
--                     the newest Stripe event applied, so an older event that
--                     arrives late is ignored.
--   billing_checkouts every Checkout session the server created: which
--                     company and plan it is for, and who started it. The
--                     webhook finds the company ONLY from this row (never
--                     from metadata Stripe echoes back), then acts in that
--                     company with the step 6 tenant helper.
--   stripe_events     every Stripe event id handled, so a retried delivery is
--                     handled once.
--
-- Additive only: this branch is shared with steps 13 to 19, which don't know
-- these tables and keep working. No existing table changes.
--
-- Row-level security is forced on all three, with the same tenant_isolation
-- policy as every business table. billing_checkouts has ONE more policy, the
-- narrow lookup: it lets a transaction that set app.billing_lookup to a
-- Checkout session id (or the subscription id recorded from that session)
-- read that one row, and only read it. That is how the webhook, which has no
-- company yet, learns which company an event belongs to. Nothing else is
-- visible to it, and no SECURITY DEFINER function is needed.

CREATE TABLE company_plans (
  org_id                 text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 200),
  plan                   text NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id     text CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,200}$'),
  stripe_subscription_id text CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,200}$'),
  -- Overrides the plan's monthly units (operator only, for live tests or a deal).
  custom_monthly_units   integer CHECK (custom_monthly_units IS NULL OR custom_monthly_units BETWEEN 0 AND 10000000),
  -- Stripe's `created` (Unix seconds) of the newest event applied to this row.
  last_event_created     bigint NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing_checkouts (
  session_id      text PRIMARY KEY CHECK (session_id ~ '^cs_(test|live)_[A-Za-z0-9]{1,250}$'),
  org_id          text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 200),
  plan            text NOT NULL CHECK (plan IN ('pro', 'team')),
  started_by      text NOT NULL CHECK (length(started_by) BETWEEN 1 AND 200),
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  -- Recorded from the verified checkout.session.completed event, so later
  -- subscription events find the company through this same row.
  subscription_id text UNIQUE CHECK (subscription_id IS NULL OR subscription_id ~ '^sub_[A-Za-z0-9]{1,200}$')
);

CREATE INDEX billing_checkouts_org_idx ON billing_checkouts (org_id, created_at DESC);

CREATE TABLE stripe_events (
  event_id   text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,200}$'),
  org_id     text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 200),
  type       text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_.]{0,99}$'),
  created    bigint NOT NULL,
  outcome    text NOT NULL CHECK (outcome IN ('applied', 'ignored_older', 'ignored')),
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Plans and checkouts change, events are recorded once; the server deletes
-- nothing here.
GRANT SELECT, INSERT, UPDATE ON company_plans, billing_checkouts TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;
REVOKE DELETE, TRUNCATE ON company_plans, billing_checkouts, stripe_events FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_plans, billing_checkouts, stripe_events FROM CURRENT_USER;

ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_plans
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE billing_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_checkouts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing_checkouts
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- The narrow lookup: read-only, one row, by an id only Stripe and this server know.
CREATE POLICY checkout_lookup ON billing_checkouts FOR SELECT
  USING (
    current_setting('app.billing_lookup', true) <> ''
    AND (session_id = current_setting('app.billing_lookup', true)
         OR subscription_id = current_setting('app.billing_lookup', true))
  );

ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stripe_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
