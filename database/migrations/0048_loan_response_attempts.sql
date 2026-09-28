SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.response_attempts (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  turn_id uuid NOT NULL,
  attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 3),
  context_json jsonb,
  model_output jsonb,
  reason text NOT NULL CHECK(reason='CONTEXT_SOURCE_CHANGED'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,turn_id,attempt),
  FOREIGN KEY(workspace_id,turn_id) REFERENCES loan.response_turns(workspace_id,turn_id)
);
COMMENT ON TABLE loan.response_attempts IS '@tenant Immutable private prior proposals before a source-conflict rebuild. Maximum three attempts, never reset after committed tools.';
ALTER TABLE loan.response_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.response_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY response_attempts_owner_maintenance ON loan.response_attempts FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY response_attempts_tenant_access ON loan.response_attempts FOR ALL TO durbash_app
  USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.response_attempts FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT ON loan.response_attempts TO durbash_app;
