SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.attachment_assignments (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    command_id uuid NOT NULL,
    attachment_id uuid NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    contact_id text NOT NULL,
    campaign_id text NOT NULL,
    lead_id text NOT NULL,
    binding_version bigint NOT NULL CHECK(binding_version > 0),
    reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000),
    assigned_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(workspace_id,command_id),
    UNIQUE(workspace_id,attachment_id),
    FOREIGN KEY(workspace_id,attachment_id) REFERENCES loan.lead_attachments(workspace_id,attachment_id),
    FOREIGN KEY(workspace_id,campaign_id) REFERENCES loan.campaigns(workspace_id,id),
    FOREIGN KEY(workspace_id,lead_id,contact_id) REFERENCES loan.applications(workspace_id,id,contact_id)
);
COMMENT ON TABLE loan.attachment_assignments IS '@tenant Append-only explicit human resolution of a stored, unassigned customer document to its contact current active lead. Original message and admission provenance retained.';
ALTER TABLE loan.attachment_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan.attachment_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY attachment_assignments_owner_maintenance ON loan.attachment_assignments FOR ALL TO durbash_owner USING(true) WITH CHECK(true);
CREATE POLICY attachment_assignments_tenant_access ON loan.attachment_assignments FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id());
REVOKE ALL ON loan.attachment_assignments FROM PUBLIC,durbash_app,durbash_worker;
GRANT SELECT,INSERT ON loan.attachment_assignments TO durbash_app;
GRANT UPDATE(campaign_id,lead_id,binding_version) ON loan.lead_attachments TO durbash_app;
