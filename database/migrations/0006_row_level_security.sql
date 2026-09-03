-- Migration 0006: forced row-level tenant isolation.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

ALTER TABLE platform.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY workspaces_owner_maintenance ON platform.workspaces
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY workspaces_tenant_read ON platform.workspaces
    FOR SELECT TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id());

ALTER TABLE iam.principals ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam.principals FORCE ROW LEVEL SECURITY;
CREATE POLICY principals_owner_maintenance ON iam.principals
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY principals_tenant_read ON iam.principals
    FOR SELECT TO durbash_app, durbash_worker
    USING (
        principal_id = platform.current_principal_id()
        OR EXISTS (
            SELECT 1
            FROM iam.workspace_memberships AS membership
            WHERE membership.workspace_id = platform.current_workspace_id()
              AND membership.principal_id = principals.principal_id
              AND membership.status = 'ACTIVE'
        )
    );

ALTER TABLE iam.workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam.workspace_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_memberships_owner_maintenance ON iam.workspace_memberships
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY workspace_memberships_tenant_access ON iam.workspace_memberships
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE agent.agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.agents FORCE ROW LEVEL SECURITY;
CREATE POLICY agents_owner_maintenance ON agent.agents
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY agents_tenant_access ON agent.agents
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE agent.agent_config_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent.agent_config_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_config_versions_owner_maintenance ON agent.agent_config_versions
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_config_versions_tenant_access ON agent.agent_config_versions
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE infra.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE infra.idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY idempotency_keys_owner_maintenance ON infra.idempotency_keys
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY idempotency_keys_tenant_access ON infra.idempotency_keys
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE infra.inbox_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE infra.inbox_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_receipts_owner_maintenance ON infra.inbox_receipts
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY inbox_receipts_tenant_access ON infra.inbox_receipts
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE infra.outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE infra.outbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_events_owner_maintenance ON infra.outbox_events
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY outbox_events_tenant_access ON infra.outbox_events
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE infra.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE infra.jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY jobs_owner_maintenance ON infra.jobs
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY jobs_tenant_access ON infra.jobs
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());

ALTER TABLE audit.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_events_owner_maintenance ON audit.audit_events
    FOR ALL TO durbash_owner USING (true) WITH CHECK (true);
CREATE POLICY audit_events_tenant_access ON audit.audit_events
    FOR ALL TO durbash_app, durbash_worker
    USING (workspace_id = platform.current_workspace_id())
    WITH CHECK (workspace_id = platform.current_workspace_id());
