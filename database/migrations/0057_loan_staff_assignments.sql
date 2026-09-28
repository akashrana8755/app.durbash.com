SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.staff_lead_assignments (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  lead_id text NOT NULL,
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  assigned_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  PRIMARY KEY(workspace_id,lead_id),
  FOREIGN KEY(workspace_id,lead_id) REFERENCES loan.applications(workspace_id,id) ON DELETE CASCADE
);
COMMENT ON TABLE loan.staff_lead_assignments IS '@tenant Current staff ownership of each loan lead. Assignment changes serialize with the workspace revision lock.';
CREATE INDEX loan_staff_assignments_principal_idx ON loan.staff_lead_assignments(workspace_id,principal_id,lead_id);

CREATE TABLE loan.staff_message_attribution (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  message_id text NOT NULL,
  lead_id text NOT NULL,
  campaign_id text NOT NULL,
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  PRIMARY KEY(workspace_id,message_id),
  FOREIGN KEY(workspace_id,message_id) REFERENCES loan.messages(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,lead_id) REFERENCES loan.applications(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,campaign_id) REFERENCES loan.campaigns(workspace_id,id) ON DELETE CASCADE
);
COMMENT ON TABLE loan.staff_message_attribution IS '@tenant Immutable lead attribution for staff control notes. Unattributed historical messages are never exposed to advisors.';
DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['staff_lead_assignments','staff_message_attribution'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name||'_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name||'_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
GRANT UPDATE,DELETE ON loan.staff_lead_assignments TO durbash_app;
