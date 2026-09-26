-- Migration 0037: tenant-scoped loan agency workspace persistence.
-- Immutable after application. These records are independent of the kernel's
-- runtime agents/conversations; saving UI configuration never starts a send.

SET LOCAL ROLE durbash_owner;

CREATE SCHEMA loan AUTHORIZATION durbash_owner;
REVOKE ALL ON SCHEMA loan FROM PUBLIC, durbash_app, durbash_worker;
GRANT USAGE ON SCHEMA loan TO durbash_app;

CREATE TABLE loan.workspaces (
    workspace_id uuid PRIMARY KEY
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    revision bigint NOT NULL DEFAULT 0
        CHECK (revision >= 0 AND revision <= 9007199254740991),
    updated_by_principal_id uuid
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
COMMENT ON TABLE loan.workspaces IS
    '@tenant Revision and transaction lock for a loan agency workspace. No customer payload.';

-- Each collection is stored as individual rows. Flexible optional details and
-- imported agent JSON remain JSONB, while identifiers/relationships and fields
-- used in loan reporting are extracted into indexed, constrained columns.
DO $tables$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'contacts', 'agents', 'templates', 'documents', 'funnels',
        'applications', 'campaigns', 'tasks', 'messages'
    ] LOOP
        EXECUTE pg_catalog.format($ddl$
            CREATE TABLE loan.%I (
                workspace_id uuid NOT NULL
                    REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
                id text NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
                position integer NOT NULL CHECK (position >= 0),
                payload jsonb NOT NULL
                    CHECK (jsonb_typeof(payload) = 'object')
                    CHECK (payload ? 'id' AND jsonb_typeof(payload -> 'id') = 'string'
                        AND payload ->> 'id' = id),
                PRIMARY KEY (workspace_id, id),
                UNIQUE (workspace_id, position)
            )
        $ddl$, table_name);
        EXECUTE pg_catalog.format(
            'COMMENT ON TABLE loan.%I IS %L', table_name,
            '@tenant Loan agency ' || table_name || ': one row per UI record, retaining optional details.'
        );
    END LOOP;
END
$tables$;

ALTER TABLE loan.contacts
    ADD COLUMN name text GENERATED ALWAYS AS (payload ->> 'name') STORED NOT NULL,
    ADD COLUMN phone text GENERATED ALWAYS AS (payload ->> 'phone') STORED NOT NULL;
CREATE INDEX loan_contacts_phone_idx ON loan.contacts (workspace_id, phone);
CREATE INDEX loan_contacts_name_idx ON loan.contacts (workspace_id, name);

ALTER TABLE loan.applications
    ADD COLUMN contact_id text GENERATED ALWAYS AS (payload ->> 'contactId') STORED NOT NULL,
    ADD COLUMN product text GENERATED ALWAYS AS (payload ->> 'product') STORED NOT NULL,
    ADD COLUMN stage text GENERATED ALWAYS AS (payload ->> 'stage') STORED NOT NULL,
    ADD COLUMN amount numeric GENERATED ALWAYS AS ((payload ->> 'amount')::numeric) STORED NOT NULL
        CHECK (amount >= 0),
    ADD UNIQUE (workspace_id, id, contact_id),
    ADD FOREIGN KEY (workspace_id, contact_id)
        REFERENCES loan.contacts (workspace_id, id);
CREATE INDEX loan_applications_contact_idx
    ON loan.applications (workspace_id, contact_id);
CREATE INDEX loan_applications_product_stage_idx
    ON loan.applications (workspace_id, product, stage);

ALTER TABLE loan.funnels
    ADD COLUMN product text GENERATED ALWAYS AS (payload ->> 'product') STORED NOT NULL,
    ADD UNIQUE (workspace_id, id, product);

ALTER TABLE loan.campaigns
    ADD COLUMN product text GENERATED ALWAYS AS (payload ->> 'product') STORED NOT NULL,
    ADD COLUMN status text GENERATED ALWAYS AS (payload ->> 'status') STORED NOT NULL,
    ADD COLUMN agent_id text GENERATED ALWAYS AS (payload ->> 'agentId') STORED NOT NULL,
    ADD COLUMN funnel_id text GENERATED ALWAYS AS (payload ->> 'funnelId') STORED NOT NULL,
    ADD COLUMN template_id text GENERATED ALWAYS AS (payload ->> 'templateId') STORED NOT NULL,
    ADD FOREIGN KEY (workspace_id, agent_id)
        REFERENCES loan.agents (workspace_id, id),
    ADD FOREIGN KEY (workspace_id, funnel_id, product)
        REFERENCES loan.funnels (workspace_id, id, product),
    ADD FOREIGN KEY (workspace_id, template_id)
        REFERENCES loan.templates (workspace_id, id);
CREATE INDEX loan_campaigns_product_status_idx
    ON loan.campaigns (workspace_id, product, status);
CREATE INDEX loan_campaigns_funnel_idx
    ON loan.campaigns (workspace_id, funnel_id);

ALTER TABLE loan.tasks
    ADD COLUMN contact_id text GENERATED ALWAYS AS (payload ->> 'contactId') STORED NOT NULL,
    ADD COLUMN application_id text GENERATED ALWAYS AS (payload ->> 'applicationId') STORED NOT NULL,
    ADD FOREIGN KEY (workspace_id, contact_id)
        REFERENCES loan.contacts (workspace_id, id),
    ADD FOREIGN KEY (workspace_id, application_id, contact_id)
        REFERENCES loan.applications (workspace_id, id, contact_id);
CREATE INDEX loan_tasks_application_idx
    ON loan.tasks (workspace_id, application_id);

ALTER TABLE loan.messages
    ADD COLUMN contact_id text GENERATED ALWAYS AS (payload ->> 'contactId') STORED NOT NULL,
    ADD COLUMN template_id text GENERATED ALWAYS AS (nullif(payload ->> 'templateId', '')) STORED,
    ADD FOREIGN KEY (workspace_id, contact_id)
        REFERENCES loan.contacts (workspace_id, id),
    ADD FOREIGN KEY (workspace_id, template_id)
        REFERENCES loan.templates (workspace_id, id);
CREATE INDEX loan_messages_contact_idx
    ON loan.messages (workspace_id, contact_id, position);

-- Relationship tables constrain references nested inside campaign and funnel
-- JSON. The application writes them in the same transaction as their parents.
CREATE TABLE loan.campaign_leads (
    workspace_id uuid NOT NULL
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    campaign_id text NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    contact_id text NOT NULL,
    application_id text,
    PRIMARY KEY (workspace_id, campaign_id, position),
    FOREIGN KEY (workspace_id, campaign_id)
        REFERENCES loan.campaigns (workspace_id, id),
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES loan.contacts (workspace_id, id),
    FOREIGN KEY (workspace_id, application_id, contact_id)
        REFERENCES loan.applications (workspace_id, id, contact_id)
);
COMMENT ON TABLE loan.campaign_leads IS
    '@tenant Campaign audience membership, preserving customer/application identity.';
CREATE INDEX loan_campaign_leads_application_idx
    ON loan.campaign_leads (workspace_id, application_id);

CREATE TABLE loan.campaign_documents (
    workspace_id uuid NOT NULL
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    campaign_id text NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    document_id text NOT NULL,
    PRIMARY KEY (workspace_id, campaign_id, position),
    FOREIGN KEY (workspace_id, campaign_id)
        REFERENCES loan.campaigns (workspace_id, id),
    FOREIGN KEY (workspace_id, document_id)
        REFERENCES loan.documents (workspace_id, id)
);
COMMENT ON TABLE loan.campaign_documents IS
    '@tenant Campaign document references. File bytes are not stored in this table.';

CREATE TABLE loan.funnel_steps (
    workspace_id uuid NOT NULL
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    funnel_id text NOT NULL,
    stage text NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    template_id text NOT NULL,
    PRIMARY KEY (workspace_id, funnel_id, stage, position),
    FOREIGN KEY (workspace_id, funnel_id)
        REFERENCES loan.funnels (workspace_id, id),
    FOREIGN KEY (workspace_id, template_id)
        REFERENCES loan.templates (workspace_id, id)
);
COMMENT ON TABLE loan.funnel_steps IS
    '@tenant Template references for configured stage follow-ups; no scheduler or send side effects.';

DO $isolation$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'workspaces', 'contacts', 'agents', 'templates', 'documents', 'funnels',
        'applications', 'campaigns', 'tasks', 'messages',
        'campaign_leads', 'campaign_documents', 'funnel_steps'
    ] LOOP
        EXECUTE pg_catalog.format('ALTER TABLE loan.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE pg_catalog.format('ALTER TABLE loan.%I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON loan.%I FOR ALL TO durbash_owner USING (true) WITH CHECK (true)',
            table_name || '_owner_maintenance', table_name
        );
        EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON loan.%I FOR ALL TO durbash_app USING (workspace_id = platform.current_workspace_id()) WITH CHECK (workspace_id = platform.current_workspace_id())',
            table_name || '_tenant_access', table_name
        );
        EXECUTE pg_catalog.format('REVOKE ALL ON loan.%I FROM PUBLIC, durbash_app, durbash_worker', table_name);
        EXECUTE pg_catalog.format('GRANT SELECT, INSERT, UPDATE, DELETE ON loan.%I TO durbash_app', table_name);
    END LOOP;
END
$isolation$;

-- The metadata row is stable: application saves may advance it but cannot
-- delete it and reset the optimistic concurrency fence.
REVOKE DELETE ON loan.workspaces FROM durbash_app;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA loan
    REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE durbash_owner IN SCHEMA loan
    REVOKE ALL ON FUNCTIONS FROM PUBLIC;
