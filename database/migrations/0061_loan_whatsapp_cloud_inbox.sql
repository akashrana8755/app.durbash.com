SET LOCAL ROLE durbash_owner;
CREATE TABLE loan.whatsapp_cloud_inbox (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  account_id text NOT NULL,
  provider_message_id text NOT NULL,
  payload_hash text NOT NULL,
  message jsonb NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','PROCESSING','DONE','IGNORED')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  last_error_code text,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,account_id,provider_message_id)
);
CREATE INDEX whatsapp_cloud_inbox_due ON loan.whatsapp_cloud_inbox(workspace_id,available_at) WHERE state IN ('PENDING','PROCESSING');
COMMENT ON TABLE loan.whatsapp_cloud_inbox IS '@tenant Signature-verified Cloud API events; durable acknowledgment precedes context/LLM processing. Provider retries never duplicate admissions.';
CREATE TABLE loan.whatsapp_cloud_receipts (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  account_id text NOT NULL,
  provider_message_id text NOT NULL,
  status text NOT NULL CHECK(status IN ('sent','delivered','read','failed')),
  occurred_at timestamptz NOT NULL,
  error_code text,
  applied boolean NOT NULL DEFAULT false,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,account_id,provider_message_id,status)
);
CREATE INDEX whatsapp_cloud_receipts_pending ON loan.whatsapp_cloud_receipts(workspace_id,received_at) WHERE NOT applied;
COMMENT ON TABLE loan.whatsapp_cloud_receipts IS '@tenant Sanitized provider delivery receipts. Stored before reconciliation to tolerate receipts arriving before send transactions commit.';
DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['whatsapp_cloud_inbox','whatsapp_cloud_receipts'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name || '_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name || '_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
