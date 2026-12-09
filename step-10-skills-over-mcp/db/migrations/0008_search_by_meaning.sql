-- 0008: search by meaning with pgvector, in every tenant database.
--
-- Each company's sales policies are stored as passages, one rule per row, with
-- the document and line it came from (so every answer can cite it) and an
-- embedding: the 1,024 numbers bge-m3 makes from the rule's text. Questions
-- are embedded with the same model and compared with pgvector's cosine
-- distance operator, <=>. Products get a plain-sentence description and an
-- embedding of it, so they can be found by meaning too.
--
-- Same rules as every other business table: org_id first in every key,
-- row-level security forced with USING and WITH CHECK on the company set for
-- the transaction, only the grants the connector needs, and no TRUNCATE.
-- Embeddings are made outside the database (npm run embed, or the
-- add_policy_document tool through the Worker's AI binding), never here.
--
-- Book lessons 19.13 to 19.16 (search by meaning, citing and abstaining).

-- pgvector. On Neon the owner role may create it; it is per database, so the
-- migrate script enables it in the shared and in every dedicated database.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document a company keeps, such as its discount rules.
CREATE TABLE policy_documents (
  org_id      text NOT NULL,
  -- A short, stable name the company picks, such as 'discounts'. Sending a
  -- document with the same id replaces the previous version.
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- 1 when first stored, one more each time it is replaced.
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- The user id of the admin (or 'npm run embed') that stored this version.
  updated_by  text NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule: the passage a search returns and cites.
CREATE TABLE policy_passages (
  org_id      text NOT NULL,
  document_id text NOT NULL,
  -- The line of the document the rule is on, counted from 1: the citation.
  line        integer NOT NULL CHECK (line >= 1),
  content     text NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  -- bge-m3 makes 1,024 numbers. The column type checks the length on every
  -- write, so a vector from another model can't be stored by mistake.
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the reference, so a passage can't point at
  -- another company's document. Replacing a document deletes its old rules.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Product descriptions, so customers can ask for "something for the fridge".
-- The embedding is null until npm run embed fills it; find_products skips
-- products that have none.
ALTER TABLE products
  ADD COLUMN description text CHECK (description IS NULL OR length(description) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding vector(1024);

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- One plain sentence for each sample product, for every company that has it.
-- Under FORCE, an UPDATE only sees the company set for the transaction, and
-- the owner role may not have BYPASSRLS, so for this one statement the table
-- owner is let past the policies (NO FORCE) and then held to them again. Both
-- happen inside this migration's transaction, so no other session ever sees
-- the table without FORCE.
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
UPDATE products AS p SET description = d.description
FROM (VALUES
  ('Basmati Rice 5kg', 'Long-grain aged basmati rice in a 5 kg bag, for biryani and everyday meals; store dry at room temperature.'),
  ('Whole Wheat Atta 10kg', 'Whole wheat flour (atta) in a 10 kg sack for roti, chapati and paratha; keep dry and sealed.'),
  ('Red Lentils 1kg', 'Split red lentils (masoor dal) in a 1 kg pack that cook quickly into dal and soups; a dry pantry staple.'),
  ('Sunflower Cooking Oil 5L', 'Light sunflower cooking oil in a 5 litre can for frying and everyday cooking.'),
  ('Mustard Oil 1L', 'Pungent mustard oil in a 1 litre bottle for pickles, tadka and traditional cooking.'),
  ('Green Tea 100 bags', 'A box of 100 green tea bags, a light caffeinated drink served hot.'),
  ('Black Tea 900g', 'Strong loose black tea leaves in a 900 g pack for doodh patti and chai.'),
  ('Mango Juice 1L', 'Sweet mango fruit drink in a 1 litre carton; best served chilled once opened.'),
  ('UHT Milk 1L', 'Long-life UHT milk in a 1 litre pack: no fridge needed until opened, then keep it cold and use within three days.'),
  ('Cheddar Cheese 200g', 'A 200 g block of cheddar cheese that must be kept refrigerated between 2 and 8 degrees Celsius.'),
  ('Dishwashing Liquid 1L', 'Lemon dishwashing liquid in a 1 litre bottle that cuts grease on plates and pans.'),
  ('Laundry Powder 2kg', 'Laundry detergent powder in a 2 kg bag for washing clothes by hand or machine.'),
  ('Saffron 1g', 'Premium saffron threads, 1 g, a costly spice for biryani, kheer and desserts; store airtight away from light.')
) AS d(name, description)
WHERE p.name = d.name;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

-- copy_demo_sales (migration 0006), now also copying each product's
-- description. Embeddings are not copied: npm run embed makes them for the
-- new company, so a mistake in one company's vectors stays in that company.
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
  SELECT p.name, c.name AS category, p.list_price, p.description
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

  INSERT INTO products (org_id, category_id, name, list_price, description)
  SELECT target_org, c.category_id, d.name, d.list_price, d.description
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

REVOKE EXECUTE ON FUNCTION copy_demo_sales(text) FROM PUBLIC;
