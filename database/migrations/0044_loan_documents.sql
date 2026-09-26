SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.lead_attachments (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    attachment_id uuid NOT NULL,
    admission_id uuid NOT NULL,
    contact_id text NOT NULL,
    inbound_message_id text NOT NULL,
    campaign_id text,
    lead_id text,
    binding_version bigint,
    provider_account_id text NOT NULL,
    provider_media_id text NOT NULL,
    provider_sender text NOT NULL,
    original_filename text NOT NULL CHECK (length(original_filename) BETWEEN 1 AND 180),
    mime_type text NOT NULL CHECK (mime_type IN ('application/pdf','image/jpeg','image/png')),
    provider_sha256 text,
    status text NOT NULL CHECK (status IN ('PENDING_DOWNLOAD','READY','FAILED','PENDING_ASSIGNMENT')),
    storage_key text,
    byte_size integer CHECK (byte_size BETWEEN 1 AND 10485760),
    sha256 text CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    document_type text CHECK (length(document_type) BETWEEN 1 AND 100),
    checklist_name text CHECK (length(checklist_name) BETWEEN 1 AND 200),
    verified boolean NOT NULL DEFAULT false,
    extraction_status text NOT NULL DEFAULT 'NOT_ATTEMPTED' CHECK (extraction_status IN ('NOT_ATTEMPTED','UNSUPPORTED','SUCCEEDED','FAILED')),
    extracted_text text CHECK (length(extracted_text) <= 16000),
    failure_code text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    received_at timestamptz,
    PRIMARY KEY (workspace_id, attachment_id),
    UNIQUE (workspace_id, admission_id, provider_media_id),
    FOREIGN KEY (workspace_id, admission_id) REFERENCES loan.whatsapp_admissions(workspace_id, admission_id),
    FOREIGN KEY (workspace_id, inbound_message_id, contact_id) REFERENCES loan.messages(workspace_id,id,contact_id),
    FOREIGN KEY (workspace_id, campaign_id) REFERENCES loan.campaigns(workspace_id,id),
    FOREIGN KEY (workspace_id, lead_id, contact_id) REFERENCES loan.applications(workspace_id,id,contact_id),
    CHECK ((campaign_id IS NULL AND lead_id IS NULL AND binding_version IS NULL) OR (campaign_id IS NOT NULL AND lead_id IS NOT NULL AND binding_version > 0)),
    CHECK (status <> 'READY' OR (storage_key IS NOT NULL AND sha256 IS NOT NULL AND byte_size IS NOT NULL AND received_at IS NOT NULL AND lead_id IS NOT NULL)),
    CHECK ((storage_key IS NULL AND received_at IS NULL) OR (storage_key IS NOT NULL AND received_at IS NOT NULL))
);
CREATE INDEX loan_lead_attachments_lookup_idx ON loan.lead_attachments(workspace_id,lead_id,created_at,attachment_id);
COMMENT ON TABLE loan.lead_attachments IS '@tenant Private customer documents pinned to admission identity; distinct from shared campaign knowledge. Receipt never implies verification.';
ALTER TABLE loan.lead_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.lead_attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY lead_attachments_owner_maintenance ON loan.lead_attachments FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY lead_attachments_tenant_access ON loan.lead_attachments FOR ALL TO durbash_app USING (workspace_id = platform.current_workspace_id()) WITH CHECK (workspace_id = platform.current_workspace_id());
REVOKE ALL ON loan.lead_attachments FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT ON loan.lead_attachments TO durbash_app;
GRANT UPDATE(status,storage_key,byte_size,sha256,document_type,checklist_name,extraction_status,extracted_text,failure_code,received_at) ON loan.lead_attachments TO durbash_app;
