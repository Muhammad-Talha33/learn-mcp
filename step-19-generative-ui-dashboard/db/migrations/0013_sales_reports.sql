-- 0013: year-end sales reports, in every tenant database (step 13).
--
-- start_sales_report records a report run here, then starts a run of the
-- generate_sales_report Workflow with the same id. The Workflow's steps keep
-- the row up to date (which step it is on), save the finished totals, and
-- publish it once a company admin approves. get_report_status and
-- approve_report read it back.
--
-- One row per run, keyed by (org_id, report_id): the report id is also the
-- Workflow instance id. That key is what makes the Workflow's "save report"
-- and "publish" steps idempotent: a retried step updates the same row to the
-- same values, so a report can never be saved or published twice.
--
-- Status:
--   running            the Workflow is reading and computing
--   awaiting_approval  saved; waiting for a company admin to approve it
--   published          approved and published
--   refused            stopped: the person who started it is no longer a
--                      member, or the approver is no longer an admin
--   expired            nobody approved it in time
--   failed             the run couldn't be started, or a step failed every retry
--
-- Business data, so the same rules as every other business table: org_id in
-- every key, row-level security forced with USING and WITH CHECK on the
-- company set for the transaction, and only the grants the tools need. No
-- DELETE: a report's history stays.

CREATE TABLE sales_reports (
  org_id        text NOT NULL,
  -- A short readable id such as RPT-7KQ2M9XA, made by the server.
  report_id     text NOT NULL CHECK (report_id ~ '^RPT-[A-Z0-9]{8}$'),
  -- The calendar year the report covers.
  year          integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- The user id of the person who started it; re-checked before each write.
  started_by    text NOT NULL,
  status        text NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The Workflow step the run is on (or ended on), for get_report_status.
  current_step  text NOT NULL DEFAULT 'starting' CHECK (length(current_step) <= 100),
  -- Why a refused, expired or failed run stopped; null otherwise.
  stop_reason   text CHECK (length(stop_reason) <= 500),
  -- The finished totals (by month, product and customer), once saved.
  totals        jsonb,
  -- The admin whose approval published it.
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  saved_at      timestamptz,
  finished_at   timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- A report that waits for approval or is published always has its totals.
  CHECK (status NOT IN ('awaiting_approval', 'published') OR totals IS NOT NULL),
  CHECK (status <> 'published' OR approved_by IS NOT NULL)
);

-- get_report_status lists a company's latest runs.
CREATE INDEX sales_reports_created_idx ON sales_reports (org_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
