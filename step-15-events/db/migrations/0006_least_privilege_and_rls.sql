-- 0006: a least-privilege role for the Worker, and row-level security.
--
-- Two roles from now on:
--   - the owner (neondb_owner, the role in .env): owns the tables and runs
--     migrations and seeds. Never used by the Worker.
--   - stockroom_app, the connector role: the only role Hyperdrive logs in as.
--     It can read and write business rows, and nothing else: it can't change
--     the schema, can't TRUNCATE, can't call our functions, and has no
--     BYPASSRLS, so every row-level security policy applies to it.
--
-- The role is created here, in SQL, not in the Neon console or API. A role
-- made there joins neon_superuser and gets BYPASSRLS, which skips every policy.
-- Its password is set outside migrations (npm run neon:connector:*), so no
-- password is ever committed.
--
-- Book lessons 19.8 (row-level security), 19.9 (one company per transaction)
-- and 19.10 (what row-level security doesn't cover).

-- Roles belong to the whole Neon branch, not to one database, and each test
-- run makes a new database on the same branch, so only create it once.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT
      CONNECTION LIMIT 100;
  END IF;
END
$$;

-- What the connector may do: use the schemas, read and write the five
-- business tables, and read the imported spreadsheet. Identity columns need
-- no grant on their sequences.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, customers, products, orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- What nobody may do.
--   - Create objects in our schemas (PostgreSQL 15+ already denies PUBLIC this
--     in public; staging is ours, and only its owner may).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
--   - TRUNCATE: row-level security doesn't apply to it, so one TRUNCATE would
--     empty every company's rows at once. Not even the owner keeps it.
REVOKE TRUNCATE ON categories, customers, products, orders, order_items, staging.flat_sales
  FROM PUBLIC, stockroom_app, CURRENT_USER;
--   - Call our functions. copy_demo_sales reads one company and writes another,
--     so only the owner's seed script may run it. Functions are executable by
--     PUBLIC by default, including any added later, so take that away too.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Row-level security on every business table.
--   ENABLE turns the policies on. FORCE applies them to the table's owner too,
--   so no role we connect as skips them by accident.
--   One policy for all roles (PUBLIC), not only the connector: a policy only
--   for stockroom_app would leave the owner seeing nothing at all under FORCE.
--   USING decides which rows a query can see, update or delete; WITH CHECK
--   decides which rows it may write. Both compare org_id with the company set
--   for this transaction.
--   current_setting('app.tenant_id', true) is NULL (or '' later in a session)
--   when no company is set, and org_id = NULL is never true, so a query with
--   no company sees nothing and can write nothing: it fails closed.
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- copy_demo_sales, rewritten for row-level security. Under FORCE, one
-- transaction sees one company at a time, so the copy can no longer read the
-- demo company and write the target in the same statement. Instead it:
--   1. sets the target company and checks it has no sales yet;
--   2. sets the demo company and copies its rows into temporary tables,
--      keyed by natural keys (names, emails, order references), not ids;
--   3. sets the target company again and inserts from the temporary tables.
-- It leaves the target company set for the rest of the caller's transaction.
-- It is SECURITY INVOKER (the default): it runs with the caller's rights and
-- under the same policies. Only the owner may execute it (see above).
CREATE OR REPLACE FUNCTION copy_demo_sales(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  copied integer;
BEGIN
  IF target_org IS NULL OR length(trim(target_org)) = 0 THEN
    RAISE EXCEPTION 'copy_demo_sales needs a company id';
  END IF;
  IF target_org = 'demo-stockroom' THEN
    RAISE EXCEPTION 'copy_demo_sales copies from the demo company, not into it';
  END IF;

  -- 1. Already seeded? Then do nothing, so running the seed twice is safe.
  PERFORM set_config('app.tenant_id', target_org, true);
  IF EXISTS (SELECT 1 FROM orders WHERE org_id = target_org)
     OR EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  -- 2. Read the demo company, as the demo company.
  PERFORM set_config('app.tenant_id', 'demo-stockroom', true);
  DROP TABLE IF EXISTS pg_temp.demo_flat, pg_temp.demo_categories, pg_temp.demo_customers,
    pg_temp.demo_products, pg_temp.demo_orders, pg_temp.demo_items;

  CREATE TEMP TABLE demo_flat ON COMMIT DROP AS
  SELECT row_id, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, category_tax_rate, unit_price, quantity
  FROM staging.flat_sales WHERE org_id = 'demo-stockroom';

  CREATE TEMP TABLE demo_categories ON COMMIT DROP AS
  SELECT name, tax_rate FROM categories WHERE org_id = 'demo-stockroom';

  CREATE TEMP TABLE demo_customers ON COMMIT DROP AS
  SELECT name, email, city FROM customers WHERE org_id = 'demo-stockroom';

  CREATE TEMP TABLE demo_products ON COMMIT DROP AS
  SELECT p.name, c.name AS category, p.list_price
  FROM products AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = 'demo-stockroom';

  CREATE TEMP TABLE demo_orders ON COMMIT DROP AS
  SELECT o.order_ref, cu.email AS customer_email, o.order_date
  FROM orders AS o
  JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  WHERE o.org_id = 'demo-stockroom';

  CREATE TEMP TABLE demo_items ON COMMIT DROP AS
  SELECT o.order_ref, p.name AS product, i.quantity, i.unit_price
  FROM order_items AS i
  JOIN orders AS o ON o.org_id = i.org_id AND o.order_id = i.order_id
  JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE i.org_id = 'demo-stockroom';

  -- 3. Write the target company, as the target company. Parents before children.
  PERFORM set_config('app.tenant_id', target_org, true);

  INSERT INTO staging.flat_sales
    (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
     product_name, category, category_tax_rate, unit_price, quantity)
  SELECT target_org, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, category_tax_rate, unit_price, quantity
  FROM demo_flat ORDER BY row_id;

  INSERT INTO categories (org_id, name, tax_rate)
  SELECT target_org, name, tax_rate FROM demo_categories;

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM demo_customers;

  INSERT INTO products (org_id, category_id, name, list_price)
  SELECT target_org, c.category_id, d.name, d.list_price
  FROM demo_products AS d
  JOIN categories AS c ON c.org_id = target_org AND c.name = d.category;

  INSERT INTO orders (org_id, order_ref, customer_id, order_date)
  SELECT target_org, d.order_ref, cu.customer_id, d.order_date
  FROM demo_orders AS d
  JOIN customers AS cu ON cu.org_id = target_org AND cu.email = d.customer_email;

  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, o.order_id, p.product_id, d.quantity, d.unit_price
  FROM demo_items AS d
  JOIN orders AS o ON o.org_id = target_org AND o.order_ref = d.order_ref
  JOIN products AS p ON p.org_id = target_org AND p.name = d.product;

  SELECT count(*) INTO copied FROM orders WHERE org_id = target_org;
  RETURN copied;
END;
$$;

-- CREATE OR REPLACE keeps the function's grants, but say it again for clarity.
REVOKE EXECUTE ON FUNCTION copy_demo_sales(text) FROM PUBLIC;
