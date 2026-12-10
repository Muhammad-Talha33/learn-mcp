-- 0011: each company's sales playbook, in every tenant database (step 10).
--
-- The server builds the company-playbook skill from this row for the caller's
-- company only (src/playbook.ts). Company admins change it through the
-- update_company_playbook tool. A company with no row has no playbook yet.
--
-- What an admin writes here is data. The server places it, quoted, inside the
-- skill's fixed structure under a heading that says it is data, never as
-- instructions to the model. The tool's schema keeps each entry short, on one
-- line and free of backticks and control characters; the checks below hold
-- the list sizes even if another writer skips the tool.
--
-- Business data, so the same rules as every other business table: org_id is
-- the key, row-level security is forced on USING and WITH CHECK, and the
-- connector role gets only what the tools need (no DELETE: a list is cleared
-- by saving it empty).

CREATE TABLE company_playbook (
  org_id                 text PRIMARY KEY,
  -- The month's revenue target in PKR, before tax; null when none is set.
  monthly_revenue_target numeric(14, 2) CHECK (monthly_revenue_target >= 0),
  -- Short lines, in the admin's words.
  sales_targets          text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sales_targets) <= 5),
  product_terms          text[] NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10),
  sign_off_steps         text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sign_off_steps) <= 8),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  -- The user id of the admin who last changed it.
  updated_by             text NOT NULL
);

GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
