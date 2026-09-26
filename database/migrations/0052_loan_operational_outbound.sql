SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.outbound_launches (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  campaign_id text NOT NULL,
  template_id text NOT NULL,
  targets jsonb NOT NULL,
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,command_id)
);
COMMENT ON TABLE loan.outbound_launches IS '@tenant Immutable operator launch commands and original campaign audience; replay never selects a new audience.';

CREATE TABLE loan.outbound_commands (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('LAUNCH','ADVISOR','FOLLOW_UP')),
  contact_id text NOT NULL,
  campaign_id text NOT NULL,
  lead_id text NOT NULL,
  binding_version bigint NOT NULL,
  request_json jsonb NOT NULL,
  account_id text NOT NULL,
  recipient text NOT NULL,
  reply_text text NOT NULL CHECK(length(reply_text) BETWEEN 1 AND 4096),
  template_id text,
  outbound_message_id text NOT NULL,
  status text NOT NULL CHECK(status IN ('SENDING','SENT','UNKNOWN','CANCELLED')),
  processing_token uuid NOT NULL,
  provider_message_id text,
  reason text,
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  sent_at timestamptz,
  PRIMARY KEY(workspace_id,command_id),
  UNIQUE(workspace_id,outbound_message_id),
  UNIQUE(workspace_id,account_id,provider_message_id),
  FOREIGN KEY(workspace_id,contact_id) REFERENCES loan.contacts(workspace_id,id)
);
CREATE INDEX loan_outbound_pending_idx ON loan.outbound_commands(workspace_id,contact_id,status);
COMMENT ON TABLE loan.outbound_commands IS '@tenant Durable local simulator campaign, advisor and follow-up delivery intent. Unknown delivery is never automatically retried.';

CREATE TABLE loan.outbound_reconciliations (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  reconciliation_id uuid NOT NULL,
  command_id uuid NOT NULL,
  outcome text NOT NULL CHECK(outcome IN ('CONFIRMED_SENT','CANCELLED')),
  provider_message_id text,
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000),
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,reconciliation_id),
  FOREIGN KEY(workspace_id,command_id) REFERENCES loan.outbound_commands(workspace_id,command_id)
);
COMMENT ON TABLE loan.outbound_reconciliations IS '@tenant Append-only owner reconciliation of ambiguous local simulator delivery.';

DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['outbound_launches','outbound_commands','outbound_reconciliations'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING (true) WITH CHECK (true)',table_name || '_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING (workspace_id=platform.current_workspace_id()) WITH CHECK (workspace_id=platform.current_workspace_id())',table_name || '_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
GRANT UPDATE ON loan.outbound_commands TO durbash_app;
