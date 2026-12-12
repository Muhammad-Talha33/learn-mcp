-- 0003: sample data for a new company, so a demo has something to show.
--
--   SELECT seed_sample_inventory('<orgId>', 'chenab');   a grocery distributor in Multan
--   SELECT seed_sample_inventory('<orgId>', 'potohar');  an electrical retailer in Rawalpindi
--
-- npm run neon:seed:* calls it for a signed-up company, and the tests call it
-- for theirs. It fills one company only: it sets that company for the
-- transaction first, so row-level security keeps every row it writes inside
-- that company. Running it again for a company that already has products
-- does nothing.
--
-- What it writes: three suppliers, eight products (some below their reorder
-- point), 45 days of stock movements (an opening count, then sales and
-- receipts), and a few purchase orders in different states with their
-- history. on_hand is computed at the end as the sum of each product's
-- movements, exactly as the tools keep it.
--
-- The sample people are not real users: requests are by "sample-staff" and
-- approvals by "sample-manager". Only the owner may run this (migration 0001
-- takes EXECUTE away from everyone else); it is SECURITY INVOKER, so it runs
-- with the caller's rights and under the same policies.

CREATE FUNCTION seed_sample_inventory(target_org text, sample text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  created integer;
BEGIN
  IF target_org IS NULL OR target_org !~ '^[A-Za-z0-9_.-]{1,128}$' THEN
    RAISE EXCEPTION 'seed_sample_inventory needs a company id';
  END IF;
  IF sample NOT IN ('chenab', 'potohar') THEN
    RAISE EXCEPTION 'seed_sample_inventory: sample must be chenab or potohar';
  END IF;

  PERFORM set_config('app.tenant_id', target_org, true);
  IF EXISTS (SELECT 1 FROM products WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  DROP TABLE IF EXISTS pg_temp.seed_suppliers, pg_temp.seed_products, pg_temp.seed_pos, pg_temp.seed_po_lines;

  IF sample = 'chenab' THEN
    CREATE TEMP TABLE seed_suppliers (name, email, phone, lead_time_days, payment_terms, notes) ON COMMIT DROP AS VALUES
      ('Indus Foods Wholesale', 'orders@indusfoods.example', '+92 61 450 0100', 5, 'Net 30', 'Delivers Tuesdays and Fridays.'::text),
      ('Ravi Edible Oils', 'sales@ravioils.example', '+92 61 450 0200', 7, 'Net 15', 'Minimum order 20 tins.'),
      ('Punjab Packaging Co', 'hello@punjabpack.example', '+92 42 350 0300', 10, '50% advance', NULL);

    CREATE TEMP TABLE seed_products (sku, name, unit, reorder_point, reorder_qty, unit_cost, supplier, opening, sold) ON COMMIT DROP AS VALUES
      ('CHN-RICE-5KG', 'Basmati Rice 5kg', 'bag', 40, 100, 1850.00, 'Indus Foods Wholesale', 100, 80),
      ('CHN-ATTA-10KG', 'Chakki Atta 10kg', 'bag', 60, 150, 1450.00, 'Indus Foods Wholesale', 150, 115),
      ('CHN-SUGAR-1KG', 'Sugar 1kg', 'packet', 100, 300, 145.00, 'Indus Foods Wholesale', 400, 140),
      ('CHN-TEA-950G', 'Black Tea 950g', 'pack', 25, 60, 1650.00, 'Indus Foods Wholesale', 100, 30),
      ('CHN-DAL-1KG', 'Daal Chana 1kg', 'packet', 40, 100, 330.00, 'Indus Foods Wholesale', 150, 60),
      ('CHN-OIL-5L', 'Cooking Oil 5L', 'tin', 30, 60, 2950.00, 'Ravi Edible Oils', 90, 78),
      ('CHN-GHEE-1KG', 'Banaspati Ghee 1kg', 'pack', 50, 120, 520.00, 'Ravi Edible Oils', 120, 72),
      ('CHN-CARTON-L', 'Shipping Carton Large', 'piece', 200, 500, 65.00, 'Punjab Packaging Co', 500, 350);

    CREATE TEMP TABLE seed_pos (po_ref, supplier, status, auto, created_days_ago, sent_days_ago, expected_in_days, received_days_ago, notes) ON COMMIT DROP AS VALUES
      ('PO-CHNA0001', 'Indus Foods Wholesale', 'received', false, 20, 18::integer, -13::integer, 12::integer, 'Monthly rice order.'::text),
      ('PO-CHNA0002', 'Ravi Edible Oils', 'overdue', false, 12, 11, -4, NULL, 'Oil for the Ramzan rush.'),
      ('PO-CHNA0003', 'Punjab Packaging Co', 'pending_approval', false, 1, NULL, NULL, NULL, 'Cartons for the new wholesale route.'),
      ('PO-CHNA0004', 'Indus Foods Wholesale', 'approved', true, 0, NULL, NULL, NULL, NULL);

    CREATE TEMP TABLE seed_po_lines (po_ref, sku, qty) ON COMMIT DROP AS VALUES
      ('PO-CHNA0001', 'CHN-RICE-5KG', 100),
      ('PO-CHNA0002', 'CHN-OIL-5L', 60),
      ('PO-CHNA0003', 'CHN-CARTON-L', 1000),
      ('PO-CHNA0004', 'CHN-ATTA-10KG', 30);
  ELSE
    CREATE TEMP TABLE seed_suppliers (name, email, phone, lead_time_days, payment_terms, notes) ON COMMIT DROP AS VALUES
      ('Margalla Cables', 'supply@margallacables.example', '+92 51 550 0100', 4, 'Net 30', 'Call before 11 am for next-day delivery.'::text),
      ('Rawal Lighting House', 'orders@rawallighting.example', '+92 51 550 0200', 6, 'Net 15', NULL),
      ('Pothwar Switchgear', 'sales@pothwarswitch.example', '+92 51 550 0300', 12, 'Advance payment', 'Ships from Gujar Khan.');

    CREATE TEMP TABLE seed_products (sku, name, unit, reorder_point, reorder_qty, unit_cost, supplier, opening, sold) ON COMMIT DROP AS VALUES
      ('POT-CABLE-2.5', 'Copper Cable 2.5mm (90m coil)', 'coil', 10, 25, 8900.00, 'Margalla Cables', 30, 24),
      ('POT-CABLE-4', 'Copper Cable 4mm (90m coil)', 'coil', 6, 15, 13800.00, 'Margalla Cables', 5, 6),
      ('POT-LED-12W', 'LED Bulb 12W', 'piece', 150, 400, 240.00, 'Rawal Lighting House', 700, 280),
      ('POT-LED-TUBE', 'LED Tube Light 20W', 'piece', 60, 150, 650.00, 'Rawal Lighting House', 100, 60),
      ('POT-FAN-56', 'Ceiling Fan 56 inch', 'piece', 15, 30, 9800.00, 'Rawal Lighting House', 30, 12),
      ('POT-BRK-32A', 'Circuit Breaker 32A', 'piece', 30, 80, 1150.00, 'Pothwar Switchgear', 60, 29),
      ('POT-SW-1G', 'Wall Switch 1-gang', 'piece', 200, 500, 95.00, 'Pothwar Switchgear', 800, 190),
      ('POT-DB-8W', 'Distribution Board 8-way', 'piece', 8, 20, 4200.00, 'Pothwar Switchgear', 10, 7);

    CREATE TEMP TABLE seed_pos (po_ref, supplier, status, auto, created_days_ago, sent_days_ago, expected_in_days, received_days_ago, notes) ON COMMIT DROP AS VALUES
      ('PO-POTA0001', 'Margalla Cables', 'received', false, 15, 14::integer, -10::integer, 9::integer, NULL::text),
      ('PO-POTA0002', 'Rawal Lighting House', 'sent', false, 4, 3, 3, NULL, 'Tube lights for the Bahria Town site.'),
      ('PO-POTA0003', 'Pothwar Switchgear', 'pending_approval', false, 0, NULL, NULL, NULL, NULL);

    CREATE TEMP TABLE seed_po_lines (po_ref, sku, qty) ON COMMIT DROP AS VALUES
      ('PO-POTA0001', 'POT-CABLE-4', 10),
      ('PO-POTA0002', 'POT-LED-TUBE', 150),
      ('PO-POTA0003', 'POT-DB-8W', 20);
  END IF;

  INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes)
  SELECT target_org, name, email, phone, lead_time_days, payment_terms, notes FROM seed_suppliers;

  INSERT INTO products (org_id, sku, name, unit, reorder_point, reorder_qty, unit_cost, preferred_supplier_id)
  SELECT target_org, p.sku, p.name, p.unit, p.reorder_point, p.reorder_qty, p.unit_cost, s.supplier_id
  FROM seed_products p JOIN suppliers s ON s.org_id = target_org AND s.name = p.supplier
  ORDER BY p.sku;

  -- The opening count, 45 days ago.
  INSERT INTO stock_movements (org_id, product_id, qty_delta, kind, reason, created_by, created_at)
  SELECT target_org, pr.product_id, p.opening, 'adjust', 'Opening stock', 'sample-data', now() - interval '45 days'
  FROM seed_products p JOIN products pr ON pr.org_id = target_org AND pr.sku = p.sku
  WHERE p.opening > 0;

  -- Sales in three lots: 25, 15 and 5 days ago.
  INSERT INTO stock_movements (org_id, product_id, qty_delta, kind, reason, created_by, created_at)
  SELECT target_org, pr.product_id, -lot.qty, 'sale', 'Sales', 'sample-data', now() - make_interval(days => lot.days_ago)
  FROM seed_products p
  JOIN products pr ON pr.org_id = target_org AND pr.sku = p.sku
  CROSS JOIN LATERAL (VALUES (25, p.sold / 3), (15, p.sold / 3), (5, p.sold - 2 * (p.sold / 3))) AS lot(days_ago, qty)
  WHERE lot.qty > 0;

  INSERT INTO purchase_orders (org_id, po_ref, supplier_id, status, notes, requested_by, approved_by, approved_at,
                               sent_at, expected_at, received_at, received_by, created_at, updated_at)
  SELECT target_org, o.po_ref, s.supplier_id, o.status, o.notes, 'sample-staff',
         CASE WHEN o.status = 'pending_approval' THEN NULL WHEN o.auto THEN 'auto' ELSE 'sample-manager' END,
         CASE WHEN o.status = 'pending_approval' THEN NULL
              ELSE now() - make_interval(days => o.created_days_ago) + CASE WHEN o.auto THEN interval '0' ELSE interval '3 hours' END END,
         now() - make_interval(days => o.sent_days_ago),
         current_date + o.expected_in_days,
         now() - make_interval(days => o.received_days_ago),
         CASE WHEN o.received_days_ago IS NULL THEN NULL ELSE 'sample-staff' END,
         now() - make_interval(days => o.created_days_ago),
         now()
  FROM seed_pos o JOIN suppliers s ON s.org_id = target_org AND s.name = o.supplier;

  INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty, unit_cost)
  SELECT target_org, po.po_id, pr.product_id, l.qty, pr.unit_cost
  FROM seed_po_lines l
  JOIN purchase_orders po ON po.org_id = target_org AND po.po_ref = l.po_ref
  JOIN products pr ON pr.org_id = target_org AND pr.sku = l.sku;

  -- Each order's story, in the order it happened.
  INSERT INTO purchase_order_history (org_id, po_id, actor, event, note, at)
  SELECT target_org, po.po_id, h.actor, h.event, h.note, h.at
  FROM seed_pos o
  JOIN purchase_orders po ON po.org_id = target_org AND po.po_ref = o.po_ref
  CROSS JOIN LATERAL (
    SELECT 'user:sample-staff' AS actor, 'created' AS event, NULL::text AS note, po.created_at AS at
    UNION ALL
    SELECT 'service:po-workflow', 'auto_approved', 'Below the approval threshold.', po.approved_at WHERE o.auto
    UNION ALL
    SELECT 'user:sample-manager', 'approved', NULL, po.approved_at WHERE NOT o.auto AND po.approved_at IS NOT NULL
    UNION ALL
    SELECT 'user:sample-manager', 'sent', NULL, po.sent_at WHERE po.sent_at IS NOT NULL
    UNION ALL
    SELECT 'service:po-workflow', 'reminder', 'Delivery is 1 day late. Call the supplier.', (po.expected_at + 1)::timestamptz
    WHERE o.status = 'overdue'
    UNION ALL
    SELECT 'service:po-workflow', 'reminder', 'Delivery is 3 days late. Call the supplier.', (po.expected_at + 3)::timestamptz
    WHERE o.status = 'overdue'
    UNION ALL
    SELECT 'service:po-workflow', 'overdue', 'Marked overdue: 3 days past the expected date.', (po.expected_at + 3)::timestamptz + interval '1 second'
    WHERE o.status = 'overdue'
    UNION ALL
    SELECT 'user:sample-staff', 'received', 'Full delivery.', po.received_at WHERE po.received_at IS NOT NULL
  ) AS h;

  -- Receipts for the orders that arrived, one per line.
  INSERT INTO stock_movements (org_id, product_id, qty_delta, kind, reason, po_id, po_line_id, created_by, created_at)
  SELECT target_org, l.product_id, l.qty, 'receive', 'Received on ' || po.po_ref, po.po_id, l.po_line_id, 'sample-staff', po.received_at
  FROM purchase_orders po
  JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
  WHERE po.org_id = target_org AND po.status = 'received';

  INSERT INTO stock_levels (org_id, product_id, on_hand, updated_at)
  SELECT target_org, pr.product_id, coalesce(sum(m.qty_delta), 0), now()
  FROM products pr LEFT JOIN stock_movements m ON m.org_id = pr.org_id AND m.product_id = pr.product_id
  WHERE pr.org_id = target_org
  GROUP BY pr.product_id;

  INSERT INTO company_settings (org_id, approval_threshold, updated_by)
  VALUES (target_org, 50000, 'sample-data')
  ON CONFLICT (org_id) DO NOTHING;

  SELECT count(*) INTO created FROM products WHERE org_id = target_org;
  RETURN created;
END;
$$;

REVOKE EXECUTE ON FUNCTION seed_sample_inventory(text, text) FROM PUBLIC;
