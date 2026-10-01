SET LOCAL ROLE durbash_owner;

-- Retain the original encrypted envelope and account identity so delayed
-- provider receipts and immutable campaign assignments survive replacement.
-- LIKE deliberately excludes indexes: the current table's workspace singleton
-- key must not prevent retaining several successive connections per workspace.
CREATE TABLE loan.whatsapp_cloud_retired_connections (
  LIKE loan.whatsapp_cloud_settings INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  PRIMARY KEY(workspace_id,connection_id),
  UNIQUE(connection_id),
  FOREIGN KEY(workspace_id) REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  FOREIGN KEY(updated_by_principal_id) REFERENCES iam.principals(principal_id),
  CONSTRAINT whatsapp_cloud_retired_disabled CHECK(NOT enabled AND enabled_at IS NULL)
);

COMMENT ON TABLE loan.whatsapp_cloud_retired_connections IS '@tenant Append-only retired Meta connection snapshots. Original workspace/connection-bound encrypted credentials verify historical receipts; campaign assignments remain reserved and runtime sending is permanently disabled.';
ALTER TABLE loan.whatsapp_cloud_retired_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.whatsapp_cloud_retired_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY whatsapp_cloud_retired_owner_maintenance ON loan.whatsapp_cloud_retired_connections FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY whatsapp_cloud_retired_tenant_access ON loan.whatsapp_cloud_retired_connections FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.whatsapp_cloud_retired_connections FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT ON loan.whatsapp_cloud_retired_connections TO durbash_app;
