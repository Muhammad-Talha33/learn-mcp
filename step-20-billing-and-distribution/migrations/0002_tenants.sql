-- The tenant table: each company's isolation tier, and for an enterprise
-- company the Hyperdrive binding of its own database. The tenant router
-- (src/tenant-router.ts) reads it, together with the caller's membership, once
-- per request. A company with no row here is on the shared tier, so every new
-- company starts shared without any extra step.
--
-- It lives in D1, beside the memberships, because it is part of deciding who
-- the caller is and where their data may go, not business data: one query
-- answers "is this user still a member, with which role, and which database".
-- Only the operator writes it (npm run tenant:tier); no tool can.
CREATE TABLE "tenant" (
  "org_id"     TEXT NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier"       TEXT NOT NULL CHECK ("tier" IN ('shared', 'enterprise')),
  -- The Worker binding of the company's own database, such as DEDICATED_DB_1.
  "db_binding" TEXT CHECK ("db_binding" IS NULL OR "db_binding" GLOB 'DEDICATED_DB_[0-9]*'),
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Shared companies use the shared database; enterprise ones must name theirs.
  CHECK (("tier" = 'shared' AND "db_binding" IS NULL) OR ("tier" = 'enterprise' AND "db_binding" IS NOT NULL))
);
