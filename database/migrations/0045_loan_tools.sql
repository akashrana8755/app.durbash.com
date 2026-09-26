SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.tool_executions (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    execution_id uuid NOT NULL,
    admission_id uuid NOT NULL,
    context_build_id uuid NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
    executed_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, execution_id),
    UNIQUE (workspace_id, admission_id),
    FOREIGN KEY (workspace_id, admission_id) REFERENCES loan.whatsapp_admissions(workspace_id, admission_id),
    FOREIGN KEY (workspace_id, context_build_id) REFERENCES loan.context_builds(workspace_id, build_id)
);
COMMENT ON TABLE loan.tool_executions IS '@tenant Immutable idempotent tool batch outcome; one committed batch per admitted message.';

CREATE TABLE loan.tool_audit (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    execution_id uuid NOT NULL,
    action_id text NOT NULL CHECK (length(action_id) BETWEEN 1 AND 128),
    tool_name text NOT NULL,
    status text NOT NULL CHECK (status IN ('APPLIED','REJECTED')),
    code text NOT NULL,
    evidence jsonb NOT NULL,
    changes jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, execution_id, action_id),
    FOREIGN KEY (workspace_id, execution_id) REFERENCES loan.tool_executions(workspace_id, execution_id)
);
COMMENT ON TABLE loan.tool_audit IS '@tenant Tool action evidence and before/after changed values, including rejected batches. Not model-visible logs.';

CREATE TABLE loan.crm_field_sources (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    entity_type text NOT NULL CHECK(entity_type IN ('CONTACT','LEAD')),
    record_id text NOT NULL,
    field_name text NOT NULL,
    source text NOT NULL CHECK(source IN ('CUSTOMER_MESSAGE','DOCUMENT_EXTRACTION')),
    evidence_message_ids jsonb NOT NULL,
    evidence_attachment_ids jsonb NOT NULL,
    execution_id uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(workspace_id,entity_type,record_id,field_name),
    FOREIGN KEY(workspace_id,execution_id) REFERENCES loan.tool_executions(workspace_id,execution_id)
);
COMMENT ON TABLE loan.crm_field_sources IS '@tenant Current automatic CRM field provenance. Customer-reported or document-extracted values are not verified values.';

DO $isolation$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['tool_executions','tool_audit','crm_field_sources'] LOOP
    EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING(true) WITH CHECK(true)',table_name||'_owner_maintenance',table_name);
    EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING(workspace_id=platform.current_workspace_id()) WITH CHECK(workspace_id=platform.current_workspace_id())',table_name||'_tenant_access',table_name);
    EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC,durbash_app,durbash_worker',table_name);
    EXECUTE format('GRANT SELECT,INSERT ON loan.%I TO durbash_app',table_name);
  END LOOP;
END
$isolation$;
GRANT UPDATE ON loan.crm_field_sources TO durbash_app;
