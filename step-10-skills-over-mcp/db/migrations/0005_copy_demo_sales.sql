-- 0005: a function that copies the demo company's sample data into a real
-- company, so a signed-in user has sales to ask about.
--
-- Run it through the seed script (npm run neon:seed:dev -- <orgId>), which
-- calls SELECT copy_demo_sales($1) with the company id as a parameter. The
-- tests call it the same way.
--
-- New rows get new ids, so the copy matches parents by their natural keys
-- (category name, customer email, product name, order reference), exactly as
-- 0004 did. It refuses to copy into the demo company itself or into a company
-- that already has sales, so running the seed twice changes nothing.

CREATE FUNCTION copy_demo_sales(target_org text) RETURNS integer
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
  IF EXISTS (SELECT 1 FROM orders WHERE org_id = target_org)
     OR EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  INSERT INTO staging.flat_sales
    (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
     product_name, category, category_tax_rate, unit_price, quantity)
  SELECT target_org, order_ref, order_date, customer_name, customer_email, customer_city,
         product_name, category, category_tax_rate, unit_price, quantity
  FROM staging.flat_sales
  WHERE org_id = 'demo-stockroom'
  ORDER BY row_id;

  INSERT INTO categories (org_id, name, tax_rate)
  SELECT target_org, name, tax_rate FROM categories WHERE org_id = 'demo-stockroom';

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM customers WHERE org_id = 'demo-stockroom';

  INSERT INTO products (org_id, category_id, name, list_price)
  SELECT target_org, tc.category_id, p.name, p.list_price
  FROM products AS p
  JOIN categories AS dc ON dc.org_id = p.org_id AND dc.category_id = p.category_id
  JOIN categories AS tc ON tc.org_id = target_org AND tc.name = dc.name
  WHERE p.org_id = 'demo-stockroom';

  INSERT INTO orders (org_id, order_ref, customer_id, order_date)
  SELECT target_org, o.order_ref, tc.customer_id, o.order_date
  FROM orders AS o
  JOIN customers AS dc ON dc.org_id = o.org_id AND dc.customer_id = o.customer_id
  JOIN customers AS tc ON tc.org_id = target_org AND tc.email = dc.email
  WHERE o.org_id = 'demo-stockroom';

  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, t_o.order_id, t_p.product_id, i.quantity, i.unit_price
  FROM order_items AS i
  JOIN orders AS d_o ON d_o.org_id = i.org_id AND d_o.order_id = i.order_id
  JOIN products AS d_p ON d_p.org_id = i.org_id AND d_p.product_id = i.product_id
  JOIN orders AS t_o ON t_o.org_id = target_org AND t_o.order_ref = d_o.order_ref
  JOIN products AS t_p ON t_p.org_id = target_org AND t_p.name = d_p.name
  WHERE i.org_id = 'demo-stockroom';

  SELECT count(*) INTO copied FROM orders WHERE org_id = target_org;
  RETURN copied;
END;
$$;
