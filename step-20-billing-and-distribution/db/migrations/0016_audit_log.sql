-- 0016: the audit log, in every tenant database (step 16).
--
-- One row for every call of a tool that can change something, and for each
-- consequential action background work takes (a queue consumer's import, a
-- Workflow's publish, the events publisher), written by the server:
--
--   who      actor_type 'user' with the user id, or 'service' with the name of
--            the service identity (for example 'service:events-publisher')
--   which    the tool or action, and the OAuth client the call came through
--   when     at
--   result   outcome: ok, error, refused or needs_confirmation
--
-- Never arguments, messages, emails or other personal data, and never a
-- token or secret: an audit log that holds personal data is one more place
-- to leak it. The request id joins a row to the server's own log lines.
--
-- Additive only: this branch is shared with steps 13 to 15, which don't know
-- the table and keep working.
--
-- Append-only for the server: stockroom_app may INSERT and SELECT, never
-- UPDATE or DELETE, so a bug or an injected instruction can't rewrite history.
-- Row-level security is forced, as on every business table, so a company sees
-- only its own rows.

CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      text NOT NULL,
  actor_type  text NOT NULL CHECK (actor_type IN ('user', 'service')),
  actor_id    text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 200),
  client_id   text CHECK (client_id IS NULL OR length(client_id) <= 500),
  action      text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.:-]{0,79}$'),
  outcome     text NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'needs_confirmation')),
  request_id  text CHECK (request_id IS NULL OR length(request_id) <= 100),
  at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_log_org_at_idx ON audit_log (org_id, at DESC);

GRANT SELECT, INSERT ON audit_log TO stockroom_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
