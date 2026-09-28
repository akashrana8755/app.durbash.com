SET LOCAL ROLE durbash_owner;

-- Existing immutable launch snapshots are deliberately not enqueued. Upgrading
-- must never turn historical simulator or interrupted work into fresh outreach.
CREATE TABLE loan.outbound_launch_jobs (
  workspace_id uuid NOT NULL,
  command_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'QUEUED' CHECK(state IN ('QUEUED','PROCESSING','COMPLETE','PARTIAL')),
  results jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(results)='array'),
  requested_permissions_version bigint NOT NULL CHECK(requested_permissions_version>0),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  last_error_code text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,command_id),
  FOREIGN KEY(workspace_id,command_id) REFERENCES loan.outbound_launches(workspace_id,command_id) ON DELETE CASCADE,
  CHECK((state='PROCESSING')=(lease_token IS NOT NULL AND lease_until IS NOT NULL))
);
COMMENT ON TABLE loan.outbound_launch_jobs IS '@tenant Leased campaign launch progress over immutable audience snapshots. Unknown sends require reconciliation and are never replayed.';
CREATE INDEX loan_outbound_launch_jobs_due_idx ON loan.outbound_launch_jobs(workspace_id,state,available_at,lease_until);
ALTER TABLE loan.outbound_launch_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.outbound_launch_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY outbound_launch_jobs_owner_maintenance ON loan.outbound_launch_jobs FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY outbound_launch_jobs_tenant_access ON loan.outbound_launch_jobs FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.outbound_launch_jobs FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT,UPDATE ON loan.outbound_launch_jobs TO durbash_app;
