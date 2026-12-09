-- 0012: bulk order imports, in every tenant database (step 12).
--
-- bulk_import_orders records an import here, then puts its rows on a queue in
-- batches. The queue consumer writes the orders and records the outcome of
-- every row. get_import_status reads both tables back.
--
--   order_imports       one row per import: who started it, how many rows,
--                       and where it stands (in_progress, finished, refused
--                       if the person lost the right to import while it ran,
--                       failed if it couldn't be queued).
--   order_import_rows   one row per CSV row that has been dealt with:
--                       imported (with the order it went into) or failed
--                       (with a reason). Its key, (org_id, import_id,
--                       row_number), is what makes the consumer idempotent:
--                       a message delivered twice finds its rows already
--                       recorded and skips them, and because an order and its
--                       rows' outcomes are written in the same transaction,
--                       there is never an order without its record or the
--                       other way round.
--
-- Business data, so the same rules as every other business table: org_id in
-- every key, row-level security forced with USING and WITH CHECK on the
-- company set for the transaction, and only the grants the tools need. No
-- DELETE: an import's history stays. No UPDATE on the row outcomes: a row is
-- recorded once and never changed.

CREATE TABLE order_imports (
  org_id        text NOT NULL,
  -- A short readable id such as IMP-7KQ2M9XA, made by the server.
  import_id     text NOT NULL CHECK (import_id ~ '^IMP-[A-Z0-9]{8}$'),
  -- The user id of the person who started it; the consumer re-checks that
  -- this person may still import orders before writing each batch.
  started_by    text NOT NULL,
  status        text NOT NULL DEFAULT 'in_progress'
                CHECK (status IN ('in_progress', 'finished', 'refused', 'failed')),
  -- Why a refused or failed import stopped; null otherwise.
  stop_reason   text CHECK (length(stop_reason) <= 500),
  total_rows    integer NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  total_batches integer NOT NULL CHECK (total_batches BETWEEN 1 AND 1000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  PRIMARY KEY (org_id, import_id)
);

-- get_import_status lists a person's latest imports.
CREATE INDEX order_imports_started_by_idx ON order_imports (org_id, started_by, created_at DESC);

CREATE TABLE order_import_rows (
  org_id      text NOT NULL,
  import_id   text NOT NULL,
  -- The CSV line the row starts on; line 1 is the header.
  row_number  integer NOT NULL CHECK (row_number >= 2),
  status      text NOT NULL CHECK (status IN ('imported', 'failed')),
  -- The order_ref from the file, when it had one.
  order_ref   text CHECK (length(order_ref) <= 200),
  -- A short code for grouping failures, and the sentence the user reads.
  reason_code text CHECK (reason_code ~ '^[a-z_]{1,40}$'),
  reason      text CHECK (length(reason) <= 500),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES order_imports (org_id, import_id),
  -- A failed row says why; an imported one doesn't need to.
  CHECK ((status = 'failed') = (reason IS NOT NULL AND reason_code IS NOT NULL))
);

GRANT SELECT, INSERT, UPDATE ON order_imports TO stockroom_app;
GRANT SELECT, INSERT ON order_import_rows TO stockroom_app;
REVOKE TRUNCATE ON order_imports, order_import_rows FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE order_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
