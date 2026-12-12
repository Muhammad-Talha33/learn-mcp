-- 0002: Stockroom Inventory's business tables, normalized to 3NF.
--
-- Every table carries org_id, and org_id is the first column of every primary
-- key, unique key and foreign key, so a row can only ever point at a row of
-- the same company (a purchase order can't name another company's supplier
-- even by a guessed id), and every index starts with the company.
--
--   suppliers               who the company buys from
--   products                what it stocks, with its reorder rule and preferred supplier
--   stock_levels            units on hand now, one row per product (see below)
--   stock_movements         every change to stock: receive, sale or adjust (a count is an adjust)
--   purchase_orders         one order to one supplier, and where it is in its life
--   purchase_order_lines    what a purchase order asks for; its total is computed, never stored
--   purchase_order_history  what happened to a purchase order, reminders included
--   company_settings        the approval threshold (cached in Workers KV)
--   audit_log               who called which write tool, and the result
--
-- One deliberate non-3NF choice: stock_levels.on_hand could be computed as
-- the sum of a product's movements. It is kept as a row because every stock
-- question reads it, and it is changed only in the same transaction as the
-- movement that changes it (src/inventory.ts), so the two can't disagree. The
-- tests check sum(movements) = on_hand for every product.
--
-- Row-level security is forced on every table: USING and WITH CHECK compare
-- org_id with the company set for this transaction by set_config(..., true)
-- (src/db.ts). With no company set, current_setting returns NULL, and
-- org_id = NULL is never true, so a query with no company sees nothing and
-- can write nothing: it fails closed.
--
-- The connector role gets only what the tools need. History tables
-- (stock_movements, purchase_order_history, audit_log) are append-only for it:
-- INSERT and SELECT, never UPDATE or DELETE. Nothing is ever deleted by the
-- server: products and suppliers are archived, purchase orders cancelled.
-- Nobody keeps TRUNCATE, which row-level security doesn't cover.

CREATE TABLE suppliers (
  org_id          text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  supplier_id     bigint GENERATED ALWAYS AS IDENTITY,
  name            text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  email           text CHECK (email IS NULL OR (length(email) <= 254 AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')),
  phone           text CHECK (phone IS NULL OR length(phone) <= 40),
  lead_time_days  integer NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms   text CHECK (payment_terms IS NULL OR length(payment_terms) <= 200),
  -- Free text people write. Shown to the model as data only (src/guard.ts).
  notes           text CHECK (notes IS NULL OR length(notes) <= 1000),
  archived_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
-- Two suppliers of one company can't share a name, whatever its case.
CREATE UNIQUE INDEX suppliers_org_name_key ON suppliers (org_id, lower(name));

CREATE TABLE products (
  org_id                 text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  product_id             bigint GENERATED ALWAYS AS IDENTITY,
  sku                    text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$'),
  name                   text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  -- What one unit is: "carton of 12", "bag", "piece". Stock is whole units.
  unit                   text NOT NULL DEFAULT 'piece' CHECK (length(trim(unit)) BETWEEN 1 AND 40),
  reorder_point          integer NOT NULL DEFAULT 0 CHECK (reorder_point BETWEEN 0 AND 1000000),
  reorder_qty            integer NOT NULL DEFAULT 1 CHECK (reorder_qty BETWEEN 1 AND 1000000),
  -- PKR per unit, what the company usually pays. A purchase order line keeps
  -- its own copy, because a price agreed on an order must not change later.
  unit_cost              numeric(12, 2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  preferred_supplier_id  bigint,
  archived_at            timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  -- MATCH SIMPLE: no preferred supplier (NULL) is allowed; any supplier named
  -- must be one of the same company's.
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX products_org_supplier_idx ON products (org_id, preferred_supplier_id);

CREATE TABLE stock_levels (
  org_id      text NOT NULL,
  product_id  bigint NOT NULL,
  on_hand     integer NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE purchase_orders (
  org_id         text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 128),
  po_id          bigint GENERATED ALWAYS AS IDENTITY,
  -- What people and tools call it: PO- and 8 letters or digits. Chosen when
  -- the draft starts, so a retried submit finds the order it already saved.
  po_ref         text NOT NULL CHECK (po_ref ~ '^PO-[A-Z0-9]{8}$'),
  supplier_id    bigint NOT NULL,
  status         text NOT NULL CHECK (status IN ('pending_approval', 'approved', 'rejected', 'sent', 'overdue', 'received', 'cancelled')),
  notes          text CHECK (notes IS NULL OR length(notes) <= 1000),
  requested_by   text NOT NULL,
  approved_by    text,
  approved_at    timestamptz,
  -- An admin approved an order they requested themselves (allowed for admins only, and audited).
  self_approved  boolean NOT NULL DEFAULT false,
  sent_at        timestamptz,
  expected_at    date,
  received_at    timestamptz,
  received_by    text,
  closed_reason  text CHECK (closed_reason IS NULL OR length(closed_reason) <= 300),
  -- The approval Workflow instance that follows this order (src/po-workflow.ts).
  workflow_id    text CHECK (workflow_id IS NULL OR workflow_id ~ '^po-[a-z0-9-]{1,80}$'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_ref),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  CHECK (status NOT IN ('approved', 'sent', 'overdue', 'received') OR approved_by IS NOT NULL),
  CHECK (status NOT IN ('sent', 'overdue', 'received') OR sent_at IS NOT NULL),
  CHECK (status <> 'received' OR received_at IS NOT NULL)
);
CREATE INDEX purchase_orders_org_status_idx ON purchase_orders (org_id, status, created_at DESC);

CREATE TABLE purchase_order_lines (
  org_id      text NOT NULL,
  po_line_id  bigint GENERATED ALWAYS AS IDENTITY,
  po_id       bigint NOT NULL,
  product_id  bigint NOT NULL,
  qty         integer NOT NULL CHECK (qty BETWEEN 1 AND 100000),
  unit_cost   numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_line_id),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id       text NOT NULL,
  movement_id  bigint GENERATED ALWAYS AS IDENTITY,
  product_id   bigint NOT NULL,
  qty_delta    integer NOT NULL CHECK (qty_delta BETWEEN -1000000 AND 1000000),
  -- A stock count records the difference it found as an adjust with the
  -- reason "count" (the client's answer in the step 21 interview).
  kind         text NOT NULL CHECK (kind IN ('receive', 'sale', 'adjust')),
  reason       text CHECK (reason IS NULL OR length(reason) <= 200),
  po_id        bigint,
  po_line_id   bigint,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, po_line_id) REFERENCES purchase_order_lines (org_id, po_line_id),
  -- Receipts add, sales take away, adjustments change something.
  CHECK (kind <> 'receive' OR qty_delta > 0),
  CHECK (kind <> 'sale' OR qty_delta < 0),
  CHECK (kind <> 'adjust' OR qty_delta <> 0),
  CHECK (po_line_id IS NULL OR (kind = 'receive' AND po_id IS NOT NULL))
);
CREATE INDEX stock_movements_org_product_idx ON stock_movements (org_id, product_id, created_at DESC);
-- A purchase order line is received at most once: a retried receipt (a
-- repeated tool call, a retried step) finds the row already there.
CREATE UNIQUE INDEX stock_movements_po_line_key ON stock_movements (org_id, po_line_id) WHERE po_line_id IS NOT NULL;

CREATE TABLE purchase_order_history (
  org_id      text NOT NULL,
  history_id  bigint GENERATED ALWAYS AS IDENTITY,
  po_id       bigint NOT NULL,
  -- user:<id>, or service:po-workflow for what the approval Workflow does on a timer.
  actor       text NOT NULL CHECK (actor ~ '^(user|service):[A-Za-z0-9_.-]{1,128}$'),
  event       text NOT NULL CHECK (event IN ('created', 'auto_approved', 'approved', 'self_approved', 'rejected', 'sent', 'reminder', 'overdue', 'received', 'cancelled', 'expired')),
  note        text CHECK (note IS NULL OR length(note) <= 300),
  at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, history_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id)
);
CREATE INDEX purchase_order_history_org_po_idx ON purchase_order_history (org_id, po_id, at);

CREATE TABLE company_settings (
  org_id              text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 128),
  -- Stockroom Inventory works in PKR only (a known limit in NOTES.md).
  currency            char(3) NOT NULL DEFAULT 'PKR' CHECK (currency = 'PKR'),
  -- A purchase order worth at least this much waits for a manager's approval;
  -- below it, it is approved at once.
  approval_threshold  numeric(14, 2) NOT NULL DEFAULT 50000 CHECK (approval_threshold >= 0),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  updated_by          text NOT NULL
);

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      text NOT NULL,
  actor_type  text NOT NULL CHECK (actor_type IN ('user', 'service')),
  actor_id    text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 200),
  client_id   text CHECK (client_id IS NULL OR length(client_id) <= 500),
  action      text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.:-]{0,79}$'),
  outcome     text NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'needs_confirmation')),
  request_id  text CHECK (request_id IS NULL OR length(request_id) <= 100),
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_org_at_idx ON audit_log (org_id, at DESC);

-- What the connector may do.
GRANT SELECT, INSERT, UPDATE ON suppliers, products, stock_levels, purchase_orders, company_settings TO stockroom_app;
GRANT SELECT, INSERT ON purchase_order_lines, stock_movements, purchase_order_history, audit_log TO stockroom_app;

-- What nobody may do: delete through the connector, or TRUNCATE at all.
REVOKE DELETE ON suppliers, products, stock_levels, purchase_orders, purchase_order_lines, stock_movements,
  purchase_order_history, company_settings, audit_log FROM PUBLIC, stockroom_app;
REVOKE UPDATE ON purchase_order_lines, stock_movements, purchase_order_history, audit_log FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON suppliers, products, stock_levels, purchase_orders, purchase_order_lines, stock_movements,
  purchase_order_history, company_settings, audit_log FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security on every table, for every role (PUBLIC), forced so the
-- owner gets it too.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'stock_levels', 'purchase_orders', 'purchase_order_lines',
                           'stock_movements', 'purchase_order_history', 'company_settings', 'audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;
