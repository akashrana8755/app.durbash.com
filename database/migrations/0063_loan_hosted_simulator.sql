SET LOCAL ROLE durbash_owner;

-- No historical campaign is implicitly enrolled and no real-provider transport
-- can be selected by a simulator command.
CREATE TABLE loan.simulator_campaigns (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  campaign_id text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  registered_by uuid NOT NULL REFERENCES iam.principals(principal_id),
  PRIMARY KEY(workspace_id,campaign_id)
);
CREATE TABLE loan.simulator_leads (
  workspace_id uuid NOT NULL,
  campaign_id text NOT NULL,
  lead_id text NOT NULL,
  contact_id text NOT NULL,
  registered_phone text NOT NULL,
  PRIMARY KEY(workspace_id,campaign_id,lead_id),
  FOREIGN KEY(workspace_id,campaign_id) REFERENCES loan.simulator_campaigns(workspace_id,campaign_id) ON DELETE CASCADE
);
CREATE TABLE loan.simulator_inbox (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  campaign_id text NOT NULL,
  lead_id text NOT NULL,
  contact_id text NOT NULL,
  binding_version bigint NOT NULL CHECK(binding_version>0),
  request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  message jsonb NOT NULL,
  storage_key text,
  storage_sha256 text CHECK(storage_sha256 ~ '^[a-f0-9]{64}$'),
  storage_byte_size integer CHECK(storage_byte_size BETWEEN 1 AND 10485760),
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','PROCESSING','DONE','FAILED','IGNORED')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  error_code text,
  result_reason text,
  requested_by uuid NOT NULL REFERENCES iam.principals(principal_id),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,command_id),
  FOREIGN KEY(workspace_id,campaign_id,lead_id) REFERENCES loan.simulator_leads(workspace_id,campaign_id,lead_id),
  CHECK((storage_key IS NULL)=(storage_sha256 IS NULL) AND (storage_key IS NULL)=(storage_byte_size IS NULL))
);
CREATE INDEX simulator_inbox_due ON loan.simulator_inbox(workspace_id,available_at,received_at) WHERE state IN ('PENDING','PROCESSING');
CREATE INDEX simulator_inbox_lead ON loan.simulator_inbox(workspace_id,lead_id,received_at);
COMMENT ON TABLE loan.simulator_campaigns IS '@tenant Owner-declared fictional campaigns allowed to use the hosted Whap simulator. Registration never activates a campaign.';
COMMENT ON TABLE loan.simulator_leads IS '@tenant Explicit enrollment snapshot and canonical phone fence. New or changed customer identities require a new Owner declaration.';
COMMENT ON TABLE loan.simulator_inbox IS '@tenant Durable staff-authorized simulator messages, immutable lead and binding attribution, private media references, bounded retries and restart-safe leases.';
DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['simulator_campaigns','simulator_leads','simulator_inbox'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name || '_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name || '_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
