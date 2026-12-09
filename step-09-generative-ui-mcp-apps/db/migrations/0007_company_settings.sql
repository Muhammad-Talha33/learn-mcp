-- 0007: per-company settings, in every tenant database.
--
-- One row per company, created the first time an admin changes a setting; a
-- company with no row uses the defaults below. Business data, so it follows
-- the same rules as every other business table: org_id in the key, row-level
-- security forced on USING and WITH CHECK, and only the grants the connector
-- needs. The Worker caches each company's row in Workers KV under
-- org:<orgId>:settings and clears that key whenever an admin changes it.
--
-- Book lesson 19.11: each company keeps its own rules as data, not as code.

CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY,
  -- The currency the company reports in. Amounts in this step are recorded in PKR.
  currency                char(3) NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's fiscal year starts (Pakistan's starts in July).
  fiscal_year_start_month smallint NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order worth at least this much (before tax) counts as a large sale.
  sales_threshold         numeric(14, 2) NOT NULL DEFAULT 100000 CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- The user id of the admin who last changed them.
  updated_by              text NOT NULL
);

GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
