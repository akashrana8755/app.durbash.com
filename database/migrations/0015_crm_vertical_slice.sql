-- Migration 0015: minimal authoritative CRM vertical slice.
-- Immutable after application.

SET LOCAL ROLE durbash_owner;

CREATE TABLE crm.contacts (
    workspace_id uuid NOT NULL,
    contact_id uuid NOT NULL DEFAULT uuidv7(),
    display_name text NOT NULL CHECK (pg_catalog.btrim(display_name) <> ''),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_by_principal_id uuid,
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, contact_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE,
    FOREIGN KEY (created_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL
);

COMMENT ON TABLE crm.contacts IS
    '@tenant Stable customer identity and optimistic aggregate version.';

CREATE INDEX contacts_active_name_idx
ON crm.contacts (workspace_id, display_name, contact_id)
WHERE status = 'ACTIVE';

CREATE TRIGGER contacts_touch_updated_at
BEFORE UPDATE ON crm.contacts
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE crm.field_definitions (
    workspace_id uuid NOT NULL,
    field_definition_id uuid NOT NULL DEFAULT uuidv7(),
    field_key text NOT NULL
        CHECK (field_key = pg_catalog.lower(field_key))
        CHECK (field_key ~ '^[a-z][a-z0-9_]{1,62}$'),
    display_name text NOT NULL CHECK (pg_catalog.btrim(display_name) <> ''),
    value_type text NOT NULL
        CHECK (value_type IN (
            'TEXT', 'INTEGER', 'DECIMAL', 'BOOLEAN', 'DATE', 'MONEY',
            'ENUM', 'REFERENCE', 'JSON'
        )),
    ai_write_policy text NOT NULL DEFAULT 'DENY'
        CHECK (ai_write_policy IN (
            'DENY', 'ALLOW_EXPLICIT', 'ALLOW_INFERRED', 'REQUIRE_CONFIRMATION'
        )),
    sensitivity text NOT NULL DEFAULT 'INTERNAL'
        CHECK (sensitivity IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED')),
    validation jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(validation) = 'object'),
    status text NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'RETIRED')),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, field_definition_id),
    UNIQUE (workspace_id, field_key),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE CASCADE
);

COMMENT ON TABLE crm.field_definitions IS
    '@tenant Version-stable typed CRM field contract and AI write policy.';

CREATE TRIGGER field_definitions_touch_updated_at
BEFORE UPDATE ON crm.field_definitions
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE crm.contact_field_values (
    workspace_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    field_definition_id uuid NOT NULL,
    value jsonb NOT NULL CHECK (value <> 'null'::jsonb),
    classification text NOT NULL DEFAULT 'OBSERVED'
        CHECK (classification IN ('OBSERVED', 'INFERRED', 'CONFIRMED')),
    confidence numeric(5,4) NOT NULL DEFAULT 1
        CHECK (confidence >= 0 AND confidence <= 1),
    evidence_type text,
    evidence_id text,
    source_agent_run_id uuid,
    updated_by_principal_id uuid,
    updated_by_agent_id uuid,
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, contact_id, field_definition_id),
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, field_definition_id)
        REFERENCES crm.field_definitions (workspace_id, field_definition_id) ON DELETE RESTRICT,
    FOREIGN KEY (updated_by_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    FOREIGN KEY (workspace_id, updated_by_agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT,
    CHECK ((evidence_type IS NULL) = (evidence_id IS NULL)),
    CHECK (evidence_type IS NULL OR pg_catalog.btrim(evidence_type) <> ''),
    CHECK (evidence_id IS NULL OR pg_catalog.btrim(evidence_id) <> '')
);

COMMENT ON TABLE crm.contact_field_values IS
    '@tenant Current authoritative typed CRM values with provenance and optimistic versions.';

CREATE INDEX contact_field_values_updated_idx
ON crm.contact_field_values (workspace_id, contact_id, updated_at DESC);

CREATE TRIGGER contact_field_values_touch_updated_at
BEFORE UPDATE ON crm.contact_field_values
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE crm.opportunities (
    workspace_id uuid NOT NULL,
    opportunity_id uuid NOT NULL DEFAULT uuidv7(),
    contact_id uuid NOT NULL,
    stage_code text NOT NULL
        CHECK (stage_code IN ('NEW', 'QUALIFIED', 'VIEWING', 'NEGOTIATION', 'WON', 'LOST')),
    status text NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN', 'WON', 'LOST', 'ARCHIVED')),
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (workspace_id, opportunity_id),
    FOREIGN KEY (workspace_id, contact_id)
        REFERENCES crm.contacts (workspace_id, contact_id) ON DELETE RESTRICT,
    CHECK ((stage_code = 'WON') = (status = 'WON')),
    CHECK ((stage_code = 'LOST') = (status = 'LOST'))
);

COMMENT ON TABLE crm.opportunities IS
    '@tenant Minimal Phase 1 opportunity and fixed pipeline stage state.';

CREATE INDEX opportunities_contact_active_idx
ON crm.opportunities (workspace_id, contact_id, updated_at DESC)
WHERE status = 'OPEN';

CREATE TRIGGER opportunities_touch_updated_at
BEFORE UPDATE ON crm.opportunities
FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE crm.crm_changes (
    workspace_id uuid NOT NULL,
    change_id uuid NOT NULL DEFAULT uuidv7(),
    entity_type text NOT NULL CHECK (entity_type IN ('CONTACT_FIELD', 'OPPORTUNITY')),
    entity_id uuid NOT NULL,
    field_key text NOT NULL CHECK (pg_catalog.btrim(field_key) <> ''),
    before_value jsonb,
    after_value jsonb,
    classification text NOT NULL
        CHECK (classification IN ('OBSERVED', 'INFERRED', 'CONFIRMED', 'SYSTEM')),
    evidence_type text,
    evidence_id text,
    source_agent_run_id uuid,
    tool_execution_id uuid,
    actor_principal_id uuid,
    actor_agent_id uuid,
    correlation_id text,
    occurred_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(metadata) = 'object'),
    PRIMARY KEY (workspace_id, change_id),
    FOREIGN KEY (workspace_id)
        REFERENCES platform.workspaces (workspace_id) ON DELETE RESTRICT,
    FOREIGN KEY (actor_principal_id)
        REFERENCES iam.principals (principal_id) ON DELETE SET NULL,
    FOREIGN KEY (workspace_id, actor_agent_id)
        REFERENCES agent.agents (workspace_id, agent_id) ON DELETE RESTRICT,
    CHECK (before_value IS NOT NULL OR after_value IS NOT NULL),
    CHECK ((evidence_type IS NULL) = (evidence_id IS NULL)),
    CHECK (correlation_id IS NULL OR pg_catalog.btrim(correlation_id) <> '')
);

COMMENT ON TABLE crm.crm_changes IS
    '@tenant Append-only authoritative CRM mutation history with evidence and execution attribution.';

CREATE INDEX crm_changes_entity_timeline_idx
ON crm.crm_changes (workspace_id, entity_type, entity_id, occurred_at DESC, change_id);

CREATE INDEX crm_changes_run_idx
ON crm.crm_changes (workspace_id, source_agent_run_id, occurred_at)
WHERE source_agent_run_id IS NOT NULL;
