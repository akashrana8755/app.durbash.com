-- Local WhatsApp simulator admission. No legacy campaign is implicitly activated.
SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.whatsapp_bindings (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    contact_id text NOT NULL,
    campaign_id text NOT NULL,
    lead_id text NOT NULL,
    agent_id text NOT NULL,
    binding_version bigint NOT NULL CHECK (binding_version > 0),
    active boolean NOT NULL,
    activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    activation_id uuid NOT NULL,
    PRIMARY KEY (workspace_id, contact_id),
    FOREIGN KEY (workspace_id, contact_id) REFERENCES loan.contacts (workspace_id, id),
    FOREIGN KEY (workspace_id, campaign_id) REFERENCES loan.campaigns (workspace_id, id),
    FOREIGN KEY (workspace_id, lead_id, contact_id) REFERENCES loan.applications (workspace_id, id, contact_id),
    FOREIGN KEY (workspace_id, agent_id) REFERENCES loan.agents (workspace_id, id)
);
COMMENT ON TABLE loan.whatsapp_bindings IS '@tenant Explicit single current campaign participation per contact, including across receiving accounts. Epoch fences pending work.';

CREATE TABLE loan.whatsapp_binding_history (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    activation_id uuid NOT NULL,
    contact_id text NOT NULL,
    campaign_id text NOT NULL,
    lead_id text NOT NULL,
    agent_id text NOT NULL,
    binding_version bigint NOT NULL CHECK (binding_version > 0),
    expected_binding_version bigint NOT NULL CHECK (expected_binding_version >= 0),
    active boolean NOT NULL,
    activated_by_principal_id uuid NOT NULL REFERENCES iam.principals (principal_id),
    activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, activation_id),
    UNIQUE (workspace_id, contact_id, binding_version)
);
COMMENT ON TABLE loan.whatsapp_binding_history IS '@tenant Append-only activation commands and scope snapshots; replacement does not close a loan or pause its campaign.';

ALTER TABLE loan.messages ADD CONSTRAINT loan_messages_contact_identity_key UNIQUE (workspace_id, id, contact_id);
CREATE TABLE loan.whatsapp_admissions (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    admission_id uuid NOT NULL,
    account_id text NOT NULL CHECK (length(account_id) BETWEEN 1 AND 128),
    provider_message_id text NOT NULL CHECK (length(provider_message_id) BETWEEN 1 AND 256),
    payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
    contact_id text NOT NULL,
    inbound_message_id text NOT NULL,
    admitted_through_position bigint NOT NULL CHECK (admitted_through_position >= 0),
    campaign_id text,
    lead_id text,
    agent_id text,
    binding_version bigint,
    quoted_provider_message_id text,
    topic_mismatch boolean NOT NULL DEFAULT false,
    status text NOT NULL CHECK (status IN ('ADMITTED','PROCESSING','COMPLETED','FAILED','SUPPRESSED')),
    reason text CHECK (length(reason) <= 100),
    processing_token uuid,
    lease_until timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    admitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    PRIMARY KEY (workspace_id, admission_id),
    UNIQUE (workspace_id, account_id, provider_message_id),
    UNIQUE (workspace_id, inbound_message_id),
    FOREIGN KEY (workspace_id, inbound_message_id, contact_id) REFERENCES loan.messages (workspace_id, id, contact_id),
    CHECK ((campaign_id IS NULL AND lead_id IS NULL AND agent_id IS NULL AND binding_version IS NULL)
        OR (campaign_id IS NOT NULL AND lead_id IS NOT NULL AND agent_id IS NOT NULL AND binding_version > 0)),
    CHECK (status = 'SUPPRESSED' OR campaign_id IS NOT NULL)
);
CREATE INDEX loan_whatsapp_pending_idx ON loan.whatsapp_admissions (workspace_id, status, lease_until);
COMMENT ON TABLE loan.whatsapp_admissions IS '@tenant Durable provider deduplication and original inbound attribution; retry never relabels input to a newer binding.';

DO $isolation$
DECLARE table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['whatsapp_bindings','whatsapp_binding_history','whatsapp_admissions'] LOOP
        EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING (true) WITH CHECK (true)', table_name || '_owner_maintenance', table_name);
        EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING (workspace_id = platform.current_workspace_id()) WITH CHECK (workspace_id = platform.current_workspace_id())', table_name || '_tenant_access', table_name);
        EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC, durbash_app, durbash_worker', table_name);
        EXECUTE format('GRANT SELECT, INSERT ON loan.%I TO durbash_app', table_name);
    END LOOP;
END
$isolation$;
GRANT UPDATE ON loan.whatsapp_bindings TO durbash_app;
GRANT UPDATE (status, reason, processing_token, lease_until, attempts, completed_at) ON loan.whatsapp_admissions TO durbash_app;
