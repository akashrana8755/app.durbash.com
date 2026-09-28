SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.followup_sequences (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  sequence_id uuid NOT NULL,
  contact_id text NOT NULL,
  campaign_id text NOT NULL,
  lead_id text NOT NULL,
  binding_version bigint NOT NULL CHECK (binding_version > 0),
  stage text NOT NULL,
  stage_entered_at timestamptz NOT NULL,
  baseline_inbound_position bigint NOT NULL CHECK (baseline_inbound_position >= -1),
  configuration jsonb NOT NULL CHECK (jsonb_typeof(configuration)='object'),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','CANCELLED','COMPLETED','UNKNOWN')),
  next_step integer NOT NULL DEFAULT 0 CHECK (next_step BETWEEN 0 AND 5),
  previous_sent_at timestamptz NOT NULL,
  next_due_at timestamptz NOT NULL,
  command_id uuid NOT NULL,
  processing_token uuid,
  lease_until timestamptz,
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,sequence_id),
  UNIQUE (workspace_id,contact_id,binding_version,stage,stage_entered_at),
  FOREIGN KEY (workspace_id,contact_id) REFERENCES loan.contacts(workspace_id,id),
  CHECK ((processing_token IS NULL) = (lease_until IS NULL))
);
COMMENT ON TABLE loan.followup_sequences IS '@tenant Durable per-stage follow-up cursor. Independent delays begin at actual successful sends; inbound replies permanently cancel the current stage sequence. Unknown delivery never retries.';
CREATE INDEX loan_followup_due_idx ON loan.followup_sequences(workspace_id,next_due_at,sequence_id) WHERE status IN ('ACTIVE','PAUSED');

ALTER TABLE loan.followup_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.followup_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY followup_sequences_owner_maintenance ON loan.followup_sequences FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY followup_sequences_tenant_access ON loan.followup_sequences FOR ALL TO durbash_app USING (workspace_id=platform.current_workspace_id()) WITH CHECK (workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.followup_sequences FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT,UPDATE ON loan.followup_sequences TO durbash_app;
