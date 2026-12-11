-- 0014: year-end reports as MCP tasks, in every tenant database (step 14).
--
-- Step 14 exposes the step 13 report Workflow through the Tasks extension
-- (io.modelcontextprotocol/tasks). A task needs a few things the report row
-- didn't have:
--
--   period_start, period_end  the first and last month the report covers, so
--                  a report can span more than one calendar year (up to 24
--                  months). Null on rows written before this migration, which
--                  cover their whole `year`. `year` stays: it is the year of
--                  the last month, and step 13's tools still read it.
--   order_lines    how many order lines the period has, counted by the
--                  Workflow's first step. The confirmation form states it, and
--                  progress ("page 2 of 5") is worked out from it.
--   updated_at     when the row last changed: a task's lastUpdatedAt.
--   two statuses   awaiting_confirmation (a report of more than 12 months
--                  waits for the user to confirm it: the task's
--                  input_required) and cancelled (the user cancelled it, said
--                  no, or was removed from the company while it waited).
--
-- Additive only, because step 13's deployed server uses this same branch:
-- new columns are nullable or have a default, and the status check is
-- widened, keeping every status step 13 writes. Step 13's code never writes
-- the new values, and no existing row breaks the new constraints.

ALTER TABLE sales_reports
  ADD COLUMN period_start date CHECK (period_start = date_trunc('month', period_start)::date),
  ADD COLUMN period_end   date CHECK (period_end = date_trunc('month', period_end)::date),
  ADD COLUMN order_lines  integer CHECK (order_lines >= 0),
  ADD COLUMN updated_at   timestamptz NOT NULL DEFAULT now();

-- Both ends or neither, in order, at most 24 months, ending in `year`.
ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_period_check CHECK (
    (period_start IS NULL AND period_end IS NULL)
    OR (
      period_start <= period_end
      AND period_end < (period_start + interval '24 months')
      AND extract(year FROM period_end) = year
    )
  );

-- The status check from 0013 (Postgres named it sales_reports_status_check),
-- widened with the two new statuses.
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (
    status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')
  );

-- Grants and row-level security are unchanged: SELECT, INSERT and UPDATE on
-- the whole table already cover the new columns, and the tenant_isolation
-- policy from 0013 applies to every row.
