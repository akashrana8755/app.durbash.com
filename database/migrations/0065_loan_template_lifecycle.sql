SET LOCAL ROLE durbash_owner;

-- A reservation survives timeout, process death and HTTP retries. Only its
-- initial creator may submit to Meta; every later attempt must reconcile.
CREATE TABLE loan.whatsapp_template_submissions (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  template_id text NOT NULL,
  name text NOT NULL,
  language text NOT NULL,
  definition_hash text NOT NULL CHECK(length(definition_hash)=64),
  state text NOT NULL CHECK(state IN ('PREPARING','SUBMITTING','UNKNOWN','DONE','REJECTED')),
  provider_template_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,connection_id,name,language),
  UNIQUE(workspace_id,connection_id,template_id)
);
COMMENT ON TABLE loan.whatsapp_template_submissions IS '@tenant Durable Meta submission reservations. UNKNOWN and abandoned SUBMITTING attempts reconcile by canonical provider name/language and cannot repeat a provider creation request.';

CREATE TABLE loan.whatsapp_template_status_inbox (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  provider_template_id text NOT NULL,
  payload_hash text NOT NULL CHECK(length(payload_hash)=64),
  event jsonb NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','PROCESSING','DONE','IGNORED')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  lease_token uuid,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_error_code text,
  PRIMARY KEY(workspace_id,connection_id,payload_hash)
);
CREATE INDEX whatsapp_template_status_ready ON loan.whatsapp_template_status_inbox(workspace_id,available_at,received_at) WHERE state IN ('PENDING','PROCESSING');
COMMENT ON TABLE loan.whatsapp_template_status_inbox IS '@tenant Authenticated, WABA-bound Meta template lifecycle events. Workers lease events and fetch canonical status instead of trusting event ordering; idle ticks never poll Meta.';

ALTER TABLE loan.whatsapp_template_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.whatsapp_template_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY template_submissions_owner ON loan.whatsapp_template_submissions FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY template_submissions_tenant ON loan.whatsapp_template_submissions FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
ALTER TABLE loan.whatsapp_template_status_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.whatsapp_template_status_inbox FORCE ROW LEVEL SECURITY;
CREATE POLICY template_status_owner ON loan.whatsapp_template_status_inbox FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY template_status_tenant ON loan.whatsapp_template_status_inbox FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.whatsapp_template_submissions,loan.whatsapp_template_status_inbox FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT,UPDATE ON loan.whatsapp_template_submissions,loan.whatsapp_template_status_inbox TO durbash_app;
