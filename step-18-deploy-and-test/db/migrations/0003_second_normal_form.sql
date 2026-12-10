-- 0003: second normal form (2NF).
--
-- The rule: in a table with a composite key, every non-key column depends on
-- the whole key, not on part of it.
--
-- What breaks it in staging.order_lines_1nf, whose key is
-- (org_id, order_ref, product_name):
--   - order_date, customer_name, customer_email and customer_city depend on
--     the order alone (org_id, order_ref), not on which product the line is.
--     So an order with three lines stores its date and customer three times.
--   - category and category_tax_rate depend on the product alone
--     (org_id, product_name), so they repeat on every sale of that product.
--   - Only quantity and unit_price depend on the whole key: how many of this
--     product, at what price, on this order.
--
-- The fix: one table per thing the columns describe. Orders get one row each,
-- products one row each, and the order lines keep only what depends on both.
--
-- unit_price stays on the order line. It looks like a product fact, but it is
-- the price this sale was made at, which can differ from today's catalog price
-- (Basmati Rice went from 2450 to 2650 in July). The product gets its own
-- list_price: the price of its most recent sale.
--
-- An order's details are the same on all of its lines, so DISTINCT ON picks
-- any one line per order. For products, it picks the most recent sale.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_ref)
  org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf
ORDER BY org_id, order_ref;

CREATE TABLE staging.products_2nf (
  org_id            text NOT NULL,
  product_name      text NOT NULL,
  category          text NOT NULL,
  category_tax_rate numeric(4, 3) NOT NULL,
  list_price        numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

INSERT INTO staging.products_2nf (org_id, product_name, category, category_tax_rate, list_price)
SELECT DISTINCT ON (org_id, product_name)
  org_id, product_name, category, category_tax_rate, unit_price
FROM staging.order_lines_1nf
ORDER BY org_id, product_name, order_date DESC, order_ref DESC;

CREATE TABLE staging.order_lines_2nf (
  org_id       text NOT NULL,
  order_ref    text NOT NULL,
  product_name text NOT NULL,
  quantity     integer NOT NULL,
  unit_price   numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf (org_id, order_ref, product_name, quantity, unit_price)
SELECT org_id, order_ref, product_name, quantity, unit_price
FROM staging.order_lines_1nf;

-- 1NF's table has done its job; everything in it now lives in the three above.
DROP TABLE staging.order_lines_1nf;
