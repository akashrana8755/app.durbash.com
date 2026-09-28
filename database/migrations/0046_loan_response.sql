SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.response_turns (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  turn_id uuid NOT NULL,
  admission_id uuid NOT NULL,
  contact_id text NOT NULL,
  status text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','MODEL_READY','ACTIONS_DONE','SENT','SUPPRESSED','UNKNOWN')),
  processing_token uuid,
  lease_until timestamptz,
  context_json jsonb,
  model_output jsonb,
  tool_result jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,turn_id),
  UNIQUE (workspace_id,admission_id),
  FOREIGN KEY (workspace_id,admission_id) REFERENCES loan.whatsapp_admissions(workspace_id,admission_id),
  FOREIGN KEY (workspace_id,contact_id) REFERENCES loan.contacts(workspace_id,id),
  CHECK ((processing_token IS NULL) = (lease_until IS NULL))
);
COMMENT ON TABLE loan.response_turns IS '@tenant Private replay state: validated model output, intent/sentiment, context and tool results; never public logs.';

CREATE TABLE loan.response_contact_locks (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  contact_id text NOT NULL,
  turn_id uuid,
  processing_token uuid,
  lease_until timestamptz,
  PRIMARY KEY (workspace_id,contact_id),
  FOREIGN KEY (workspace_id,contact_id) REFERENCES loan.contacts(workspace_id,id),
  FOREIGN KEY (workspace_id,turn_id) REFERENCES loan.response_turns(workspace_id,turn_id),
  CHECK ((processing_token IS NULL) = (lease_until IS NULL)),
  CHECK ((turn_id IS NULL) = (lease_until IS NULL))
);
COMMENT ON TABLE loan.response_contact_locks IS '@tenant Durable per-contact response serialization and expired-worker fencing.';

CREATE TABLE loan.response_outbox (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  turn_id uuid NOT NULL,
  outbound_message_id text NOT NULL,
  account_id text NOT NULL,
  recipient text NOT NULL,
  reply_text text NOT NULL CHECK (length(reply_text) BETWEEN 1 AND 4096),
  status text NOT NULL CHECK (status IN ('SENDING','SENT','UNKNOWN','CANCELLED')),
  provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  sent_at timestamptz,
  PRIMARY KEY (workspace_id,turn_id),
  UNIQUE (workspace_id,outbound_message_id),
  UNIQUE (workspace_id,account_id,provider_message_id),
  FOREIGN KEY (workspace_id,turn_id) REFERENCES loan.response_turns(workspace_id,turn_id)
);
COMMENT ON TABLE loan.response_outbox IS '@tenant One durable send intent per turn. Ambiguous sends require explicit reconciliation; never automatic resend.';

CREATE TABLE loan.response_reconciliations (
  workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
  reconciliation_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('CONFIRMED_SENT','CANCELLED')),
  provider_message_id text,
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000),
  principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,reconciliation_id),
  FOREIGN KEY (workspace_id,turn_id) REFERENCES loan.response_turns(workspace_id,turn_id)
);
COMMENT ON TABLE loan.response_reconciliations IS '@tenant Append-only owner review of ambiguous provider delivery; cancellation never resends.';

DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['response_turns','response_contact_locks','response_outbox','response_reconciliations'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING (true) WITH CHECK (true)',table_name || '_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING (workspace_id=platform.current_workspace_id()) WITH CHECK (workspace_id=platform.current_workspace_id())',table_name || '_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
GRANT UPDATE ON loan.response_turns,loan.response_contact_locks,loan.response_outbox TO durbash_app;
