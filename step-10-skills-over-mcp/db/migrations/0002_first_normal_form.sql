-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, category,
-- category_tax_rate, unit_price and quantity. On a few rows each of these
-- holds a list ("Basmati Rice 5kg; Mustard Oil 1L"), so one row is really
-- several order lines squeezed together. SQL can't sum "2450.00; 690.00" or
-- find every sale of one product without string tricks. Prices and quantities
-- are also stored as text, so nothing stops "twelve" landing in quantity.
--
-- The fix: split every list so each row is one order line with one product,
-- and give each column a real type. unnest() over the five lists together
-- (WITH ORDINALITY keeps them lined up) turns one squeezed row into one row per
-- product; a normal row becomes a list of one and passes through unchanged.
-- The key is (org_id, order_ref, product_name): within a company, an order
-- has at most one line per product.

CREATE TABLE staging.order_lines_1nf (
  org_id            text NOT NULL,
  order_ref         text NOT NULL,
  product_name      text NOT NULL,
  order_date        date NOT NULL,
  customer_name     text NOT NULL,
  customer_email    text NOT NULL,
  customer_city     text NOT NULL,
  category          text NOT NULL,
  category_tax_rate numeric(4, 3) NOT NULL,
  unit_price        numeric(10, 2) NOT NULL,
  quantity          integer NOT NULL,
  PRIMARY KEY (org_id, order_ref, product_name)
);

INSERT INTO staging.order_lines_1nf
  (org_id, order_ref, product_name, order_date, customer_name, customer_email, customer_city,
   category, category_tax_rate, unit_price, quantity)
SELECT
  f.org_id,
  f.order_ref,
  trim(item.product_name),
  f.order_date,
  trim(f.customer_name),
  -- Emails are compared case-insensitively, so store one spelling.
  lower(trim(f.customer_email)),
  trim(f.customer_city),
  trim(item.category),
  trim(item.tax_rate)::numeric(4, 3),
  trim(item.unit_price)::numeric(10, 2),
  trim(item.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.category_tax_rate, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS item(product_name, category, tax_rate, unit_price, quantity);
