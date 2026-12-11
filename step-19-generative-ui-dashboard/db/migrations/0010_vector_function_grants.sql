-- 0010: let the connector role run pgvector's functions, and only those.
--
-- Why this exists: 0006 ran ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON
-- FUNCTIONS FROM PUBLIC. Default privileges belong to the role that ran that
-- statement, and apply to functions that role creates later. In CI, the
-- migrations run as `postgres`, so when 0008 ran CREATE EXTENSION vector as
-- `postgres`, every pgvector function (cosine_distance behind <=>, and the
-- rest) was created without EXECUTE for PUBLIC, and a search as stockroom_app
-- failed with "permission denied for function cosine_distance". On Neon, the
-- extension's functions belong to Neon's own role (cloud_admin), whose
-- default privileges we never changed, so PUBLIC (and stockroom_app) can
-- already run them.
--
-- The fix grants EXECUTE to stockroom_app on the functions that belong to the
-- vector extension (found through pg_depend, deptype 'e'), never on all
-- functions: copy_demo_sales and anything else of ours stays revoked. It
-- skips a function stockroom_app can already run, which also skips the
-- functions on Neon that this role doesn't own and couldn't grant on.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_depend d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
    JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'vector'
    WHERE NOT has_function_privilege('stockroom_app', p.oid, 'EXECUTE')
  LOOP
    -- ROUTINE covers both plain functions and aggregates (pgvector has avg and sum).
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO stockroom_app', fn);
  END LOOP;
END
$$;
