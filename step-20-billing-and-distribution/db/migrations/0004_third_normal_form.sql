-- 0004: third normal form (3NF), and the real tables the tools read.
--
-- The rule: no non-key column depends on another non-key column. Every fact
-- depends on the key, the whole key, and nothing but the key.
--
-- What breaks it after 2NF:
--   - staging.orders_2nf (key: org_id, order_ref): customer_name and
--     customer_city depend on customer_email, not on the order. That is why
--     the spreadsheet could say Karachi Foods is in Karachi on one order and
--     Hyderabad on the next.
--   - staging.products_2nf (key: org_id, product_name): category_tax_rate
--     depends on category, not on the product. Change the Dairy tax rate and
--     you'd have to change it on every dairy product.
--
-- The fix: customers and categories become tables of their own, and orders
-- and products point at them by key.
--
-- The design rules every table follows (book lesson 19.7):
--   - Every row belongs to a company: org_id is NOT NULL on every table.
--   - The company is part of every key. Primary keys are (org_id, <id>), and
--     every foreign key includes org_id, so a row can only ever point at a row
--     of the same company. Pointing an order at another company's customer is
--     not just forbidden by the code: the database can't express it.
--   - Ids come from identity columns. Natural keys (email, product name,
--     order reference) stay, as UNIQUE per company.
--   - CHECK constraints keep impossible values out: a quantity of 0, a
--     negative price, a tax rate over 100%, an email without an @.
--
-- The copy we keep on purpose: order_items.unit_price duplicates
-- products.list_price for most lines, which 3NF would call redundant. It is
-- not the same fact: list_price is today's price, unit_price is the price the
-- sale was made at. Without it, raising a price would rewrite last year's
-- revenue. It never changes after the sale, so it can't go out of step.
--
-- Choices made while moving the data:
--   - A customer whose rows disagree gets the city from their most recent
--     order. Karachi Foods' latest order says Karachi, so the Hyderabad slips
--     disappear; Ayesha Traders' latest says Islamabad, where they moved.
--   - A category whose rows disagree would get its most common tax rate.

CREATE TABLE categories (
  org_id      text NOT NULL,
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  tax_rate    numeric(4, 3) NOT NULL CHECK (tax_rate BETWEEN 0 AND 1),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text NOT NULL,
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  email       text NOT NULL CHECK (email = lower(email) AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  city        text NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text NOT NULL,
  product_id  bigint GENERATED ALWAYS AS IDENTITY,
  category_id bigint NOT NULL,
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  list_price  numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text NOT NULL,
  order_id    bigint GENERATED ALWAYS AS IDENTITY,
  order_ref   text NOT NULL CHECK (length(trim(order_ref)) > 0),
  customer_id bigint NOT NULL,
  order_date  date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text NOT NULL,
  order_id   bigint NOT NULL,
  product_id bigint NOT NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  -- The price at the time of sale: the copy kept on purpose (see above).
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  -- Deleting an order takes its lines with it; nothing else cascades.
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Postgres indexes primary keys and UNIQUE columns, but not foreign keys.
-- These cover the joins and date filters the tools run.
CREATE INDEX products_category_idx ON products (org_id, category_id);
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx ON orders (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Move the data, parents before children, matching on the natural keys.

INSERT INTO categories (org_id, name, tax_rate)
SELECT org_id, category, mode() WITHIN GROUP (ORDER BY category_tax_rate)
FROM staging.products_2nf
GROUP BY org_id, category;

INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_ref DESC;

INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name, p.list_price
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.category;

INSERT INTO orders (org_id, order_ref, customer_id, order_date)
SELECT o.org_id, o.order_ref, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN orders AS o ON o.org_id = l.org_id AND o.order_ref = l.order_ref
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;

-- Something the flat spreadsheet could not hold: a product nobody has bought
-- yet (the insert anomaly). In the flat design it could only exist on a sale.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT c.org_id, c.category_id, 'Olive Oil 500ml', 1650.00
FROM categories AS c
WHERE c.org_id = 'demo-stockroom' AND c.name = 'Oils';

-- The 2NF tables have done their job. staging.flat_sales stays, so
-- compare_designs can show what the flat design gets wrong.
DROP TABLE staging.order_lines_2nf;
DROP TABLE staging.orders_2nf;
DROP TABLE staging.products_2nf;
