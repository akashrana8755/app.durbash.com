SET LOCAL ROLE durbash_owner;

CREATE TABLE loan.context_document_links (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    loan_document_id text NOT NULL,
    knowledge_document_id uuid NOT NULL,
    PRIMARY KEY (workspace_id, loan_document_id),
    FOREIGN KEY (workspace_id, loan_document_id) REFERENCES loan.documents(workspace_id, id),
    FOREIGN KEY (workspace_id, knowledge_document_id) REFERENCES knowledge.curated_documents(workspace_id, document_id)
);
COMMENT ON TABLE loan.context_document_links IS '@tenant Explicit link from campaign document metadata to reviewed knowledge; no name-based inference.';

CREATE TABLE loan.context_agent_collections (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    agent_id text NOT NULL,
    collection_id uuid NOT NULL,
    PRIMARY KEY (workspace_id, agent_id, collection_id),
    FOREIGN KEY (workspace_id, agent_id) REFERENCES loan.agents(workspace_id, id),
    FOREIGN KEY (workspace_id, collection_id) REFERENCES knowledge.knowledge_bases(workspace_id, knowledge_base_id)
);
COMMENT ON TABLE loan.context_agent_collections IS '@tenant Owner-managed loan agent access; retrieval also requires campaign document assignment.';

CREATE TABLE loan.context_summaries (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    contact_id text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    through_position bigint NOT NULL CHECK (through_position >= 0),
    segments jsonb NOT NULL CHECK (jsonb_typeof(segments) = 'array' AND jsonb_array_length(segments) <= 32),
    created_by_principal_id uuid NOT NULL REFERENCES iam.principals(principal_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, contact_id, version),
    FOREIGN KEY (workspace_id, contact_id) REFERENCES loan.contacts(workspace_id, id)
);
CREATE INDEX loan_context_summary_cutoff_idx ON loan.context_summaries(workspace_id, contact_id, through_position DESC, version DESC);
COMMENT ON TABLE loan.context_summaries IS '@tenant Versioned conversation summary with evidence and coverage watermark, not separate durable memory.';

CREATE TABLE loan.context_builds (
    workspace_id uuid NOT NULL REFERENCES platform.workspaces(workspace_id) ON DELETE CASCADE,
    build_id uuid NOT NULL,
    admission_id uuid NOT NULL,
    build_fingerprint text NOT NULL CHECK (build_fingerprint ~ '^[a-f0-9]{64}$'),
    disposition text NOT NULL CHECK (disposition IN ('READY','DEGRADED','NEEDS_CLARIFICATION','BLOCKED')),
    reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
    sources jsonb NOT NULL,
    trace jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, build_id),
    UNIQUE (workspace_id, admission_id, build_fingerprint),
    FOREIGN KEY (workspace_id, admission_id) REFERENCES loan.whatsapp_admissions(workspace_id, admission_id)
);
COMMENT ON TABLE loan.context_builds IS '@tenant Redacted context build provenance; no prompt, conversation text or CRM values.';

DO $isolation$
DECLARE table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['context_document_links','context_agent_collections','context_summaries','context_builds'] LOOP
        EXECUTE format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING (true) WITH CHECK (true)', table_name || '_owner_maintenance', table_name);
        EXECUTE format('CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING (workspace_id = platform.current_workspace_id()) WITH CHECK (workspace_id = platform.current_workspace_id())', table_name || '_tenant_access', table_name);
        EXECUTE format('REVOKE ALL ON loan.%I FROM PUBLIC, durbash_app, durbash_worker', table_name);
        EXECUTE format('GRANT SELECT, INSERT ON loan.%I TO durbash_app', table_name);
    END LOOP;
END
$isolation$;
GRANT UPDATE, DELETE ON loan.context_document_links, loan.context_agent_collections TO durbash_app;
