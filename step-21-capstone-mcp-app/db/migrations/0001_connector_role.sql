-- 0001: the least-privilege connector role, for Stockroom Inventory's own
-- Neon project (step 21 starts a new database; steps 5 to 20 built up to
-- this one migration at a time).
--
-- Two roles:
--   - the owner (neondb_owner, the role in .env): owns the tables and runs
--     migrations and seeds. Never used by the Worker.
--   - stockroom_app, the connector role: the only role Hyperdrive logs in as.
--     It gets only the grants each table below gives it, no BYPASSRLS, so
--     every row-level security policy applies to it.
--
-- The role is created here, in SQL, not in the Neon console or API: a role
-- made there joins neon_superuser and gets BYPASSRLS, which skips every
-- policy. Its password is set outside migrations (npm run neon:connector:*),
-- so no password is ever committed.

-- Roles belong to the whole Neon branch, not to one database, and each test
-- run makes a new database on the same branch, so only create it once.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT
      CONNECTION LIMIT 100;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO stockroom_app;

-- Nobody but the owner creates objects in public, and nobody calls our
-- functions unless a migration grants it (seed_sample_inventory is the
-- owner's alone). Functions are executable by PUBLIC by default, including
-- any added later, so take that away too.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
