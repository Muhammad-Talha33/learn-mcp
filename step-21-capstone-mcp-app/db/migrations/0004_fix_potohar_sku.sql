-- 0004: fix the Potohar sample. Its 2.5 mm cable had the SKU POT-CABLE-2.5,
-- but a SKU may hold only capital letters, digits and hyphens (the CHECK on
-- products.sku in 0002 and the Sku schema in src/schemas.ts), so seeding the
-- Potohar sample failed. 0003 has already run, and an applied migration is
-- never edited (its checksum is recorded), so this rewrites the function in
-- place with the one SKU changed: POT-CABLE-2P5. CREATE OR REPLACE keeps the
-- function's grants (EXECUTE stays taken away from everyone but the owner).

DO $$
DECLARE
  old_def text := pg_get_functiondef('seed_sample_inventory(text, text)'::regprocedure);
  new_def text := replace(old_def, '''POT-CABLE-2.5''', '''POT-CABLE-2P5''');
BEGIN
  IF new_def = old_def THEN
    RAISE EXCEPTION '0004: POT-CABLE-2.5 not found in seed_sample_inventory';
  END IF;
  EXECUTE new_def;
END;
$$;
